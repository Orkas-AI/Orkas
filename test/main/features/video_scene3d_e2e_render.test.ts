import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import sharp from '../../helpers/fixture-sharp';

const pc = process.cwd();
const source = path.join(pc, 'resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio');
const blender = process.env.ORKAS_TEST_BLENDER;
let root: string;
let dir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'scene3d-'));
  dir = path.join(root, 'demo');
  fs.mkdirSync(dir);
  fs.cpSync(source, path.join(root, 'installed'), { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(request: object) {
  fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify(request));
  const result = spawnSync(process.env.ORKAS_TEST_NODE || process.execPath, [
    path.join(pc, 'bin/run-skill.cjs'), 'video-studio', 'direction', '--', '--input', 'demo/request.json', '--video', 'main',
  ], { cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, ORKAS_PC_DIR: pc,
    ORKAS_WORKSPACE_ROOT: root, ORKAS_RUN_SKILL_DIR: path.join(root, 'installed'),
    ORKAS_UID: 'fixture', ORKAS_GLOBAL_SKILL_ROOTS_ENABLED: '0',
  } });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  return JSON.parse(result.stdout);
}

const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

/** What the kit printed, merged from its ORKAS_BLENDER lines. */
const said = (stdout: string) => Object.assign({}, ...stdout.split(/\r?\n/)
  .filter(line => line.startsWith('ORKAS_BLENDER ')).map(line => JSON.parse(line.slice('ORKAS_BLENDER '.length))));

/** The clip's frames as 00001.png and on, with the ffmpeg the kit itself uses. */
function decode(clip: string, folder: string): string {
  fs.mkdirSync(folder, { recursive: true });
  const done = spawnSync('ffmpeg', ['-v', 'error', '-i', clip, '-start_number', '1', path.join(folder, '%05d.png')], { encoding: 'utf8' });
  expect(done.status, done.stderr).toBe(0);
  return folder;
}

function saveCut(scenes: object[], portrait = false) {
  const canvas = { width: portrait ? 180 : 320, height: portrait ? 320 : 180, fps: 24 };
  const cut = JSON.stringify({ schema_version: 4, id: 'main', label: 'Test', canvas, scenes });
  const folder = path.join(dir, 'videos/main');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'manifest.json'), cut);
  return run({ op: 'approve', base: run({ op: 'status' }).revision }).revision as string;
}

it('continues the elastic contact over a cut with the same volume and no repeated frame', () => {
  const base = saveCut([
    { id: 'fall', duration: 11 / 24, design: { action: 'Fall', scene3d: { primitive: 'crab', physics: 'jelly',
      at: [0,1,0], velocity: [1,0,0], radius: 1, orbit: 24, long_edge: 320 } } },
    { id: 'rise', duration: 18 / 24, design: { action: 'Bounce', join: 'action', scene3d: { primitive: 'crab' } } },
  ], true);
  const get = (shot: string) => read(run({ op: 'stage3d', base, shot }).recipe);
  const first = get('fall'), second = get('rise');
  expect(second).toMatchObject({ engine: 'blender', startFrame: 11, physics: 'jelly', size: [180,320] });
  const poses = [...first.poses, ...second.poses];
  for (const [i, pose] of poses.entries()) {
    const [x,y,z] = pose.stretch;
    expect(x*y*z).toBeCloseTo(1, 7);
    expect(pose.at[0]).toBeCloseTo(i/24);
    expect(pose.at[1] - y).toBeGreaterThanOrEqual(-1.00001);
    expect(pose.azimuth).toBeCloseTo(i);
  }
  expect(poses.some(p => p.stretch[1] < 0.93 && p.velocity[1] > 0)).toBe(true);
});

