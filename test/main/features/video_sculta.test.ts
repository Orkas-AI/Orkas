import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import sharp from '../../helpers/fixture-sharp';

const pc = process.cwd();
const source = path.join(pc, 'resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio');
const archive = process.env.ORKAS_TEST_SCULTA_PACKAGE;
const model = 'units("mm")\nbase = box(100,80,40) | cut(cyl(8,60))\ncap = cyl(20,16) | move(0,0,28)';
let root: string, production: string, cache: string;
const input = ['--input', 'demo/item.sculta', '--video', 'main'];
const read = (file: string) => fs.readFileSync(path.join(production, file));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sculta-'));
  production = path.join(root, 'demo');
  cache = path.join(root, 'venv/sculta/0.4.7/sculta.wasm');
  fs.mkdirSync(production);
  fs.writeFileSync(path.join(production, 'item.sculta'), model);
  fs.cpSync(source, path.join(root, 'installed'), { recursive: true });
  // Never reach the public registry in tests. Check the actual request before serving local bytes.
  fs.writeFileSync(path.join(root, 'network.cjs'), `
    const fs = require('node:fs');
    global.fetch = async (url, options) => {
      fs.appendFileSync('requests', JSON.stringify([url, options]) + '\\n');
      if (process.env.RESPONSE === 'unavailable') throw Error('private network details');
      if (process.env.RESPONSE === 'changed') {
        fs.writeFileSync('demo/item.sculta', 'replacement=box(2,3,4)');
        return new Response(fs.readFileSync(process.env.ORKAS_TEST_SCULTA_PACKAGE));
      }
      if (process.env.RESPONSE === 'package') return new Response(fs.readFileSync(process.env.ORKAS_TEST_SCULTA_PACKAGE));
      return new Response(Buffer.alloc(827314));
    };`);
});
afterEach(async () => {
  // Let Windows release the runner's working directory and its child process handles.
  await fs.promises.rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
});

function run(args = input, response = 'unavailable', script = 'sculta') {
  const result = spawnSync(process.env.ORKAS_TEST_NODE || process.execPath, [
    '--require', './network.cjs', path.join(pc, 'bin/run-skill.cjs'), 'video-studio', script, '--', ...args,
  ], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 35000,
    env: { ...process.env, ORKAS_PC_DIR: pc, ORKAS_WORKSPACE_ROOT: root, ORKAS_UID: 'fixture',
      ORKAS_RUN_SKILL_DIR: path.join(root, 'installed'), ORKAS_GLOBAL_SKILL_ROOTS_ENABLED: '0',
      ORKAS_VENV_ROOT: path.join(root, 'venv'), RESPONSE: response } });
  expect(result.stdout, result.stderr).toMatch(/^\{/);
  const out = JSON.parse(result.stdout);
  expect(result.status, result.stderr).toBe(out.ok ? 0 : 1);
  return out;
}

it('limits automatic modeling to missing static geometry and keeps the existing 3D route', () => {
  const doc = (rel: string) => fs.readFileSync(path.join(root, 'installed', rel), 'utf8');
  const route = doc('SKILL.md').split('## 2. Material')[1].split('## 3. Make')[0];
  expect(route).toMatch(/missing[^.]*static[^.]*\[Sculta\]\(references\/sculta\.md\)/i);
  expect(doc('references/three.md')).toMatch(/\[Sculta\]\(sculta\.md\)/);
  const guide = doc('references/sculta.md');
  expect(guide).toContain('video-studio sculta -- --input');
  expect(guide).toContain('--offline');
  expect(guide).toContain('scene3d');
  expect(guide).toContain('direction.md#framing');
  expect(guide).toContain('blender.md');
});

it('refuses unrelated files, unsafe directories and invalid IDs before provisioning', () => {
  fs.writeFileSync(path.join(production, 'input.glb'), 'preserve');
  expect(run(['--input', 'demo/input.glb']).ok).toBe(false);
  expect(run(['--input', '../escape.sculta']).ok).toBe(false);
  expect(run([...input.slice(0, 3), '../variant']).ok).toBe(false);
  expect(run([...input, '--url', 'https://example.org']).ok).toBe(false);
  fs.mkdirSync(path.join(root, 'other'));
  fs.symlinkSync(path.join(root, 'other'), path.join(production, 'videos'), 'junction');
  expect(run().errorCode).toBe('PATH');
  expect(fs.readdirSync(path.join(root, 'other'))).toEqual([]);
  expect(read('input.glb').toString()).toBe('preserve');
  expect(fs.existsSync(path.join(root, 'requests'))).toBe(false);
});

it('keeps missing and corrupt caches offline, authenticates downloads and never sends project data', () => {
  expect(run([...input, '--offline']).errorCode).toBe('CACHE_MISS');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, Buffer.alloc(1702671));
  expect(run([...input, '--offline']).errorCode).toBe('INTEGRITY');
  const calls = path.join(root, 'requests');
  expect(fs.existsSync(calls)).toBe(false);
  const offline = run();
  expect(offline.errorCode).toBe('DOWNLOAD');
  expect(offline.message).not.toContain('private network details');
  expect(run(input, 'tampered').errorCode).toBe('INTEGRITY');
  const requests = fs.readFileSync(calls, 'utf8').trim().split('\n');
  expect(requests).toHaveLength(2);
  for (const line of requests) {
    const [url, options] = JSON.parse(line);
    expect(url).toBe('https://registry.npmjs.org/sculta-3d/-/sculta-3d-0.4.7.tgz');
    expect(options.redirect).toBe('error');
    expect(options.body).toBeUndefined();
    expect(options.headers).toBeUndefined();
  }
  expect(fs.readFileSync(cache).equals(Buffer.alloc(1702671))).toBe(true);
  expect(fs.existsSync(path.join(production, 'videos'))).toBe(false);
});

