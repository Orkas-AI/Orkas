import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import sharp from '../../helpers/fixture-sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bundledRuntimeEnv } from '../../../src/main/util/bundled-runtime';
import { storyboardView, timelineFromBoard } from '../../../src/main/features/video_storyboard';

const pc = process.cwd();
const desktop = path.join(pc, 'resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio');
let work: string;
let project: string;

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'video-direction-'));
  project = path.join(work, 'amber');
  fs.mkdirSync(project);
  fs.cpSync(desktop, path.join(work, 'installed'), { recursive: true });
});
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

function run(input: any, video = 'main', sourceFlag = '--input') {
  fs.writeFileSync(path.join(project, 'request.json'), JSON.stringify(input));
  const result = spawnSync(process.env.ORKAS_TEST_NODE || process.execPath, [
    path.join(pc, 'bin/run-skill.cjs'), 'video-studio', 'direction', '--',
    sourceFlag, 'amber/request.json', '--video', video,
  ], { cwd: work, encoding: 'utf8', timeout: 15000, env: { ...process.env, ...bundledRuntimeEnv(),
    ORKAS_PC_DIR: pc, ORKAS_WORKSPACE_ROOT: work, ORKAS_RUN_SKILL_DIR: path.join(work, 'installed'),
    ORKAS_UID: 'fixture', ORKAS_GLOBAL_SKILL_ROOTS_ENABLED: '0',
  } });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe('');
  const value = JSON.parse(result.stdout);
  expect(result.status).toBe(value.ok ? 0 : 1);
  return value;
}

const read = (r: any, file: string) => fs.readFileSync(path.join(project, r.directory, file), 'utf8');
const state = (r: any) => JSON.parse(read(r, 'board.json'));
const shot = (id: string, frames: number, action: string) => ({
  id, frames, action, camera: '85 mm, push right', sound: 'wind',
  start: 'sun at centre', end: 'sun at rim', motion: 'right', subjects: ['flask', 'beach'],
});
function brief() {
  return {
    op: 'start', scope: 'continuity', output: 'video', title: 'Soleil', fps: 24, aspect: '9:16', language: 'en',
    looks: [{ id: 'dusk', light: 'gold edge light', palette: ['#492715', '#fcba62'] },
      { id: 'dawn', light: 'cold side light', palette: ['#324663', '#d0eaff'] }],
    look: 'dusk',
    subjects: [{ id: 'flask', kind: 'product', look: 'clear square amber bottle' },
      { id: 'beach', kind: 'place', look: 'wet black sand' }],
    shots: [shot('wide', 48, 'Sun sinks'), { ...shot('detail', 72, 'Light pools'), join: 'match',
      bridge: 'reflection tracks rim', line: 'Last light.' }, { ...shot('end', 24, 'Bottle settles'), join: 'cut' }],
  };
}

function files(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  }).sort();
}

it('installs the complete local storyboard engine and instructions byte for byte', () => {
  const installed = path.join(work, 'installed');
  const names = files(desktop);
  expect(names).toEqual(expect.arrayContaining([
    'references/direction.md', 'scripts/direction.js', 'scripts/lib/direction-timeline.cjs',
    'scripts/lib/direction-handoff.cjs', 'scripts/lib/direction-render.cjs',
  ]));
  expect(files(installed)).toEqual(names);
  for (const name of names) {
    expect(fs.readFileSync(path.join(installed, name)).equals(fs.readFileSync(path.join(desktop, name))), name).toBe(true);
  }
});

it('returns the selectable look IDs for a display name without saving or guessing a choice', () => {
  const input = brief();
  const invalid = run({ ...input, look: 'Morning light', looks: input.looks.map(l => ({ ...l, name: 'Morning light' })) });
  expect(invalid).toMatchObject({ ok: false, errorCode: 'INPUT', field: 'look', allowed: ['dusk', 'dawn'] });
  expect(invalid.message).toContain('looks[].id');
  expect(fs.existsSync(path.join(project, 'videos/main/direction/000001/board.json'))).toBe(false);
  const valid = run({ ...input, look: invalid.allowed[1] });
  expect(valid.ok).toBe(true);
  expect(state(valid).look).toBe('dawn');
});

it('places a non-adjacent remake result at 2s using footage from 9s, including after reopening', async () => {
  // Both reference entry points once trimmed the beginning and changed only the captions.
  const ffmpeg = (await import('ffmpeg-static')).default!;
  const movie = path.join(project, 'take.mp4');
  expect(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=12',
    '-y', movie]).status).toBe(0);
  fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({
    assets: [{ kind: 'video', path: 'take.mp4', id: 'take' }],
  }));
  const receipt = run({
    op: 'plan', production: { video: 'off' }, scope: 'sequence', output: 'video',
    title: 'Mix and reveal', fps: 24, aspect: '16:9',
    shots: [
      { id: 'mix', action: 'Stir the mixture', source: 'take', trim: 24, frames: 48 },
      { id: 'result', action: 'Show the settled mixture', source: 'take', trim: 216, frames: 36 },
    ],
  });
  expect(receipt).toMatchObject({ ok: true, next: 'review', video: 'off', base_revision: 'new' });
  const cut = timelineFromBoard(null, { data: state(receipt), revision: receipt.revision }, 'main');
  expect(cut.scenes.map(scene => scene.clips)).toMatchObject([
    [{ asset: 'take', in: 1, dur: 2 }], [{ asset: 'take', in: 9, dur: 1.5 }],
  ]);
  expect(storyboardView(cut)?.data.shots).toMatchObject([
    { source: 'take', trim: 24, frames: 48 }, { source: 'take', trim: 216, frames: 36 },
  ]);
});

it('keeps a single generation attempt available when a shot must not be retried', () => {
  // A zero credit ceiling once blocked the initial take even after its price was accepted.
  const doc = fs.readFileSync(path.join(work, 'installed/references/direction.md'), 'utf8');
  const settings = doc.split('## Production settings')[1].split('###')[0];
  const example = settings.match(/(?:no retries|do not retry)[^\n`]*`(\{[^\n`]+\})`/i);
  expect(example).toBeTruthy();
  const input = brief();
  const shots = input.shots.map(s => s.id === 'detail' ? { ...s, need: 'motion', ...JSON.parse(example![1]) } : s);
  const result = run({ ...input, op: 'plan', production: { video: 'auto' }, shots });
  expect(result.ok).toBe(true);
  const cut = timelineFromBoard(null, { data: state(result), revision: result.revision }, 'main');
  expect(cut.storyboard?.production?.limit).toBeUndefined();
  const target = cut.scenes.find(scene => scene.id === 'detail')!.design;
  expect(target?.retries).toBe(0);
  expect(target?.limit).toBeUndefined();
  expect(cut.scenes[0].design?.retries).toBeUndefined();
});

it('keeps material descriptions in creative.art when planning from a reference', () => {
  const doc = fs.readFileSync(path.join(work, 'installed/references/direction.md'), 'utf8');
  expect(doc).toMatch(/material in `creative\.art`/);
  const plan = { ...brief(), op: 'plan', production: { video: 'off' } };
  const material = 'Frosted glass';
  // A remake stopped before rendering when the board received a material field on the look.
  expect(run({ ...plan, looks: plan.looks.map(look => ({ ...look, material })) }))
    .toMatchObject({ ok: false, errorCode: 'INPUT' });
  const result = run({ ...plan, creative: { art: material } });
  expect(result).toMatchObject({ ok: true, next: 'review' });
  expect(state(result).creative.art).toBe(material);
});

it('keeps the documented narrated walkthrough in one planned shot', () => {
  const doc = fs.readFileSync(path.join(work, 'installed/references/direction.md'), 'utf8');
  const section = doc.split('### Interface walkthroughs')[1].split('\n##')[0];
  const plan = run(JSON.parse(section.match(/```json\n([\s\S]*?)\n```/)![1]));
  expect(plan).toMatchObject({ ok: true, video: 'off', frames: 192, timeline_path: expect.any(String), base_revision: 'new' });
  const [shot, ...rest] = state(plan).shots;
  expect(rest).toEqual([]);
  expect(shot.need).toBe('graphics');
  expect(shot.action).toMatch(/1s\b.*type.*3s\b.*press.*5s\b.*select/i);
  expect(shot.camera).toMatch(/search.*result/i);
});

it.each(['16:9', '4:5', '2:1'])('plans a %s video', aspect => {
  const plan = run({ ...brief(), op: 'plan', production: { video: 'auto' }, aspect });
  expect(plan).toMatchObject({ ok: true, next: 'review' });
  expect(state(plan).aspect).toBe(aspect);
  expect(read(plan, 'storyboard.html')).toContain(aspect);
});

it.each(['4', '0:5', '4:5:6', '4x5', '123456:1'])('refuses %s as an aspect', aspect => {
  expect(run({ ...brief(), op: 'plan', production: { video: 'auto' }, aspect })).toMatchObject({ ok: false, errorCode: 'INPUT' });
  expect(fs.existsSync(path.join(project, 'videos/main/direction'))).toBe(false);
});

function savedCut(storyboard?: object) {
  const dir = path.join(project, 'videos/main');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'manifest.json');
  const data = { schema_version: 4, id: 'main', label: 'Soleil', canvas: { width: 1080, height: 1350, fps: 24 },
    ...(storyboard && { storyboard }),
    scenes: [{ id: 'wide', duration: 2, design: { action: 'Lift', camera: 'Push', scene3d: { primitive: 'can', spin: 60 } },
      narration: { text: 'A revised ending.' } }] };
  fs.writeFileSync(file, JSON.stringify(data));
  return { file, data };
}

it('continues a cut made without a storyboard, from its own shots and shape', () => {
  // Desktop videos made before 2026-12-22 have a timeline and nothing in direction/.
  const { file, data } = savedCut();
  const status = run({ op: 'status' });
  expect(status).toMatchObject({ ok: true, projected: true, next: 'review', frames: 48 });
  const frame = run({ op: 'frame3d', base: status.revision, shot: 'wide', frame: 18 });
  expect(frame).toMatchObject({ ok: true, frame: 18, engine: 'three' });
  const approved = run({ op: 'approve', base: status.revision });
  expect(state(approved)).toMatchObject({ aspect: '4:5', shots: [{ id: 'wide', action: 'Lift', line: 'A revised ending.' }] });
  const staged = run({ op: 'stage3d', base: approved.revision, shot: 'wide' });
  expect(staged).toMatchObject({ ok: true, engine: 'three' });
  const poses = (name: string) => JSON.parse(fs.readFileSync(path.join(project, name), 'utf8')).poses;
  expect(poses(frame.recipe)[0]).toEqual(poses(staged.recipe)[18]);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(data);
  fs.writeFileSync(file, JSON.stringify({ ...data, scenes: [{ ...data.scenes[0], duration: 3 }] }));
  expect(run({ op: 'stage3d', base: approved.revision, shot: 'wide' })).toMatchObject({ ok: false, errorCode: 'STALE' });
});

it('keeps template direction for the edited cut without a storyboard folder', () => {
  const { shots, op, output, ...context } = brief();
  savedCut({ ...context, aspect: '4:5', model: 'generic', mode: 'director', number: 5, revision: '4'.repeat(64), production: { video: 'auto' } });
  const page = read(run({ op: 'approve', base: run({ op: 'status' }).revision }), 'storyboard.html');
  for (const cue of ['A revised ending.', 'clear square amber bottle', 'gold edge light']) expect(page).toContain(cue);
});

// A rectangular sign on a plain wall. Source positions and levels are known
// before any decoding, and differ from the optional search area.
async function sign(key: string, left: number | number[], width: number, grey: number, size = 200, height = width) {
  const pixels = Buffer.alloc(size * size, 16);
  for (let y = size / 2 - width / 2; y < size / 2 - width / 2 + height; y++) {
    for (const x of [left].flat()) pixels.fill(grey, y * size + x, y * size + x + width);
  }
  await sharp(pixels, { raw: { width: size, height: size, channels: 1 } }).png().toFile(path.join(project, key + '.png'));
  return { kind: 'image', path: key + '.png', id: key };
}

function shotList(assets: object[]) {
  fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets }));
  const input = brief();
  return { ...input, fps: 30, aspect: '1:1', shots: input.shots.map((s, i) => ({
    ...s, frames: [105, 90, 105][i], still: ['small', 'large', 'final'][i],
    ...(i ? { join: 'match', bridge: 'Keep the sign registered' } : {}),
  })) };
}