it.runIf(!!blender)('matches a single Blender preview to its position in the moving shot', async () => {
  const base = saveCut([{ id: 'roll', duration: 5 / 24, design: { action: 'Roll right',
    scene3d: { primitive: 'sphere', engine: 'blender', background: '#000000', color: '#FF0000',
      at: [-1,0,0], velocity: [12,0,0], samples: 1, long_edge: 320 } } }]);
  const frame = run({ op: 'frame3d', base, shot: 'roll', frame: 3 });
  fs.cpSync(path.join(root, 'installed/assets/blender/kit'), path.join(dir, 'blender/kit'), { recursive: true });
  const render = (script: string, ...args: string[]) => {
    const p = spawnSync(blender!, ['-b', '--factory-startup', '-Y', '--python-exit-code', '1',
      '-P', script, '--', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 90000,
      env: { ...process.env, BLENDER_USER_CONFIG: path.join(root,'config'), BLENDER_USER_SCRIPTS: path.join(root,'scripts') } });
    expect(p.status, p.stderr || p.stdout).toBe(0);
  };
  render(frame.script, '--stills', '0');
  const folder = 'blender/previews/' + path.basename(frame.script, '.py');
  expect(fs.readdirSync(path.join(dir, folder))).toEqual(['t0.00.png']);
  expect(fs.existsSync(path.join(dir, 'blender/frames'))).toBe(false);
  const image = folder + '/t0.00.png';
  const job = run({ op: 'stage3d', base, shot: 'roll' });
  render(job.script, '--render');
  // The frames go once the clip is encoded, so compare the delivered pixels.
  expect(fs.readdirSync(path.join(dir, 'blender/frames'))).toEqual([]);
  const frames = decode(path.join(dir, job.final), path.join(root, 'decoded'));
  const pngs = fs.readdirSync(frames).filter(f => f.endsWith('.png')).sort();
  expect(pngs).toHaveLength(5);
  // The sphere crosses centre between the first frame and the selected pose.
  async function centre(file: string) {
    const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let total = 0, count = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if (data[i] > 40 && data[i] > data[i+1] * 2) {
        total += (i / info.channels) % info.width;
        count++;
      }
    }
    expect(count).toBeGreaterThan(100);
    return total / count;
  }
  const shown = await centre(path.join(dir, image));
  expect(shown).toBeGreaterThan(160);
  expect(await centre(path.join(frames, pngs[0]))).toBeLessThan(150);
  expect(Math.abs(shown - await centre(path.join(frames, pngs[3])))).toBeLessThan(2);
}, 200000);

it.runIf(!!blender)('renders a real liquid shot, measures it, resumes and rejects altered scene data', () => {
  const base = saveCut([{ id: 'drip', duration: 5 / 24, design: { action: 'Splash',
    scene3d: { primitive: 'sphere', physics: 'liquid', samples: 1, long_edge: 320 } } }]);
  const stage = () => run({ op: 'stage3d', base, shot: 'drip' });
  const job = stage();
  expect(job).toMatchObject({ next: 'blender', selected: 'blender', estimate: { pixels: 288000, seconds: null } });
  fs.cpSync(path.join(root, 'installed/assets/blender/kit'), path.join(dir, 'blender/kit'), { recursive: true });
  const render = (...args: string[]) => spawnSync(blender!, ['-b', '--factory-startup', '-Y', '--python-exit-code', '1',
    '-P', job.script, '--', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 100000,
    env: { ...process.env, BLENDER_USER_CONFIG: path.join(root,'config'), BLENDER_USER_SCRIPTS: path.join(root,'scripts') } });
  const still = render('--stills', '0');
  expect(still.status, still.stderr || still.stdout).toBe(0);
  expect(stage().estimate.seconds).toBeGreaterThan(0);
  const complete = render('--render');
  expect(complete.status, complete.stderr || complete.stdout).toBe(0);
  expect(fs.statSync(path.join(dir, job.blend)).size).toBeGreaterThan(1000);
  const shot = path.basename(job.script, '.py');
  const cache = path.join(dir, 'blender/frames');
  // A finished take keeps its clip and a record instead of its frames; running it again keeps the clip.
  expect(fs.readdirSync(cache).filter(n => n.startsWith(shot + '-'))).toEqual([]);
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'blender', shot + '.render.json'), 'utf8'));
  expect(record).toMatchObject({ clip: job.final });
  const clipTime = () => fs.statSync(path.join(dir, job.final)).mtimeMs;
  const encoded = clipTime();
  const again = render('--render');
  expect(again.status, again.stderr || again.stdout).toBe(0);
  expect(said(again.stdout)).toMatchObject({ frames: 5, rendered: 0 });
  expect(clipTime()).toBe(encoded);
  // A stopped render keeps its frames: the liquid continues from them, rendering only the missing last one.
  const cached = decode(path.join(dir, job.final), path.join(cache, shot + '-' + record.signature));
  const pngs = fs.readdirSync(cached).filter(f => f.endsWith('.png')).sort();
  expect(pngs).toHaveLength(5);
  fs.unlinkSync(path.join(cached, pngs[4]));
  fs.unlinkSync(path.join(dir, job.final));
  const resumed = render('--render');
  expect(resumed.status, resumed.stderr || resumed.stdout).toBe(0);
  expect(said(resumed.stdout)).toMatchObject({ frames: 5, rendered: 1 });
  expect(fs.existsSync(cached)).toBe(false);
  fs.writeFileSync(path.join(dir, 'assets.json'), JSON.stringify({
    assets: [{ id: 'clean', path: job.final, kind: 'video', origin: 'edited' }] }));
  expect(run({ op: 'take3d', base, shot: 'drip', key: job.key, engine: 'blender', asset: 'clean' }))
    .toMatchObject({ ok: true, frames: 5 });
  expect(stage()).toMatchObject({ next: 'ready', takes: { blender: 'clean' } });
  fs.appendFileSync(path.join(dir, job.recipe), ' ');
  expect(render('--render').status).toBe(1);
}, 180000);