it('refuses redirected dependency folders without downloading or modifying another directory', () => {
  fs.mkdirSync(path.join(root, 'venv'));
  fs.symlinkSync(production, path.join(root, 'venv/sculta'), 'junction');
  expect(run().errorCode).toBe('CACHE');
  expect(fs.readdirSync(production)).toEqual(['item.sculta']);
  expect(fs.existsSync(path.join(root, 'requests'))).toBe(false);
});

// Point ORKAS_TEST_SCULTA_PACKAGE to the unchanged npm 0.4.7 tgz to exercise the real engine.
it.runIf(!!archive)('keeps a concurrent source revision and recovers offline without publishing outdated geometry', () => {
  expect(run(input, 'changed').errorCode).toBe('STALE');
  expect(fs.existsSync(path.join(production, 'videos'))).toBe(false);
  const fresh = run([...input, '--offline']);
  expect(fresh.parts).toEqual(['replacement']);
  expect(read(fresh.source).toString()).toBe('replacement=box(2,3,4)');
});

it.runIf(!!archive)('builds all parts at physical scale and stages the same GLB through both render paths', async () => {
  const built = run([...input, '--drawing'], 'package');
  expect(built).toMatchObject({ ok: true, parts: ['base', 'cap'], reused: false });
  expect(built.glb).toBe('videos/main/assets/models/' + built.model + '.glb');
  expect(read(built.source).toString()).toBe(model);
  const glb = read(built.glb);
  const data = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  expect(data.nodes.map((n: {name: string}) => n.name).sort()).toEqual(['base','cap']);
  const position = data.meshes.find((m: {name:string}) => m.name === 'cap').primitives[0].attributes.POSITION;
  expect(data.accessors[position].max[1]).toBeCloseTo(.036, 6);
  expect((await sharp(read(built.png)).stats()).channels.some(c => c.stdev > 10)).toBe(true);
  expect(read(built.svg).toString()).toMatch(/^<svg[^>]+viewBox="0 0 1200 900"/);
  const pathToModel = path.join(production, built.glb);
  const time = fs.statSync(pathToModel).mtimeMs;
  expect(run([...input, '--offline'])).toMatchObject({ ok: true, reused: true, model: built.model });
  expect(fs.statSync(pathToModel).mtimeMs).toBe(time);
  expect(fs.readFileSync(path.join(root, 'requests'), 'utf8').trim().split('\n')).toHaveLength(1);

  const board = (request: object) => {
    fs.writeFileSync(path.join(production, 'request.json'), JSON.stringify(request));
    return run(['--input','demo/request.json'], 'unavailable', 'direction');
  };
  const plan = board({ op: 'plan', output: 'video', scope: 'shot-control', title: 'Fit', fps: 24,
    aspect: '16:9', production: { video: 'off' }, shots: ['three','blender'].map(engine =>
      ({ id: engine, action: 'Show both parts', frames: 8, scene3d: { model: built.model, engine, distance: .25 } })) });
  expect(plan.next).toBe('review');
  const base = plan.revision;
  expect(board({ op: 'stage3d', base, shot: 'three' }).ok).toBe(false);
  for (const shot of ['three','blender']) {
    const frame = board({ op: 'frame3d', shot, base, frame: 2 });
    expect(frame).toMatchObject({ ok: true, engine: shot });
    expect(read(path.posix.join(path.posix.dirname(frame.recipe), 'assets/models/shot.glb'))).toEqual(glb);
    expect(shot === 'three' ? frame.video_id : frame.script).toBeTruthy();
  }
  fs.writeFileSync(path.join(production, 'item.sculta'), model.replace('100,', '120,'));
  const changed = run([...input, '--offline']);
  expect(changed.ok).toBe(true);
  expect(changed.model).not.toBe(built.model);
  expect(read(built.glb)).toEqual(glb);
  fs.writeFileSync(pathToModel, 'protected');
  fs.writeFileSync(path.join(production, 'item.sculta'), model);
  expect(run().errorCode).toBe('CONFLICT');
  expect(read(built.glb).toString()).toBe('protected');
  expect(board({ op: 'frame3d', base, shot: 'three', frame: 2 }).errorCode).toBe('STALE');
}, 55000);

it.runIf(!!archive)('rejects invalid or empty geometry without partial output and recovers with verified bytes', () => {
  const sourceFile = path.join(production, 'item.sculta');
  fs.writeFileSync(sourceFile, 'box(1,2,3)\nfail = unknownShape(2)');
  expect(run(input, 'package')).toMatchObject({ ok: false, errorCode: 'GEOMETRY', line: 2 });
  fs.writeFileSync(sourceFile, 'units("mm")');
  expect(run().errorCode).toBe('GEOMETRY');
  expect(fs.existsSync(path.join(production, 'videos'))).toBe(false);
  fs.writeFileSync(cache, 'damaged');
  fs.writeFileSync(sourceFile, model);
  expect(run(input, 'package')).toMatchObject({ ok: true, parts: ['base','cap'] });
  const guide = fs.readFileSync(path.join(root, 'installed/references/sculta.md'), 'utf8');
  fs.writeFileSync(sourceFile, guide.split(/```sculta\r?\n/)[1].split('```')[0]);
  const built = run([...input, '--offline']);
  expect(built.ok).toBe(true);
  expect(built.svg).toBeUndefined();
}, 30000);