describe('storyboard package', () => {
  it('frames a chosen instant before review and reuses that pose, camera and lighting for production', async () => {
    const input = brief();
    const board = run({ ...input, op: 'plan', production: { video: 'off' }, shots: [
      { ...input.shots[0], scene3d: { primitive: 'can', spin: 60, orbit: 12, long_edge: 1920 } },
      { ...input.shots[1], join: 'action', scene3d: { primitive: 'can', style: 'realistic', metal: 0.8 } },
    ] });
    const request = { op: 'frame3d', base: board.revision, shot: 'detail', frame: 18 };
    const frame = run(request);
    expect(frame).toMatchObject({ ok: true, engine: 'blender', frame: 18, size: [540, 960] });
    expect(frame.script).toBeTruthy();
    expect(frame.final).toBeUndefined();
    const preview = JSON.parse(fs.readFileSync(path.join(project, frame.recipe), 'utf8'));
    expect(preview).toMatchObject({ frames: 1, startFrame: 66, poses: [{ yaw: 165, azimuth: 33 }] });
    expect(run({ ...request, frame: 72 })).toMatchObject({ ok: false, errorCode: 'FRAME' });
    const three = run({ ...request, shot: 'wide', frame: 0 });
    expect(three).toMatchObject({ ok: true, engine: 'three', size: [540, 960] });
    const manifest = JSON.parse(fs.readFileSync(path.join(project, 'videos', three.video_id, 'manifest.json'), 'utf8'));
    expect(manifest.scenes[0].duration).toBeCloseTo(1 / 24);
    expect(run({ op: 'stage3d', base: board.revision, shot: 'detail' })).toMatchObject({ ok: false, errorCode: 'REVIEW' });
    const image = await sign('frame', 80, 40, 160);
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets: [image] }));
    const attach = (key: string) => run({ op: 'revise', base: board.revision,
      changes: [{ id: 'detail', framing: { asset: image.id, frame: 18, key } }] });
    expect(attach(three.key)).toMatchObject({ ok: false, errorCode: 'STALE' });
    expect(attach(run({ ...request, frame: 17 }).key)).toMatchObject({ ok: false, errorCode: 'STALE' });
    const shown = attach(frame.key);
    expect(shown).toMatchObject({ ok: true, next: 'review', needs_framing: ['wide'] });
    expect(run({ op: 'approve', base: board.revision })).toMatchObject({ ok: false, errorCode: 'STALE' });
    const approved = run({ op: 'approve', base: shown.revision });
    const staged = run({ op: 'stage3d', base: approved.revision, shot: 'detail' });
    expect(staged).toMatchObject({ engine: 'hybrid', selected: 'blender', next: 'three' });
    const final = JSON.parse(fs.readFileSync(path.join(project, staged.recipe), 'utf8'));
    expect(final).toMatchObject({ frames: 72, size: [1080, 1920], parts: preview.parts, lights: preview.lights,
      camera: preview.camera, fov: preview.fov, metal: preview.metal });
    expect(final.poses[18]).toEqual(preview.poses[0]);
    const revised = run({ op: 'revise', base: approved.revision, changes: [{ id: 'wide', tuning: { fov: 42 } }] }, 'main', '--changes');
    expect(revised).toMatchObject({ next: 'review', needs_framing: ['wide', 'detail'] });
    expect(read(revised, 'storyboard.html')).not.toContain('data:image/png;base64,');
    expect(run({ ...request, base: revised.revision }).key).not.toBe(frame.key);
  });

  it('keeps custom scene stills separate from footage, refreshes one camera and pins the reviewed script', async () => {
    const input = brief();
    const assets = await Promise.all(['near', 'far', 'wider'].map((k,i) => sign(k, 60 + 10 * i, 40, 150)));
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets }));
    const scene = 'private-rig.py';
    fs.writeFileSync(path.join(project, scene), 'lens = 50');
    const a = run({ ...input, op: 'plan', production: { video: 'off' }, shots: input.shots.slice(0,2).map((s,i) => ({
      ...s, need: 'graphics', locked: i === 0, framing: { asset: assets[i].id, frame: 11, scene },
    })) });
    expect(a).toMatchObject({ ok: true, next: 'review' });
    const archive = new AdmZip(path.join(project, a.directory, 'delivery.zip'));
    expect(archive.readAsText('storyboard.html')).not.toContain(scene);
    expect(archive.readFile('stills/02.png')).toEqual(fs.readFileSync(path.join(project, 'far.png')));
    const job = JSON.parse(read(a, 'execution.json')).shots[1];
    expect(job).toMatchObject({ method: 'code', references: [] });
    expect(job.still).toBeUndefined();
    const edit = (base: string, patch: object, flag = '--changes') =>
      run({ op: 'revise', base, changes: [{ id: 'detail', ...patch }] }, 'main', flag);
    const words = edit(a.revision, { screen: 'Sale' });
    expect(state(words).shots[1].framing.asset).toBe('far');
    const b = edit(words.revision, { camera: 'Pull back' });
    expect(b).toMatchObject({ next: 'review', needs_framing: ['detail'] });
    expect(state(b).shots[0]).toEqual(state(a).shots[0]);
    expect(state(b).shots[1].framing).toBeUndefined();
    const framing = { frame: 11, scene: 'wider.py', asset: 'wider' };
    fs.writeFileSync(path.join(project, framing.scene), 'lens = 40');
    expect(edit(b.revision, { framing })).toMatchObject({ ok: false, errorCode: 'IMPORT' });
    const c = edit(b.revision, { framing }, '--input');
    expect(c).toMatchObject({ ok: true, next: 'review', affected: ['detail'] });
    expect(state(c).shots[1].framing.asset).toBe('wider');
    fs.writeFileSync(path.join(project, framing.scene), 'lens = 24');
    expect(run({ op: 'status' })).toMatchObject({ ok: false, errorCode: 'STALE' });
    expect(run({ op: 'approve', base: c.revision })).toMatchObject({ ok: false, errorCode: 'STALE' });
    fs.writeFileSync(path.join(project, framing.scene), 'lens = 40');
    expect(run({ op: 'approve', base: c.revision })).toMatchObject({ ok: true, next: 'produce' });
    fs.writeFileSync(path.join(project, framing.scene), 'lens = 24');
    expect(run({ op: 'status' })).toMatchObject({ ok: false, errorCode: 'STALE' });
  });

  it('limits framing to local review and preserves the fallback when a model is missing', () => {
    const plan = { op: 'plan', output: 'video', scope: 'continuity', title: 'Product', fps: 24, aspect: '16:9',
      production: { video: 'off' }, shots: [{ id: 'soda', action: 'Turn', frames: 24, scene3d: { model: 'soda' } }] };
    const frame = (video: string, input: object) => {
      const a = run({ ...plan, ...input }, video);
      expect(a.ok).toBe(true);
      return run({ op: 'frame3d', base: a.revision, shot: 'soda', frame: 8 }, video);
    };
    expect(frame('doc', { output: 'storyboard' })).toMatchObject({ ok: false, errorCode: 'REVIEW' });
    expect(frame('locked', { shots: [{ ...plan.shots[0], locked: true }] })).toMatchObject({ ok: false, errorCode: 'LOCKED' });
    expect(frame('main', {})).toMatchObject({ ok: false, errorCode: 'ASSET' });
    expect(run({ op: 'status' })).toMatchObject({ next: 'review', number: 1, needs_framing: ['soda'] });
    expect(fs.existsSync(path.join(project, 'render'))).toBe(false);
  });

  it('3D takes keep the old cut until a verified, current media swap and keep its audio and overlays', () => {
    const initial = run({ op: 'plan', output: 'video', scope: 'single', title: 'Test', fps: 24, aspect: '16:9',
      production: { video: 'off' }, shots: [{ id: 'box', action: 'Rotate', frames: 12,
        scene3d: { primitive: 'box', long_edge: 320 } }] });
    expect(initial.next).toBe('review');
    const a = run({ op: 'approve', base: initial.revision });
    expect(a.ok).toBe(true);
    const job = run({ op: 'stage3d', base: a.revision, shot: 'box' });
    const spec = { base: a.revision, shot: 'box', key: job.key, engine: 'three' };
    const take = { ...spec, op: 'take3d', asset: 'new' };
    const movie = path.join(project, job.preview);
    fs.mkdirSync(path.dirname(movie), { recursive: true });
    const generate = (n: number) => {
      const r = spawnSync(process.env.ORKAS_BUNDLED_FFMPEG || require('ffmpeg-static'),
        ['-v','error','-y','-f','lavfi','-i','testsrc2=s=320x180:r=24','-frames:v',String(n),movie]);
      expect(r.status).toBe(0);
    };
    const ledger = { assets: [{ id: 'new', kind: 'video', path: job.preview, origin: 'page' }] };
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify(ledger));
    generate(11);
    expect(run(take)).toMatchObject({ ok: false, errorCode: 'FRAME' });
    generate(12);
    const recorded = run(take);
    expect(recorded, JSON.stringify(recorded)).toMatchObject({ ok: true, frames: 12 });
    expect(read(a, recorded.page)).toContain('data:image/jpeg;base64,');
    const file = path.join(project, 'videos/main/manifest.json');
    const overlay = { id: 'overlay', at: 0, in: 0, dur: 0.2, asset: 'card' };
    const tracks = [{ kind: 'music', asset: 'bed' }];
    const cut = { schema_version: 3, id: 'main', canvas: { fps: 24, width: 320, height: 180 }, tracks, scenes: [
      { id: 'box', clips: [{id:'base',asset:'prior',in:0,dur:0.5},overlay], narration: {text: 'Shot', asset: 'voice'} },
    ] };
    const old = JSON.stringify(cut);
    fs.writeFileSync(file, old);
    const apply = { op: 'use3d', ...spec, manifest: createHash('sha256').update(old).digest('hex') };
    expect(run({ ...apply, manifest: '0'.repeat(64) })).toMatchObject({ ok: false, errorCode: 'STALE' });
    expect(fs.readFileSync(file, 'utf8')).toBe(old);
    expect(run(apply)).toMatchObject({ ok: true, asset: 'new' });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(after.scenes[0].clips[0].asset).toBe('new');
    expect(after.scenes[0].clips[1]).toEqual(overlay);
    expect(after.tracks).toEqual(tracks);
    expect(after.scenes[0].narration).toEqual(cut.scenes[0].narration);
    fs.appendFileSync(movie, 'changed');
    expect(run({ ...apply, manifest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }))
      .toMatchObject({ ok: false, errorCode: 'STALE' });
  });
  it('reopens a delivered 3D take locally, keeps alternatives out of the ZIP and restores by key after feedback', () => {
    const initial = run({ op: 'plan', output: 'video', scope: 'single', title: 'Can', fps: 24, aspect: '16:9',
      production: { video: 'off' }, shots: [{ id: 'can', action: 'Rotate', frames: 12,
        scene3d: { primitive: 'can', style: 'realistic', long_edge: 320 } }] });
    expect(initial.next).toBe('review');
    const a = run({ op: 'approve', base: initial.revision });
    const stage = (base: string) => run({ op: 'stage3d', base, shot: 'can' });
    const job = stage(a.revision);
    const movie = path.join(project, job.preview);
    fs.mkdirSync(path.dirname(movie), { recursive: true });
    const ff = spawnSync(process.env.ORKAS_BUNDLED_FFMPEG || require('ffmpeg-static'),
      ['-v','error','-f','lavfi','-i','testsrc2=s=320x180:r=24','-frames:v','12',movie]);
    expect(ff.status).toBe(0);
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({
      assets: [{ id: 'preview', kind: 'video', origin: 'page', path: job.preview }] }));
    const take = { op: 'take3d', base: a.revision, shot: 'can', key: job.key, engine: 'three', asset: 'preview' };
    expect(run(take).ok).toBe(true);
    const cut = { schema_version: 3, id: 'main', canvas: { fps: 24, width: 320, height: 180 },
      scenes: [{ id: 'can', clips: [{ id: 'plate', asset: 'preview', in: 0, dur: 0.5 }] }] };
    fs.writeFileSync(path.join(project, 'videos/main/manifest.json'), JSON.stringify(cut));
    fs.mkdirSync(path.join(project, 'versions'));
    fs.copyFileSync(movie, path.join(project, 'versions/main-v1.mp4'));
    const row = { id: 'v1', video_id: 'main', path: 'versions/main-v1.mp4', duration_sec: 0.5, canvas: '320x180',
      fps: 24, shipped_at: new Date().toISOString(), sha256: createHash('sha256').update(fs.readFileSync(movie)).digest('hex') };
    fs.writeFileSync(path.join(project,'versions.json'), JSON.stringify({ versions: [row] }));
    const b = run({ op: 'package', base: a.revision, version: 'v1' });
    expect(b).toMatchObject({ ok: true, delivered: 'v1' });
    expect(read(b, 'storyboard.html')).toContain('data:image/jpeg;base64,');
    expect(new AdmZip(path.join(project, b.directory, 'delivery.zip')).readAsText('storyboard.html'))
      .not.toContain('data:image/jpeg;base64,');
    expect(JSON.parse(read(b, 'cut3d.json'))).toEqual(cut);
    const c = run({ op: 'revise', base: b.revision, changes: [{ id: 'can', screen: 'Refresh' }] }, 'main', '--changes');
    expect(stage(c.revision)).toMatchObject({ ok: false, errorCode: 'REVIEW' });
    const confirmed = run({ op: 'approve', base: c.revision });
    expect(stage(confirmed.revision)).toMatchObject({ key: job.key, next: 'ready', selected: 'three' });
    const d = run({ op: 'revise', base: confirmed.revision, changes: [{ id: 'can', tuning: { preferred: 'blender' } }] });
    expect(stage(run({ op: 'approve', base: d.revision }).revision)).toMatchObject({ key: job.key, next: 'blender', selected: 'blender' });
  });
  it('3D shots preserve review, explicit routes, forward motion and reusable visual inputs', () => {
    const input = brief();
    const a = run({ ...input, production: { video: 'auto' }, shots: [
      { ...input.shots[0], frames: 24, need: 'motion', scene3d: { primitive: 'can', velocity: [1, 0, 0], spin: 90, orbit: 12 } },
      { ...input.shots[1], join: 'action', scene3d: { primitive: 'can', style: 'realistic' } },
      { ...input.shots[2], join: 'cut', scene3d: { primitive: 'sphere', physics: 'jelly' } },
      { id: 'logo', subjects: [], frames: 30, action: 'Rotate', scene3d: { primitive: 'box', engine: 'three', style: 'realistic' } },
    ] });
    expect(a).toMatchObject({ ok: true, next: 'review' });
    const rows = JSON.parse(read(a, 'execution.json'));
    expect(rows.shots.map((s: any) => s.engine)).toEqual(['three', 'hybrid', 'blender', 'three']);
    expect(rows.unpriced).toEqual([]);
    const stage = (base: string) => run({ op: 'stage3d', base, shot: 'detail' });
    expect(stage(a.revision)).toMatchObject({ ok: false, errorCode: 'REVIEW' });
    expect(fs.existsSync(path.join(project, 'blender'))).toBe(false);
    const b = run({ op: 'approve', base: a.revision });
    const job = stage(b.revision);
    expect(job).toMatchObject({ ok: true, engine: 'hybrid' });
    const scene = JSON.parse(read(b, 'scene3d.json')).shots[1];
    expect(scene).toMatchObject({ startFrame: 24, velocity: [1,0,0], spin: 90, orbit: 12 });
    const samples = JSON.parse(fs.readFileSync(path.join(project, job.recipe), 'utf8')).poses;
    expect(samples[0]).toMatchObject({ at: [1,0,0], yaw: 90, azimuth: 12 });
    expect(samples[1].at[0]).toBeCloseTo(1 + 1/24);
    expect(stage(b.revision).key).toBe(job.key);
    expect(fs.existsSync(path.join(project, 'videos', job.video_id, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(project, job.script))).toBe(true);
    expect(run({ op: 'take3d', base: b.revision, shot: 'detail', engine: 'blender', key: job.key, asset: 'missing' }).ok).toBe(false);
    expect(fs.existsSync(path.join(project, 'videos/main/manifest.json'))).toBe(false);
    const edit = (base: string, patch: object) => run({ op: 'revise', base, changes: [{ id: 'detail', ...patch }] }, 'main', '--changes');
    expect(edit(b.revision, { tuning: { model: 'outside' } }).ok).toBe(false);
    expect(edit(b.revision, { tuning: { fov: 181 } }).ok).toBe(false);
    const words = edit(b.revision, { screen: 'Just opened' });
    expect(stage(b.revision)).toMatchObject({ ok: false, errorCode: 'STALE' });
    const next = run({ op: 'approve', base: words.revision });
    expect(stage(next.revision).key).toBe(job.key);
    const look = edit(next.revision, { tuning: { light: 2, roughness: 0.4 } });
    expect(look).toMatchObject({ ok: true, next: 'review' });
    expect(stage(run({ op: 'approve', base: look.revision }).revision).key).not.toBe(job.key);
    const locked = edit(run({ op: 'status' }).revision, { locked: true });
    expect(stage(locked.revision)).toMatchObject({ ok: false, errorCode: 'LOCKED' });
    expect(edit(locked.revision, { tuning: { fov: 40 } })).toMatchObject({ ok: false, errorCode: 'LOCKED' });
  });

  it('passes only a verified local 3D take to the next generated action', () => {
    const plan = run({ op: 'plan', output: 'video', scope: 'continuity', title: 'Pass', fps: 24, aspect: '16:9',
      production: { video: 'hybrid' }, shots: [
        { id: 'offer', action: 'Turn', frames: 12, scene3d: { primitive: 'can', long_edge: 320 } },
        { id: 'open', action: 'Open', frames: 24, join: 'action', need: 'motion' },
      ] });
    const { revision: base } = run({ op: 'approve', base: plan.revision });
    const job = run({ op: 'stage3d', base, shot: 'offer' });
    const movie = path.join(project, job.preview);
    fs.mkdirSync(path.dirname(movie), { recursive: true });
    expect(spawnSync(process.env.ORKAS_BUNDLED_FFMPEG || require('ffmpeg-static'),
      ['-v','error','-f','lavfi','-i','testsrc2=s=320x180:r=24','-frames:v','12',movie]).status).toBe(0);
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets: ['plate','other'].map(id =>
      ({ id, kind: 'video', path: job.preview, origin: 'page' })) }));
    const handoff = { op: 'handoff', base, shot: 'open' };
    expect(run({ ...handoff, asset: 'plate' }).ok).toBe(false);
    expect(run({ op: 'take3d', base, shot: 'offer', engine: 'three', asset: 'plate', key: job.key }).ok).toBe(true);
    expect(run({ ...handoff, asset: 'other' }).ok).toBe(false);
    expect(run(handoff)).toMatchObject({ ok: true, from: 'offer', carry: 'first_frame' });
    fs.appendFileSync(movie, 'bad');
    expect(run({ ...handoff, asset: 'plate' }).ok).toBe(false);
  });
  it('3D scene binding rejects remote resources, unsafe files, unreviewed replacements and document renders', () => {
    const input = { op: 'plan', scope: 'single', output: 'video', title: 'Bottle', fps: 24,
      aspect: '16:9', production: { video: 'off' } };
    const shots = (model: string) => [{ id: 'can', action: 'Turn', frames: 24, scene3d: { model } }];
    expect(run({ ...input, shots: shots('../other') }).ok).toBe(false);
    const doc = run({ ...input, output: 'script', shots: shots('item') }, 'doc');
    expect(run({ op: 'stage3d', base: doc.revision, shot: 'can' }, 'doc')).toMatchObject({ ok: false, errorCode: 'REVIEW' });
    const folder = path.join(project, 'videos/main/assets/models');
    fs.mkdirSync(folder, { recursive: true });
    const invalid = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, images: [{ uri: 'https://example.invalid/item.png' }] }));
    const buf = Buffer.alloc(20 + Math.ceil(invalid.length / 4) * 4, 32);
    buf.write('glTF'); buf.writeUInt32LE(2, 4); buf.writeUInt32LE(buf.length, 8);
    buf.writeUInt32LE(buf.length - 20, 12); buf.write('JSON', 16); invalid.copy(buf, 20);
    fs.writeFileSync(path.join(folder, 'item.glb'), buf);
    const initial = run({ ...input, shots: shots('item') });
    const a = run({ op: 'approve', base: initial.revision });
    expect(a.ok).toBe(true);
    expect(run({ op: 'stage3d', base: a.revision, shot: 'can' })).toMatchObject({ ok: false, errorCode: 'ASSET' });
    fs.writeFileSync(path.join(folder, 'item.glb'), 'new');
    expect(run({ op: 'stage3d', base: a.revision, shot: 'can' })).toMatchObject({ ok: false, errorCode: 'STALE' });
  });
  it('unified shots preserve the director stop, reuse, retime and lock boundaries', () => {
    const input = brief();
    const shots = input.shots.map((s, i) => ({ ...s, need: i === 2 ? 'graphics' : 'motion',
      ...(i === 1 ? { join: 'action', limit: 7, retries: 1 } : {}) }));
    const a = run({ ...input, shots, production: { video: 'hybrid', limit: 12 } });
    expect(a).toMatchObject({ ok: true, next: 'review' });
    const plan = JSON.parse(read(a, 'execution.json'));
    expect(plan.shots.map((s: any) => s.method)).toEqual(['video', 'video', 'code']);
    expect(plan.shots[1]).toMatchObject({ id: 'detail', carry: 'first_frame', from: 'wide', start: 48, end: 120, limit: 7 });
    expect(run({ op: 'handoff', base: a.revision, shot: 'detail' })).toMatchObject({ ok: false, errorCode: 'REVIEW' });
    const b = run({ op: 'approve', base: a.revision });
    const c = run({ op: 'revise', base: b.revision, changes: [{ id: 'wide', action: 'Move faster' }] });
    expect(JSON.parse(read(c, 'execution.json')).affected).toEqual(['wide', 'detail']);
    const d = run({ op: 'revise', base: c.revision, changes: [{ id: 'detail', locked: true }] });
    const e = run({ op: 'revise', base: d.revision, changes: [{ id: 'wide', action: 'Reframe' }] });
    expect(JSON.parse(read(e, 'execution.json'))).toMatchObject({ affected: ['wide'], check_locked: ['detail'] });
    expect(run({ op: 'revise', base: e.revision, changes: [{ id: 'wide', limit: 20 }] }, 'main', '--changes').ok).toBe(false);
    expect(run({ op: 'revise', base: e.revision, changes: [{ id: 'end', carry: 'first_frame' }] }).ok).toBe(false);
    const local = run({ ...input, op: 'plan', mode: 'quick', shots, production: { video: 'off' } }, 'social');
    expect(local).toMatchObject({ ok: true, next: 'review' });
    expect(JSON.parse(read(local, 'execution.json')).shots.map((s: any) => s.method)).toEqual(['code', 'code', 'code']);
    expect(run({ ...input, op: 'plan', mode: 'smart', output: 'script', production: { video: 'off' } }, 'draft').next).toBe('document');
  });

  it('unified shots extract the last clean trimmed frame, verify real cuts and reject a stale source', async () => {
    const ffmpeg = (await import('ffmpeg-static')).default!;
    const file = path.join(project, 'plate.mp4');
    const result = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=6',
      '-vf', "drawbox=color=black:t=fill:enable='between(n,47,49)'", '-y', file]);
    expect(result.status).toBe(0);
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets: [{ kind: 'video', path: 'plate.mp4', id: 'plate' }] }));
    const input = brief();
    const a = run({ ...input, aspect: '16:9', production: { video: 'auto' }, shots: input.shots.map((s, i) => ({
      ...s, ...(i === 0 ? { source: 'plate' } : i === 1 ? { join: 'action', need: 'motion' } : {}),
    })) });
    expect(a.ok).toBe(true);
    const b = run({ op: 'approve', base: a.revision });
    const args = { op: 'handoff', base: b.revision, shot: 'detail' };
    const hand = run(args);
    expect(hand).toMatchObject({ ok: true, frame: 46, from: 'wide', shot: 'detail', carry: 'first_frame' });
    expect(await sharp(path.join(project, hand.first_frame)).metadata()).toMatchObject({ width: 160, height: 90 });
    expect(run(args).first_frame).toBe(hand.first_frame);
    expect(run({ ...args, shot: 'end' })).toMatchObject({ ok: true, carry: 'none' });
    const report = run({ op: 'inspect', base: b.revision, asset: 'plate' });
    expect(report).toMatchObject({ ok: true, joins: [{ shot: 'detail', review: true }, { shot: 'end' }] });
    fs.appendFileSync(file, 'changed');
    expect(run(args)).toMatchObject({ ok: false, errorCode: 'STALE' });
  });

  it('unified shots reconcile a canvas edit by scene ID and never overwrite a stale timeline or retain obsolete audio', () => {
    const input = brief();
    const a = run({ ...input, production: { video: 'off' } });
    const file = path.join(project, 'videos', 'main', 'manifest.json');
    const manifest = { schema_version: 3, id: 'main', label: 'Spot', canvas: { fps: 24, width: 720, height: 1280 },
      scenes: [{ id: 'wide', duration: 2, text: { title: { value: 'New copy' } } },
        { id: 'detail', duration: 3, narration: { text: 'Last light.', asset: 'vo' } },
        { id: 'end', duration: 1 }], tracks: [{ kind: 'music', asset: 'theme', volume: 0.4 }] };
    fs.writeFileSync(file, JSON.stringify(manifest));
    const b = run({ op: 'sync', base: a.revision, direction: 'pull' });
    expect(b).toMatchObject({ ok: true, next: 'review', affected: ['wide'] });
    expect(state(b).shots[0].screen).toBe('New copy');
    const c = run({ op: 'revise', base: b.revision, changes: [{ id: 'detail', line: 'First light.' }] });
    const d = run({ op: 'approve', base: c.revision });
    const diff = run({ op: 'sync', base: d.revision });
    expect(diff.changed).toEqual(['detail']);
    const push = { op: 'sync', direction: 'push', base: d.revision, manifest: diff.manifest };
    fs.appendFileSync(file, ' ');
    expect(run(push)).toMatchObject({ ok: false, errorCode: 'STALE' });
    fs.writeFileSync(file, JSON.stringify(manifest));
    expect(run(push)).toMatchObject({ ok: true, changed: ['detail'], narration_required: ['detail'] });
    const updated = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(updated.scenes[1].narration).toEqual({ text: 'First light.' });
    expect(updated.tracks).toEqual(manifest.tracks);
    expect(run({ op: 'sync', base: d.revision }).changed).toEqual([]);
  });

  it('unified shots export the same decisions in the offline page, sheet and brief without delegating payment', () => {
    const a = run({ ...brief(), production: { video: 'off', limit: 40 } });
    expect(read(a, 'storyboard.html')).toContain('Production method');
    expect(read(a, 'handoff.md')).toContain('Code animation');
    const b = run({ op: 'revise', base: a.revision,
      changes: [{ id: 'detail', need: 'motion', carry: 'motion', accept: 'Keep the amber cap.' }] }, 'main', '--changes');
    expect(b).toMatchObject({ ok: true, next: 'review' });
    expect(read(b, 'shots.csv')).toContain('Keep the amber cap.');
    expect(JSON.parse(read(b, 'execution.json')).shots[1].method).toBe('code');
    expect(run({ op: 'revise', base: b.revision, changes: [{ id: 'detail', retries: 10 }] }, 'main', '--changes').ok).toBe(false);
  });

  it('unified shots keep a minimal quick task light and stop at an unusable black tail', async () => {
    const ffmpeg = (await import('ffmpeg-static')).default!;
    const file = path.join(project, 'fade.mp4');
    expect(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=24:d=2', '-y', file]).status).toBe(0);
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets: [{ id: 'fade', kind: 'video', path: 'fade.mp4' }] }));
    const input = { op: 'plan', scope: 'single', mode: 'quick', output: 'video', fps: 24, aspect: '16:9',
      title: 'Trim', production: { video: 'off' }, shots: [{ id: 'a', frames: 48, action: 'Trim', source: 'fade' }] };
    const a = run(input);
    expect(a).toMatchObject({ ok: true, next: 'review', page: 'storyboard.html' });
    const approved = run({ op: 'approve', base: a.revision });
    expect(approved.next).toBe('produce');
    expect(run({ op: 'revise', base: approved.revision, changes: [{ id: 'a', action: 'Trim again' }] }).next).toBe('review');
    expect(JSON.parse(read(a, 'execution.json')).shots[0]).toMatchObject({ source: 'fade', method: 'edit' });
    const b = run({ ...input, mode: 'smart', shots: [...input.shots, {
      id: 'b', frames: 48, action: 'Follow', join: 'action', need: 'motion', carry: 'first_frame' }] }, 'other');
    expect(run({ op: 'handoff', base: b.revision, shot: 'b' }, 'other')).toMatchObject({ ok: false, errorCode: 'REVIEW' });
  });

  it('unified shots clear a previous carry when changing a match into a scene reset', () => {
    const input = brief();
    const a = run({ ...input, production: { video: 'auto' }, shots: input.shots.map((s, i) =>
      i === 1 ? { ...s, carry: 'reference' } : s) });
    const b = run({ op: 'revise', base: a.revision, changes: [{ id: 'detail', join: 'reset' }] }, 'main', '--changes');
    expect(b.ok).toBe(true);
    expect(JSON.parse(read(b, 'execution.json')).shots[1].carry).toBe('none');
  });

  const archive = (r: any) => new AdmZip(path.join(project, r.directory, 'delivery.zip'));

  it('delivers editable production documents, shareable previews and real spreadsheet cells from one revision', async () => {
    const input = brief();
    const still = await sign('preview', 30, 40, 110);
    const identity = await sign('identity', 65, 20, 180);
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets: [still, identity] }));
    const a = run({ ...input, output: 'storyboard', creative: { audience: 'Collectors', concept: 'Catch the sun' },
      subjects: [{ ...input.subjects[0], asset: identity.id }, input.subjects[1]],
      shots: input.shots.map(s => ({ ...s, still: s.id === 'detail' ? undefined : still.id, screen: '=2+2' })) });
    expect(a).toMatchObject({ ok: true, next: 'document', page: 'storyboard.html', archive: 'delivery.zip' });
    const zip = archive(a);
    expect(zip.test()).toBe(true);
    for (const name of ['storyboard.html', 'brief.md', 'screenplay.md', 'art.md', 'script.md', 'sound.md',
      'prompts.md', 'references.md', 'edit.md', 'checks.md', 'handoff.md', 'shots.csv', 'shots.xlsx']) {
      expect(zip.readFile(name)?.equals(fs.readFileSync(path.join(project, a.directory, name)))).toBe(true);
    }
    expect(zip.getEntries().filter(e => e.entryName.startsWith('stills/'))).toHaveLength(1);
    expect(zip.readFile('stills/01.png')).toEqual(fs.readFileSync(path.join(project, still.path)));
    expect(zip.getEntries().some(e => /board\.json|briefs\.json|\.mp4|identity\.png/.test(e.entryName))).toBe(false);
    expect(zip.readAsText('storyboard.html')).not.toContain(fs.readFileSync(path.join(project, identity.path)).toString('base64'));
    expect(zip.readAsText('brief.md')).toContain('Collectors');
    expect(zip.readAsText('screenplay.md')).toContain('Last light.');
    expect(zip.readAsText('art.md')).toContain('gold edge light');
    expect(zip.readAsText('edit.md')).toContain('reflection tracks rim');
    expect(zip.readAsText('checks.md')).toContain('ANCHOR');
    expect(zip.readAsText('shots.csv')).toContain("'=2+2");
    const book = new AdmZip(zip.readFile('shots.xlsx')!);
    expect(book.test()).toBe(true);
    const xml = book.readAsText('xl/worksheets/sheet1.xml');
    expect(xml).toContain('<v>72</v>');
    expect(xml).toContain('=2+2');
    expect(xml).not.toContain('<f>');
    expect(run({ op: 'package', base: a.revision, version: 'v1' })).toMatchObject({ ok: false });
  });

  it('round trips editorial changes into the next review and keeps saved shots, assets and prior approvals protected', () => {
    const first = run(brief());
    const a = run({ op: 'approve', base: first.revision });
    const apply = (base: string, extra: object) => run({ op: 'revise', base, changes: [], ...extra }, 'main', '--changes');
    for (const extra of [{ creative: { approved: true } }, { descriptions: [{ id: 'flask', asset: 'foreign' }] },
      { changes: [{ id: 'detail', prompt_override: 1 }] }, { delivery: { id: 'v1' } }]) {
      expect(apply(a.revision, extra).ok).toBe(false);
    }
    const b = apply(a.revision, { title: 'Evening tide', creative: { goal: 'Sell fragrance', music: 'Soft piano', edit: 'Cut on the swell' },
      descriptions: [{ id: 'flask', look: 'brass cap' }], changes: [{ id: 'wide', locked: true },
        { id: 'detail', scene: 'Golden tide', line: 'A last wave', prompt_override: 'Follow the ripple', sound: 'foam' }] });
    expect(b).toMatchObject({ ok: true, next: 'review', locked: ['wide'] });
    expect(read(b, 'brief.md')).toContain('Evening tide');
    expect(read(b, 'handoff.md')).toContain('Music & rhythm · Soft piano');
    expect(read(b, 'handoff.md')).toContain('Action · Light pools');
    expect(read(b, 'handoff.md')).toContain('Camera · 85 mm, push right');
    expect(state(b).subjects[0].look).toBe('brass cap');
    expect(JSON.parse(read(b, 'briefs.json')).shots[1].prompt).toBe('Follow the ripple');
    for (const [file, value] of Object.entries({ 'screenplay.md': 'Golden tide', 'sound.md': 'A last wave',
      'script.md': 'foam', 'edit.md': 'Cut on the swell', 'prompts.md': 'Follow the ripple', 'handoff.md': 'A last wave' })) {
      expect(archive(b).readAsText(file)).toContain(value);
    }
    expect(read(a, 'screenplay.md')).toContain('Last light.');
    expect(apply(a.revision, { creative: { goal: 'Overwrite' } }).errorCode).toBe('STALE');
    expect(apply(b.revision, { descriptions: [{ id: 'flask', look: 'new' }] }).errorCode).toBe('LOCKED');
    expect(apply(b.revision, { changes: [{ id: 'wide', scene: 'Changed' }] }).errorCode).toBe('LOCKED');
    const c = apply(b.revision, { creative: { goal: 'New goal' }, changes: [{ id: 'detail', prompt_override: '' }] });
    expect(read(c, 'sound.md')).toContain('Soft piano');
    expect(JSON.parse(read(c, 'briefs.json')).shots[1].prompt).toContain('brass cap');
    expect(read(c, 'prompts.md')).not.toContain('Follow the ripple');
  });

  it('restyles open shots across revisions without moving a cut, changing the locked look or authorizing work', () => {
    const input = brief();
    const first = run({ ...input, production: { video: 'off', limit: 0 }, shots: [
      { ...input.shots[0], locked: true }, { ...input.shots[1], prompt_override: 'Keep the silhouette' },
      { ...input.shots[2], scene3d: { primitive: 'can', fov: 42, spin: 30, style: 'realistic' } },
    ] });
    const ready = run({ op: 'approve', base: first.revision });
    const original = state(ready);
    const style = { name: 'Moonlight', brief: 'Soft porcelain reflections', palette: ['#111633', '#409dcb', '#ffebdc'] };
    const apply = (base: string, extra: object = {}) =>
      run({ op: 'revise', base, changes: [], style, ...extra }, 'main', '--changes');
    for (const invalid of [{ ...style, asset: 'private' }, { ...style, palette: ['#fff', '#333333', 'url(x)'] },
      { ...style, brief: 'x'.repeat(501) }, { ...style, name: '' }]) {
      expect(apply(ready.revision, { style: invalid }).ok).toBe(false);
    }
    expect(run({ op: 'status' }).revision).toBe(ready.revision);
    const changed = apply(ready.revision);
    expect(changed).toMatchObject({ ok: true, next: 'review', affected: ['detail', 'end'], locked: ['wide'],
      frames: 144, needs_framing: ['end'] });
    expect(apply(ready.revision)).toMatchObject({ ok: false, errorCode: 'STALE' });
    const board = state(changed);
    expect(board.shots.map(({ style: _, ...s }: any) => s)).toEqual(original.shots);
    expect(board.shots[0]).toEqual(original.shots[0]);
    expect(board.approvedAt).toBeUndefined();
    const plan = JSON.parse(read(changed, 'execution.json'));
    expect(plan).toMatchObject({ video: 'off', limit: 0, shots: [
      { task: 'locked', start: 0, end: 48 }, { style, start: 48, end: 120 }, { style, start: 120, end: 144 },
    ] });
    const prompts = JSON.parse(read(changed, 'briefs.json')).shots;
    expect(prompts[0]).toEqual(JSON.parse(read(ready, 'briefs.json')).shots[0]);
    expect(prompts[1].prompt).toContain('Keep the silhouette');
    for (const s of prompts.slice(1)) {
      expect(s.prompt).toContain(style.brief);
      expect(s.prompt).toContain('#409dcb');
    }
    for (const file of ['prompts.md', 'handoff.md', 'art.md', 'script.md', 'shots.csv']) {
      expect(read(changed, file)).toContain('Moonlight');
    }
    const frame = run({ op: 'frame3d', base: changed.revision, shot: 'end', frame: 0 });
    const recipe = JSON.parse(fs.readFileSync(path.join(project, frame.recipe), 'utf8'));
    expect(recipe).toMatchObject({ background: '#111633', fov: 42, spin: 30 });
    expect(recipe.lights.map((item: any) => item.color)).toContain('#409dcb');
    const again = apply(changed.revision, { changes: [{ id: 'detail', locked: true }], style: { ...style, name: 'Mist' } });
    expect(again).toMatchObject({ ok: true, affected: ['end'] });
    expect(JSON.parse(read(again, 'briefs.json')).shots[1]).toEqual(prompts[1]);
    expect(apply(again.revision, { changes: [{ id: 'end', locked: true }] })).toMatchObject({ ok: false, errorCode: 'LOCKED' });
    const reset = apply(again.revision, { style: null });
    expect(state(reset).shots[2]).toEqual(original.shots[2]);
    expect(state(reset).shots[1].style).toEqual(style);
    expect(state(ready)).toEqual(original);
    const text = apply(reset.revision, { style: { brief: 'Frosted glass' } });
    const notes = JSON.parse(read(text, 'briefs.json')).shots;
    expect(notes[2].prompt).toContain('Frosted glass');
    expect(notes[2].prompt).toContain('gold edge light');
    expect(notes[1]).toEqual(prompts[1]);
    expect(JSON.parse(read(text, 'scene3d.json')).shots).toEqual(JSON.parse(read(ready, 'scene3d.json')).shots);
  });

  it('validates planned sheet timings together, protects locks and rebuilds the edit clock on return', () => {
    const a = run(brief());
    const apply = (base: string, timings: object[]) => run({ op: 'revise', base, changes: [], timings }, 'main', '--changes');
    for (const timings of [[{ id: 'detail', frames: 0 }], [{ id: 'wide', frames: 15.5 }],
      [{ id: 'wide', frames: 16000 }], [{ id: 'wide', frames: 1, asset: 'new' }],
      [{ id: 'detail', frames: 6, transition_frames: 7 }], [{ id: 'wide', frames: 47 }, { id: 'wide', frames: 46 }]]) {
      expect(apply(a.revision, timings).ok).toBe(false);
    }
    const b = apply(a.revision, [{ id: 'wide', frames: 50 }, { id: 'detail', frames: 70, transition_frames: 8 }]);
    expect(b).toMatchObject({ ok: true, frames: 144 });
    expect(JSON.parse(read(b, 'briefs.json')).shots[1]).toMatchObject({ start: 50, end: 120, frames: 70,
      transition_frames: 8, join: { window: [46, 54], inspect_frames: [49, 50] } });
    expect(read(b, 'edit.md')).toContain('00:00:02:02');
    const locked = run({ op: 'revise', base: b.revision, changes: [{ id: 'detail', locked: true }] });
    expect(apply(locked.revision, [{ id: 'wide', frames: 39 }]).errorCode).toBe('LOCKED');
    expect(apply(locked.revision, [{ id: 'end', transition_frames: 5 }]).errorCode).toBe('LOCKED');
  });

  it('attaches only an explicitly selected current shipped MP4 after approval, with no private receipt data', () => {
    const first = run(brief());
    const attach = (base: string) => run({ op: 'package', base, version: 'v1' });
    expect(attach(first.revision).ok).toBe(false);
    const a = run({ op: 'approve', base: first.revision });
    expect(archive(a).getEntry('final.mp4')).toBeNull();
    const movie = Buffer.from('000000146674797069736f6d0000000069736f6d', 'hex');
    fs.mkdirSync(path.join(project, 'versions'));
    fs.writeFileSync(path.join(project, 'versions/main-v1.mp4'), movie);
    const record = { id: 'v1', video_id: 'main', path: 'versions/main-v1.mp4', duration_sec: 6, canvas: '540x960',
      fps: 24, shipped_at: new Date().toISOString(), warnings: ['AUDIO_LOW'], override: { codes: ['TEST'], reason: 'PRIVATE' },
      sha256: createHash('sha256').update(movie).digest('hex') };
    const ledger = (...versions: object[]) => fs.writeFileSync(path.join(project, 'versions.json'), JSON.stringify({ versions }));
    for (const patch of [{ video_id: 'other' }, { path: '../private.mp4' }, { sha256: '0'.repeat(64) },
      { shipped_at: '2020-01-01T00:00:00Z' }]) {
      ledger({ ...record, ...patch });
      expect(attach(a.revision).ok).toBe(false);
    }
    ledger(record, { ...record, id: 'v2' });
    expect(attach(a.revision).ok).toBe(false);
    ledger(record);
    const b = attach(a.revision);
    expect(b).toMatchObject({ ok: true, delivered: 'v1' });
    expect(archive(b).readFile('final.mp4')).toEqual(movie);
    expect(read(b, 'checks.md')).toContain('AUDIO_LOW');
    expect(read(b, 'storyboard.html')).not.toContain('PRIVATE');
    expect(read(b, 'storyboard.html')).toContain('main-v1.mp4');
    expect(archive(b).readAsText('storyboard.html')).not.toContain('main-v1.mp4');
    const apply = (base: string, patch: object) => run({ op: 'revise', base, changes: [], ...patch }, 'main', '--changes');
    const shot = { id: 'detail', feedback: 'Keep the reflection', voice: 'Soft and low', screen: 'Sunset',
      cue_in: 6, cue_out: 67, join: 'sound', bridge: 'Wind continues' };
    for (const cue of [{ cue_in: -1 }, { cue_out: 73 }, { cue_out: 6 }, { cue_in: 3.2 }]) {
      expect(apply(b.revision, { changes: [{ ...shot, ...cue }] }).ok).toBe(false);
    }
    const c = apply(b.revision, { changes: [shot], timings: [{ id: shot.id, transition_frames: 8 }] });
    expect(c.next).toBe('review');
    expect(state(c).shots[1]).toMatchObject({ ...shot, transition_frames: 8 });
    expect(read(c, 'sound.md')).toContain('Soft and low');
    expect(read(c, 'sound.md')).toContain('00:00:02:06');
    expect(read(c, 'edit.md')).toContain('Keep the reflection');
    expect(archive(c).getEntry('final.mp4')).toBeNull();
    const ready = run({ op: 'approve', base: c.revision });
    const v2 = Buffer.concat([movie, Buffer.from('new')]);
    fs.writeFileSync(path.join(project, 'versions/main-v2.mp4'), v2);
    ledger(record, { ...record, video_id: 'other', path: 'versions/other-cut.mp4' },
      { ...record, id: 'v2', path: 'versions/main-v2.mp4', shipped_at: new Date().toISOString(),
        sha256: createHash('sha256').update(v2).digest('hex') });
    const d = run({ op: 'package', base: ready.revision, version: 'v2' });
    expect(read(d, 'storyboard.html')).toContain('main-v1.mp4');
    expect(read(d, 'storyboard.html')).not.toContain('other-cut');
    expect(archive(d).readAsText('storyboard.html')).not.toContain('main-v1.mp4');
    expect(apply(b.revision, { changes: [shot] }).errorCode).toBe('STALE');
    expect(apply(d.revision, { restore: 'v2' }).ok).toBe(false);
    expect(apply(d.revision, { restore: 'v1', changes: [shot] }).ok).toBe(false);
    // A lock change creates a new board, but the two shipped movies stay the same.
    const toggleLock = (base: string, locked: boolean) => {
      const edited = apply(base, { changes: [{ id: 'wide', locked }] });
      expect(edited).toMatchObject({ ok: true, next: 'produce' });
      const packed = run({ op: 'package', base: edited.revision, version: 'v2' });
      expect(packed).toMatchObject({ ok: true, delivered: 'v2' });
      expect(archive(packed).readFile('final.mp4')).toEqual(v2);
      expect(read(packed, 'storyboard.html').match(/main-v\d+\.mp4/g)).toEqual(['main-v2.mp4', 'main-v1.mp4']);
      expect(state(packed).history).toMatchObject([{ id: 'v1', number: b.number }, { id: 'v2', number: packed.number }]);
      return packed;
    };
    const locked = toggleLock(d.revision, true);
    expect(apply(locked.revision, { restore: 'v1' }).errorCode).toBe('LOCKED');
    const unlocked = toggleLock(locked.revision, false);
    const restored = apply(unlocked.revision, { restore: 'v1' });
    expect(restored).toMatchObject({ ok: true, next: 'review' });
    expect(state(restored).shots).toEqual(state(b).shots);
    expect(archive(restored).getEntry('final.mp4')).toBeNull();
    expect(archive(b).readFile('final.mp4')).toEqual(movie);
    expect(archive(d).readFile('final.mp4')).toEqual(v2);
  });

  it('requires an explicit direct edit hash and refuses outstanding redos or a stale direct cut', async () => {
    const { shipVideoFile } = await import('../../../src/main/features/video_timeline_ship');
    const { bundledFfmpegPaths } = await import('../../../src/main/util/bundled-runtime');
    const first = run(brief());
    const request = run({ op: 'revise', base: first.revision, changes: [{ id: 'detail', redo: true }] });
    const a = run({ op: 'approve', base: request.revision });
    const file = path.join(project, 'clip.mp4');
    const fixture = spawnSync(bundledFfmpegPaths().ffmpeg as string, ['-nostdin', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=24:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', file]);
    expect(fixture.status, fixture.stderr?.toString()).toBe(0);
    const result = await shipVideoFile({ productionDirAbs: project, allowedRoots: [work], videoPathAbs: file,
      expect: { aspect: '9:16', durationSec: 6, hasAudio: false } });
    expect(result).toMatchObject({ ok: true, version: { id: 'v1' } });
    const version = result.version as { path: string; sha256: string };
    const movie = fs.readFileSync(path.join(project, version.path));
    const sha256 = createHash('sha256').update(movie).digest('hex');
    expect(version.sha256).toBe(sha256);
    const op = { op: 'package', version: 'v1' };
    expect(run({ ...op, base: a.revision, direct: sha256 }).ok).toBe(false);
    const { revision: base } = run({ op: 'complete', base: a.revision, ids: ['detail'] });
    expect(run({ ...op, base }).ok).toBe(false);
    expect(run({ ...op, base, direct: true }).ok).toBe(false);
    expect(run({ ...op, base, direct: 'e'.repeat(64) }).ok).toBe(false);
    const packed = run({ ...op, base, direct: sha256 });
    expect(packed).toMatchObject({ ok: true, delivered: 'v1' });
    expect(archive(packed).readFile('final.mp4')?.equals(movie)).toBe(true);
  });

  it('resolves actual shot constraints before editing a supplied sequence, with explicit mode and document priority', () => {
    const request = { op: 'route', scope: 'sequence', output: 'video', shots: [{}, { join: 'match' }] };
    expect(run(request)).toMatchObject({ mode: 'director', next: 'board' });
    expect(run({ ...request, shots: [{ locked: true }] })).toMatchObject({ mode: 'director', next: 'board' });
    expect(run({ ...request, shots: [{}, { join: 'cut' }] })).toMatchObject({ mode: 'smart', next: 'board' });
    expect(run({ ...request, mode: 'quick' })).toMatchObject({ mode: 'quick', next: 'board' });
    expect(run({ ...request, output: 'storyboard' })).toMatchObject({ next: 'document' });
    expect(run({ ...request, shots: [{ locked: 'true' }] })).toMatchObject({ ok: false });
    const board = run({ ...brief(), scope: 'sequence' });
    expect(board).toMatchObject({ mode: 'director', next: 'review' });
    expect(run(request)).toMatchObject({ next: 'review', revision: board.revision });
    expect(run({ ...request, mode: 'smart' }, 'other')).toMatchObject({ mode: 'smart', next: 'board' });
    expect(fs.readdirSync(project).sort()).toEqual(['request.json', 'videos']);
  });

  it('measures the actual sign and exports frame-accurate matching without changing duration or sources', async () => {
    const input = shotList([await sign('small', 80, 40, 100), await sign('large', 80, 60, 200),
      await sign('final', 200, 60, 160, 400)]);
    const a = run(input);
    expect(a).toMatchObject({ ok: true, frames: 300, next: 'review' });
    const { shots } = JSON.parse(read(a, 'briefs.json'));
    expect(shots.map((s: any) => [s.start, s.end, s.frames, s.transition_frames])).toEqual([
      [0, 105, 105, 0], [105, 195, 90, 12], [195, 300, 105, 12],
    ]);
    expect(shots[0].zoom).toEqual([1, 1.5]);
    expect(shots[2].zoom).toEqual([2, 1]);
    expect(shots[1].join).toMatchObject({ window: [99, 111], inspect_frames: [104, 105],
      match: { status: 'measured',
        outgoing: { x: 100, y: 100, width: 40, height: 40, luma: 100, offset: [0.05, 0], gain: 1 },
        incoming: { x: 110, y: 100, width: 60, height: 60, luma: 200, offset: [0, 0], gain: 0.5 } } });
    expect(shots[2].join.match.incoming.offset[0]).toBeCloseTo(-0.1);
    for (const filename of ['storyboard.html', 'script.md', 'shots.csv']) {
      const file = read(a, filename);
      for (const token of ['105', '90', '12', '99', '111', '1.5', '0.5']) expect(file).toContain(token);
    }
    const b = run({ op: 'approve', base: a.revision });
    expect(b.next).toBe('produce');
    expect(read(b, 'briefs.json')).toBe(read(a, 'briefs.json'));
    expect(run({ op: 'route', scope: 'single', output: 'video' })).toMatchObject({
      mode: 'director', next: 'produce', revision: b.revision,
    });
    const lock = run({ op: 'revise', base: b.revision, changes: [{ id: 'wide', locked: true }] });
    expect(run({ op: 'revise', base: lock.revision, changes: [{ id: 'detail', still: 'small' }] }))
      .toMatchObject({ ok: false, errorCode: 'LOCKED' });
    const patch = run({ op: 'revise', base: lock.revision, changes: [{ id: 'end', transition_frames: 7 }] });
    expect(patch).toMatchObject({ frames: 300, next: 'review' });
    expect(JSON.parse(read(patch, 'briefs.json')).shots[2].join.window).toEqual([192, 199]);
    expect(fs.readdirSync(project).sort()).toEqual(['assets.json', 'final.png', 'large.png', 'request.json', 'small.png', 'videos']);
  });

  it('rounds cumulative seconds once per cut and refuses conflicting or sub-frame durations', () => {
    const timed = { ...brief(), fps: 30, shots: brief().shots.map(({ frames, ...row }) => ({
      ...row, seconds: 10 / 3, join: row.id === 'wide' ? 'cut' : 'match',
    })) };
    const request = { ...timed, fps: 25 };
    const a = run(request);
    expect(a).toMatchObject({ ok: true, frames: 250 });
    expect(state(a).shots.map((s: any) => s.frames)).toEqual([83, 84, 83]);
    expect(JSON.parse(read(a, 'briefs.json')).shots[2].join.window).toEqual([162, 172]);
    for (const invalid of [{ seconds: 0.001 }, { seconds: '3' }, { frames: 50 }]) {
      expect(run({ ...timed, shots: [{ ...timed.shots[0], ...invalid }] }, 'invalid')).toMatchObject({ errorCode: 'INPUT' });
    }
  });

  it('isolates one of two subjects, aligns a partially visible edge and rejects clipped or corrupt measurements', async () => {
    const refs = [await sign('small', [30, 130], 40, 100), await sign('large', 80, 60, 200, 200, 36),
      await sign('final', 0, 40, 180)];
    const input = shotList(refs);
    const a = run(input);
    expect(a).toMatchObject({ ok: true, next: 'review' });
    expect(JSON.parse(read(a, 'briefs.json')).shots.slice(1).map((s: any) => s.join.match.status))
      .toEqual(['unmeasured', 'unmeasured']);
    const b = run({ op: 'revise', base: a.revision, changes: [
      { id: 'wide', end_anchor: { box: [0.5, 0.2, 0.5, 0.6] } }, { id: 'detail', align: 'top' },
    ] });
    expect(b).toMatchObject({ ok: true, next: 'review' });
    expect(JSON.parse(read(b, 'briefs.json')).shots[1].join.match).toMatchObject({
      status: 'measured', align: 'top', crop: true,
      outgoing: { x: 150, y: 100, zoom: 1.5, offset: [-0.325, 0] }, incoming: { y: 88, height: 36 },
    });
    expect(b.findings).toContainEqual(expect.objectContaining({ code: 'CROP', shot: 'detail' }));
    fs.writeFileSync(path.join(project, 'small.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    const c = run(input, 'truncated');
    expect(c).toMatchObject({ ok: true, next: 'review' });
    expect(JSON.parse(read(c, 'briefs.json')).shots[1].join.match.status).toBe('unmeasured');
  });

  it('uses scoped first and last frame assets without embedding them and invalidates a changed source', async () => {
    const input = brief();
    const ids = [await sign('exit', 80, 40, 90), await sign('entry', 70, 60, 190)];
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets: ids }));
    const a = run({ ...input, aspect: '1:1', shots: [
      { ...input.shots[0], end_anchor: { asset: 'exit', box: [0.25, 0.1, 0.5, 0.8] } },
      { ...input.shots[1], anchor: { asset: 'entry' }, transition_frames: 0 },
    ] });
    expect(a).toMatchObject({ ok: true, frames: 120 });
    const plan = JSON.parse(read(a, 'briefs.json'));
    expect(plan.shots[0].zoom).toEqual([1, 1.5]);
    expect(plan.shots[1].join).toMatchObject({ window: [48, 48], match: { status: 'measured' } });
    expect(read(a, 'storyboard.html')).not.toContain('base64,');
    fs.appendFileSync(path.join(project, 'exit.png'), 'changed');
    expect(run({ op: 'approve', base: a.revision })).toMatchObject({ ok: false, errorCode: 'STALE' });
    expect(run({ op: 'route', scope: 'sequence', output: 'video' })).toMatchObject({ errorCode: 'STALE' });
  });

  it('bounds blends inside very short shots and leaves unmeasurable joins for review', async () => {
    const input = shotList([await sign('small', 80, 40, 16), await sign('large', 80, 40, 190),
      await sign('final', 80, 40, 190)]);
    const a = run({ ...input, language: 'zh-CN', shots: input.shots.map(s => ({ ...s, frames: 3 })) });
    expect(a).toMatchObject({ ok: true, frames: 9 });
    const r = JSON.parse(read(a, 'briefs.json'));
    expect(r.shots[1].join.window).toEqual([2, 5]);
    expect(r.shots[2].join.window).toEqual([5, 8]);
    expect(r.shots[1].join.match).toEqual({ status: 'unmeasured' });
    expect(r.shots[0].zoom).toEqual([1, 1]);
    expect(read(a, 'storyboard.html')).toContain('未测得');
    for (const bad of [{ transition_frames: 4 }, { transition_frames: -1 }, { transition_frames: 1.5 },
      { anchor: { box: [0.8, 0, 0.5, 1] } }, { anchor: { asset: '../outside' } }, { align: 'unknown' }]) {
      expect(run({ op: 'revise', base: a.revision, changes: [{ id: 'detail', ...bad }] })).toMatchObject({ ok: false });
    }
    expect(run({ op: 'status' }).revision).toBe(a.revision);
    const doc = run({ ...brief(), output: 'storyboard' }, 'document');
    const offline = JSON.parse(read(doc, 'briefs.json')).shots;
    expect(offline[1].join.match.status).toBe('unmeasured');
    expect(offline[2]).toMatchObject({ transition_frames: 0, zoom: [1, 1] });
  });

  it('keeps ordinary work file-free, honours explicit choices and never turns a document into a film', () => {
    for (const [scope, mode, chosen, next] of [
      ['single', 'auto', 'quick', 'board'], ['sequence', 'auto', 'smart', 'board'],
      ['shot-control', 'auto', 'director', 'board'], ['continuity', 'smart', 'smart', 'board'],
      ['single', 'director', 'director', 'board'],
    ]) {
      expect(run({ op: 'route', output: 'video', scope, mode })).toMatchObject({ ok: true, mode: chosen, next });
    }
    expect(run({ op: 'route', output: 'script', scope: 'continuity' })).toMatchObject({ next: 'document' });
    expect(run({ op: 'route', output: 'video', scope: 'single', mode: 'typo' })).toMatchObject({ ok: false });
    expect(fs.readdirSync(project)).toEqual(['request.json']);
    const doc = run({ ...brief(), output: 'storyboard' });
    expect(doc).toMatchObject({ ok: true, next: 'document' });
    expect(read(doc, 'script.md')).toContain('Last light.');
    expect(run({ op: 'approve', base: doc.revision })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(project, 'assets.json'))).toBe(false);
  });

  it('waits for the shown revision, preserves the old edit and requires review again for creative changes', () => {
    const old = path.join(project, 'videos/main');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'manifest.json'), '{"id":"main"}');
    const a = run(brief());
    expect(a).toMatchObject({ ok: true, next: 'review', mode: 'director', frames: 144 });
    expect(read(a, 'script.md')).toContain('00:00:02:00');
    expect(read(a, 'shots.csv')).toContain('00:00:05:00');
    expect(read(a, 'storyboard.html')).toContain('reflection tracks rim');
    const b = run({ op: 'revise', base: a.revision, changes: [{ id: 'detail', action: 'Light takes the rim', redo: true }] });
    expect(b).toMatchObject({ ok: true, next: 'review', redo: ['detail'] });
    expect(state(b).shots[0]).toEqual(state(a).shots[0]);
    expect(state(b).shots[2]).toEqual(state(a).shots[2]);
    expect(read(a, 'script.md')).toContain('Light pools');
    expect(run({ op: 'approve', base: a.revision })).toMatchObject({ ok: false, errorCode: 'STALE' });
    expect(run({ op: 'status' })).toMatchObject({ revision: b.revision, next: 'review' });
    const approved = run({ op: 'approve', base: b.revision });
    expect(approved).toMatchObject({ ok: true, next: 'produce', redo: ['detail'] });
    expect(run({ op: 'approve', base: b.revision })).toMatchObject({ ok: false });
    const done = run({ op: 'complete', base: approved.revision, ids: ['detail'] });
    expect(done).toMatchObject({ ok: true, redo: [], next: 'produce' });
    expect(run({ op: 'revise', base: done.revision, look: 'dawn' })).toMatchObject({ ok: true, next: 'review' });
    expect(fs.readFileSync(path.join(old, 'manifest.json'), 'utf8')).toBe('{"id":"main"}');
    expect(fs.readdirSync(old).sort()).toEqual(['direction', 'manifest.json']);
    expect(fs.readdirSync(project).sort()).toEqual(['request.json', 'videos']);
  });

  it('keeps a legacy board free of new blends when unlocking or confirming it', () => {
    const a = run(brief());
    const old = state(a);
    delete old.revision;
    delete old.samples;
    old.shots[0].locked = true;
    const revision = createHash('sha256').update(JSON.stringify(old)).digest('hex');
    fs.writeFileSync(path.join(project, a.directory, 'board.json'), JSON.stringify({ ...old, revision }));
    expect(run({ op: 'status' })).toMatchObject({ next: 'review', revision, locked: ['wide'] });
    const unlocked = run({ op: 'revise', base: revision, changes: [{ id: 'wide', locked: false }] });
    expect(unlocked).toMatchObject({ ok: true, next: 'review', locked: [] });
    const approved = run({ op: 'approve', base: unlocked.revision });
    expect(approved.next).toBe('produce');
    for (const r of [unlocked, approved]) {
      expect(JSON.parse(read(r, 'briefs.json')).shots.map((s: any) => s.transition_frames)).toEqual([0, 0, 0]);
    }
  });

  it('rejects a whole stale or locked change, including indirect timing and look changes, then allows deliberate unlock', () => {
    const a = run(brief());
    const b = run({ op: 'revise', base: a.revision, changes: [{ id: 'detail', locked: true }] });
    expect(b).toMatchObject({ ok: true, next: 'review' });
    for (const patch of [
      { changes: [{ id: 'wide', action: 'Changed' }, { id: 'detail', redo: true }] },
      { changes: [{ id: 'detail', locked: false, camera: 'Handheld' }] },
      { changes: [{ id: 'wide', frames: 49 }] }, { look: 'dawn' },
    ]) {
      expect(run({ op: 'revise', base: b.revision, ...patch })).toMatchObject({ ok: false, errorCode: 'LOCKED' });
    }
    expect(run({ op: 'status' })).toMatchObject({ revision: b.revision });
    const c = run({ op: 'revise', base: b.revision, changes: [{ id: 'detail', locked: false }] });
    const d = run({ op: 'revise', base: c.revision, changes: [{ id: 'detail', camera: 'Track slowly' }] });
    expect(state(d).shots[1].camera).toBe('Track slowly');
    expect(state(d).shots[0].action).toBe('Sun sinks');
  });

  it('locates continuity, sound, art and camera risks and adapts real shot prompts without requesting a service', () => {
    const input = brief();
    const detail = { ...input.shots[1], motion: 'left', camera: '', sound: '', line: 'One two three four five six seven eight nine ten eleven twelve.' };
    const a = run({ ...input, model: 'seedance', shots: [input.shots[0], detail, input.shots[2]] });
    const notes = JSON.parse(read(a, 'briefs.json'));
    expect(notes.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'edit', pair: ['wide', 'detail'], code: 'AXIS' }),
      expect.objectContaining({ role: 'sound', shot: 'detail', code: 'CROWDED' }),
      expect.objectContaining({ role: 'camera', shot: 'detail' }),
      expect.objectContaining({ role: 'art', shot: 'wide' }),
    ]));
    const p = notes.shots[1].prompt;
    expect(p).toContain('clear square amber bottle');
    expect(p).toContain('wet black sand');
    expect(p).toContain('gold edge light');
    expect(p).toContain('Light pools');
    expect(p).not.toContain('One two');
    const b = run({ ...input, model: 'runway', shots: [input.shots[0], detail, input.shots[2]] }, 'vertical');
    const alt = JSON.parse(read(b, 'briefs.json')).shots[1].prompt;
    expect(alt).not.toBe(p);
    expect(alt).toContain('Light pools');
    expect(alt).toContain('clear square amber bottle');
    expect(fs.existsSync(path.join(project, 'assets.json'))).toBe(false);
  });

  it('accepts only the exported editing vocabulary from a returned file, never approval, sources or completion', () => {
    const a = run(brief());
    const imported = (patch: object) => run({ base: a.revision, ...patch }, 'main', '--changes');
    for (const patch of [
      { op: 'approve' }, { op: 'complete', ids: ['wide'] },
      { op: 'revise', changes: [{ id: 'wide', still: 'private' }] },
      { op: 'revise', subjects: [] }, { op: 'revise', changes: [{ id: 'wide', frames: 14 }] },
    ]) expect(imported(patch)).toMatchObject({ ok: false, errorCode: 'IMPORT' });
    const result = imported({ op: 'revise', changes: [{ id: 'wide', line: 'Late light' }, { id: 'detail', redo: true }] });
    expect(result).toMatchObject({ ok: true, next: 'review', redo: ['detail'] });
    expect(read(result, 'script.md')).toContain('Late light');
    expect(imported({ op: 'revise', changes: [{ id: 'end', locked: true }] })).toMatchObject({ errorCode: 'STALE' });
  });

  it('reuses a source image once per document and refuses to act on a changed reference or a tampered board', () => {
    const image = path.join(project, 'key.png');
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    fs.writeFileSync(image, bytes);
    const ledger = JSON.stringify({ assets: [{ id: 'amber', path: 'key.png', kind: 'image' }] });
    fs.writeFileSync(path.join(project, 'assets.json'), ledger);
    const input = brief();
    const a = run({ ...input, model: 'seedance', subjects: [{ ...input.subjects[0], asset: 'amber' }, input.subjects[1]],
      shots: input.shots.map(s => ({ ...s, still: 'amber' })) });
    expect(read(a, 'storyboard.html').split(bytes.toString('base64'))).toHaveLength(2);
    expect(JSON.parse(read(a, 'briefs.json')).shots[0]).toMatchObject({
      prompt: expect.stringContaining('Image 1'), references: [{ id: 'flask', asset: 'amber' }],
    });
    fs.appendFileSync(image, 'changed');
    expect(run({ op: 'approve', base: a.revision })).toMatchObject({ errorCode: 'STALE' });
    expect(run({ op: 'status' })).toMatchObject({ errorCode: 'STALE' });
    fs.writeFileSync(image, bytes);
    const approved = run({ op: 'approve', base: a.revision });
    expect(approved.next).toBe('produce');
    fs.writeFileSync(path.join(project, approved.directory, 'board.json'), JSON.stringify({ ...state(approved), title: 'edited' }));
    expect(run({ op: 'status' })).toMatchObject({ errorCode: 'STALE' });
    expect(fs.readFileSync(path.join(project, 'assets.json'), 'utf8')).toBe(ledger);
  });

  it('runs the documented handoff through the installed package with exact boundary frames and no media call', () => {
    const doc = fs.readFileSync(path.join(work, 'installed/references/direction.md'), 'utf8');
    const inputs = [...doc.matchAll(/`{3}json\n([\s\S]*?)\n`{3}/g)].map(m => JSON.parse(m[1]));
    const a = run(inputs[0]);
    expect(a).toMatchObject({ ok: true, mode: 'director', next: 'review', frames: 168 });
    expect(inputs[0].creative).toMatchObject({ concept: expect.any(String), audience: expect.any(String) });
    expect(archive(a).readAsText('brief.md')).toContain(inputs[0].creative.concept);
    expect(archive(a).readAsText('screenplay.md')).toContain(inputs[0].shots[0].scene);
    // A review confined to notes would leave the original light and cue timing in use.
    const notes = state(a).creative.notes;
    expect(notes).toEqual(inputs[0].creative.notes);
    const checks = archive(a).readAsText('checks.md');
    expect(checks).toEqual(read(a, 'checks.md'));
    for (const axis of ['Concept', 'Story', 'Depth', 'Material', 'Camera', 'Motion', 'Light', 'Effects',
      'Continuity', 'Sound', 'Feasibility', 'Cinema']) {
      const row = new RegExp(`^${axis} (?:(?:10|[0-9])/10|N/A) .+`, 'm');
      expect(notes).toMatch(row);
      expect(checks).toMatch(row);
    }
    expect(read(a, 'storyboard.html')).toContain('Plan review');
    expect(checks).toContain('Pending preview');
    const glass = JSON.parse(read(a, 'briefs.json')).shots[1];
    expect(glass.join).toMatchObject({
      from: 'sea', via: 'match', inspect_frames: [71, 72],
    });
    expect(glass.prompt).toMatch(/rim.*down the edge/i);
    expect(glass.prompt).not.toContain('Plan review');
    expect(JSON.parse(read(a, 'execution.json')).shots[1]).toMatchObject({
      id: 'glass', start: 72, end: 168, acceptance: expect.stringMatching(/disc.*rim/i),
      audio: { sound: expect.stringMatching(/surf.*glass note/i), in: 96, out: 156 },
    });
    const b = run({ ...inputs.find(input => input.op === 'revise'), base: a.revision });
    expect(b).toMatchObject({ ok: true, locked: ['sea'], redo: ['glass'], next: 'review' });
    expect(state(b).creative.notes).toBe(notes);
    expect(JSON.parse(read(b, 'briefs.json')).shots[0]).toEqual(JSON.parse(read(a, 'briefs.json')).shots[0]);
  });

  it('keeps spreadsheet cells inert and rejects unknown subjects, unsafe project paths and untrusted image sources', () => {
    const input = brief();
    const hostile = { ...input.shots[0], line: '=1+2', action: '</textarea><script>alert(42)</script>' };
    const doc = run({ ...input, shots: [hostile] });
    expect(read(doc, 'storyboard.html')).not.toContain('<script>alert(42)');
    expect(read(doc, 'shots.csv')).toContain("'=1+2");
    expect(run(input, '../other')).toMatchObject({ ok: false });
    for (const shots of [[{ ...hostile, subjects: ['missing'] }], [hostile, hostile], [{ ...hostile, frames: -1 }]]) {
      expect(run({ ...input, shots }, 'rejected')).toMatchObject({ ok: false });
    }
    fs.writeFileSync(path.join(project, 'assets.json'), JSON.stringify({ assets: [{ id: 'outside', kind: 'image', path: '../secret.png' }] }));
    expect(run({ ...input, shots: [{ ...hostile, still: 'outside' }] }, 'rejected')).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(project, 'videos/rejected/direction'))).toBe(false);
    expect(run({ op: 'status' })).toMatchObject({ revision: doc.revision });
  });
});
