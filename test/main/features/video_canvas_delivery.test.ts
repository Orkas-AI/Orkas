import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { createPackageFromStreams } from '@electron/asar';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../src/main/paths', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/main/paths')>(), packagedBuiltinDir: () => file('builtin'),
}));
vi.mock('electron', () => ({}));
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof fsp>() }));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
import { snapshotTimelineForDelivery } from '../../../src/main/features/video_timeline_render';
import * as locks from '../../../src/main/util/locks';
import { canvasDeliveryWorkerPath, publishCanvasDelivery } from '../../../src/main/features/video_canvas_delivery';
import { BUNDLED_VIDEO_SKILL } from '../../../src/main/features/video_studio';
import { archivedCanvasCut, boardDetails, canvasBoard } from '../../../src/main/features/video_canvas_board';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const media = Buffer.from('000000146674797069736f6d0000000069736f6d', 'hex');
const cut = (id: string, bytes: Buffer) => ({ id, video_id: 'main', sha256: sha(bytes), path: 'versions/' + id + '.mp4',
  duration_sec: 3, canvas: '1280x720', fps: 24, integrated_lufs: null, warnings: [], shipped_at: '2026-01-01T00:00:00Z' });
const old = cut('v1', media);
const movie = Buffer.concat([media, Buffer.from('second cut')]);
const latest = cut('v2', movie);
const saved = { title: 'Launch', mode: 'director', output: 'video', next: 'produce', fps: 24, aspect: '16:9',
  language: 'en', model: 'generic', handoff: true, approvedAt: '2025-12-01T00:00:00Z',
  number: 3, project: 'spot', production: { video: 'off' }, subjects: [],
  looks: [{ id: 'dawn', palette: ['#ffddee','#885522'], light: 'Gold' }], look: 'dawn',
  shots: [{ id: 'wide', subjects: [], action: 'Open', frames: 24, locked: true },
    { id: 'end', subjects: [], action: 'Close', frames: 48, join: 'cut', camera: 'Push in' }],
  delivery: { id: old.id, sha256: old.sha256, duration: 3 },
  history: [{ id: old.id, video: 'main', sha256: old.sha256, number: 3 }] };
const manifest = { schema_version: 3, id: 'main', label: 'Spot', canvas: { fps: 24, width: 1280, height: 720 },
  scenes: [{ id: 'wide', duration: 1 }, { id: 'end', duration: 2, text: { headline: { value: 'New graphic' } } }] };
let root: string;
let base: string;
const video = 'videos/main/';
const dir = video + 'direction/';
const file = (f: string) => path.join(root, f);
const write = (f: string, obj: unknown) => fs.writeFileSync(file(f), Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
const read = (f: string) => fs.readFileSync(file(f));
const drafts = () => fs.readdirSync(file(dir)).sort();
function board(extra = {}) {
  const data = { ...saved, ...extra };
  base = sha(JSON.stringify(data));
  write(dir + '000003/board.json', { ...data, revision: base });
}
async function delivered(timeline: object = manifest, extra = {}) {
  write(video + 'manifest.json', timeline);
  const snapshot = await snapshotTimelineForDelivery({ productionDirAbs: root, videoDirAbs: file(video) });
  write(video + '.last-render.json', { ...snapshot, output: 'render/main.mp4', delivered_version_id: 'v2',
    visual_render: { output_sha256: latest.sha256 }, delivered_audio_sources_sha256: sha('[]'), ...extra });
}
const desktopScripts = path.resolve('resources/builtin', BUNDLED_VIDEO_SKILL, 'scripts');
const publish = (extra = {}) => publishCanvasDelivery({ root, video: 'main', base, version: 'v2', allowedRoots: [root],
  signal: new AbortController().signal, isCurrent: async () => true, ...extra });

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-package-'));
  fs.cpSync(desktopScripts, file('builtin/' + BUNDLED_VIDEO_SKILL + '/scripts'), { recursive: true });
  fs.mkdirSync(file(dir + '000003'), { recursive: true });
  fs.mkdirSync(file('versions'));
  board();
  write(old.path, media);
  write(latest.path, movie);
  write('versions.json', { versions: [old, latest] });
  await delivered();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('runs the unpacked desktop worker with the bundled writer outside the source checkout', async () => {
  const pkg = JSON.parse(fs.readFileSync('package.json','utf8'));
  const relative = 'src/main/features/video-canvas-delivery-worker.js';
  expect(pkg.build.asarUnpack).toContain(relative);
  const archive = file('app.asar');
  await finished(await createPackageFromStreams(archive, [
    ...['src','src/main','src/main/features'].map(path => ({ type: 'directory' as const, path, unpacked: false })),
    { type: 'file', path: relative, unpacked: true, stat: fs.statSync(relative), streamGenerator: () => fs.createReadStream(relative) },
  ]));
  const workerPath = canvasDeliveryWorkerPath(path.join(archive,'src/main/features'));
  expect(workerPath).toBe(path.join(archive+'.unpacked',relative));
  const scripts = file('builtin/' + BUNDLED_VIDEO_SKILL + '/scripts');
  fs.cpSync(desktopScripts, scripts, { recursive: true });
  const stage = fs.mkdtempSync(file(dir + '.draft-'));
  const input = { root, video: 'main', base, version: 'v2', sha256: latest.sha256, stage: path.basename(stage) };
  const worker = new Worker(workerPath, { execArgv: [], workerData: { input, script: path.join(scripts,'direction.js') } });
  const result = await new Promise((resolve,reject) => {
    let message: unknown;
    worker.once('message', value => { message = value; });
    worker.once('error', reject);
    worker.once('exit', code => resolve({ code, message }));
  });
  expect(result).toMatchObject({ code: 0, message: { ok: true } });
  expect(new AdmZip(path.join(stage,'delivery.zip')).readFile('final.mp4')).toEqual(movie);
  expect(fs.existsSync(file(dir+'000004'))).toBe(false);
}, 20000);

it('packages the verified movie and all editable documents once, leaving history, locks and the timeline intact', async () => {
  const originals = [dir + '000003/board.json', 'versions.json', old.path, latest.path, video + 'manifest.json', video + '.last-render.json'];
  const before = originals.map(read);
  const result = await publish();
  expect(result).toMatchObject({ ok: true });
  const next = JSON.parse(read(dir + '000004/board.json').toString());
  expect(next).toMatchObject({ project: saved.project, shots: saved.shots, delivery: { id: 'v2', sha256: latest.sha256 },
    history: [saved.history[0], { id: 'v2', video: 'main', number: 4, sha256: latest.sha256 }] });
  expect(next.revision).not.toBe(base);
  const info = await boardDetails(root, 'main', next.revision);
  const zip = new AdmZip(info!.documents['delivery.zip']);
  expect(zip.readFile('final.mp4')).toEqual(movie);
  expect(zip.readAsText('storyboard.html')).toContain(next.revision);
  expect(read(dir + '000004/storyboard.html').toString()).toContain('v2.mp4');
  expect(zip.getEntry('shots.xlsx')).not.toBeNull();
  expect(await archivedCanvasCut(root, 'main', next.revision, 'v1')).toMatchObject({
    fps: 24, shots: [{ id: 'wide', frames: 24, locked: true }, { id: 'end', frames: 48 }],
  });
  expect(await publish()).toMatchObject({ ok: false });
  expect(drafts()).toEqual(['000003', '000004']);
  expect(originals.map(read)).toEqual(before);
});

it.each([
  ['order', { scenes: [...manifest.scenes].reverse() }],
  ['single frame', { scenes: [{ id: 'wide', duration: 25 / 24 }, { id: 'end', duration: 47 / 24 }] }],
  ['missing scene', { scenes: [{ id: 'wide', duration: 3 }] }],
  ['narration', { scenes: [manifest.scenes[0], { ...manifest.scenes[1], narration: { text: 'New words' } }] }],
  ['screen title', { scenes: [manifest.scenes[0], { ...manifest.scenes[1], text: { title: { value: 'New title' } } }] }],
  ['fps', { canvas: { ...manifest.canvas, fps: 25 } }],
  ['aspect', { canvas: { ...manifest.canvas, width: 720, height: 1280 } }],
] as const)('refuses a new cut with mismatched %s even at the same total duration', async (_, change) => {
  await delivered({ ...manifest, ...change });
  expect(await publish()).toMatchObject({ ok: false, code: 'mismatch' });
  expect(drafts()).toEqual(['000003']);
  expect(read(latest.path)).toEqual(movie);
});

it('compares the cumulative frame boundaries of fractional durations, preserving visual-only edits', async () => {
  await delivered({ ...manifest, scenes: [{ id: 'wide', duration: 24.4 / 24 }, { id: 'end', duration: 47.4 / 24 }] });
  expect(await publish()).toMatchObject({ ok: true });
});

it('accepts a finalized movie with a distinct, verified source digest', async () => {
  write('versions.json', { versions: [old, { ...latest, source_sha256: 'c'.repeat(64) }] });
  await delivered(manifest, { visual_render: { output_sha256: 'c'.repeat(64) } });
  expect(await publish()).toMatchObject({ ok: true });
  expect(new AdmZip(file(dir + '000004/delivery.zip')).readFile('final.mp4')).toEqual(movie);
});

it('links the first shipment of an approved production only when its own receipt is present', async () => {
  board({ history: undefined, delivery: undefined });
  write('versions.json', { versions: [latest] });
  const scenes = manifest.scenes.map(s => ({ id: s.id, duration_sec: s.duration, texts: [], redoable: false,
    narration_editable: false, start_sec: s.id === 'wide' ? 0 : 1, on_page_timeline: false }));
  const preview = () => canvasBoard(root, 'main', scenes, [latest], manifest);
  fs.unlinkSync(file(video + '.last-render.json'));
  expect((await preview())?.board).toMatchObject({ outdated: false });
  expect((await preview())?.board.packageVersion).toBeUndefined();
  await delivered();
  expect((await preview())?.board).toMatchObject({ outdated: true, packageVersion: 'v2' });
  expect(await publish()).toMatchObject({ ok: true });
  const linked = (await preview())!.board;
  expect(linked.outdated).toBe(false);
  expect(linked.delivery?.id).toBe('v2');
  expect(linked.packageVersion).toBeUndefined();
  expect(linked.history).toHaveLength(1);
});

it('needs an approved plan for this exact timeline, with consistent history and no pending redo', async () => {
  for (const row of [{ next: 'review' }, { output: 'script' }, { handoff: false }, { approvedAt: undefined },
    { delivery: undefined }, { production: undefined }, { history: [{ ...saved.history[0], video: null }] },
    { shots: [{ ...saved.shots[0], redo: true }, saved.shots[1]] }]) {
    board(row);
    expect(await publish()).toMatchObject({ ok: false });
  }
  expect(drafts()).toEqual(['000003']);
});

it('checks on-screen product facts against the approved words before packaging', async () => {
  board({ shots: [saved.shots[0], { ...saved.shots[1], screen: '10' }] });
  write('product.json', { name: 'Can', facts: [{ id: 'price', text: '20', source: 'user' }] });
  const timeline = { ...manifest, scenes: [manifest.scenes[0], { ...manifest.scenes[1], text: { title: { fact_id: 'price' } } }] };
  await delivered(timeline);
  expect(await publish()).toMatchObject({ ok: false, code: 'mismatch' });
  expect(drafts()).toEqual(['000003']);
  write('product.json', { name: 'Can', facts: [{ id: 'price', text: '10', source: 'user' }] });
  await delivered(timeline);
  expect(await publish()).toMatchObject({ ok: true });
});

it('does not bind a stale receipt, changed timeline, replaced movie or a superseded delivery', async () => {
  expect(await publish({ base: 'a'.repeat(64) })).toMatchObject({ ok: false });
  expect(await publish({ version: 'v1' })).toMatchObject({ ok: false });
  fs.unlinkSync(file(video + '.last-render.json'));
  expect(await publish()).toMatchObject({ ok: false });
  await delivered(manifest, { delivered_version_id: 'v1' });
  expect(await publish()).toMatchObject({ ok: false });
  await delivered(manifest, { visual_render: { output_sha256: old.sha256 } });
  expect(await publish()).toMatchObject({ ok: false });
  await delivered();
  fs.writeFileSync(file(video + 'index.html'), 'changed');
  expect(await publish()).toMatchObject({ ok: false });
  fs.unlinkSync(file(video + 'index.html'));
  write(latest.path, media);
  expect(await publish()).toMatchObject({ ok: false });
  write(latest.path, movie);
  write('versions.json', { versions: [old, latest, { ...latest, id: 'v3' }] });
  expect(await publish()).toMatchObject({ ok: false });
  expect(drafts()).toEqual(['000003']);
});

it.each(['timeline', 'ledger', 'receipt', 'movie'] as const)('refuses a %s change during the final workspace check', async what => {
  let changed = false;
  const isCurrent = async () => {
    const draft = drafts().find(n => n.startsWith('.draft-'));
    if (draft && fs.existsSync(file(dir + draft + '/delivery.zip'))) {
      changed = true;
      if (what === 'timeline') write(video + 'manifest.json', { ...manifest, scenes: [...manifest.scenes].reverse() });
      if (what === 'ledger') write('versions.json', { versions: [old, latest, { ...latest, id: 'v3' }] });
      if (what === 'receipt') write(video + '.last-render.json', { delivered_version_id: 'v3' });
      if (what === 'movie') write(latest.path, media);
    }
    return true;
  };
  const result = await publish({ isCurrent });
  expect(changed).toBe(true);
  expect(result).toMatchObject({ ok: false, code: 'changed' });
  expect(drafts()).toEqual(['000003']);
});

it.each(['timeline','same-stamp timeline','page','conversation'])('detects a %s change while waiting for the ledger writer', async what => {
  if (what === 'same-stamp timeline') {
    // Simulate a volume that cannot distinguish two writes in the same second.
    const lstat = fs.promises.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (name, options) => {
      const info = await lstat(name, options);
      if (name === file(video + 'manifest.json') && options?.bigint) {
        Object.assign(info, { ctimeNs: 1_000_000_000n, mtimeNs: 1_000_000_000n });
      }
      return info;
    });
  }
  const guard = locks.fileEditLock(file('versions.json'));
  const acquire = guard.acquire.bind(guard);
  const lookup = vi.spyOn(locks, 'fileEditLock').mockReturnValue(guard);
  let current = true;
  vi.spyOn(guard, 'acquire').mockImplementation(async () => {
    const release = await acquire();
    if (what === 'timeline' || what === 'same-stamp timeline') write(video + 'manifest.json', { ...manifest, scenes: [...manifest.scenes].reverse() });
    if (what === 'page') write(video + 'index.html', 'edited');
    if (what === 'conversation') current = false;
    return release;
  });
  try {
    expect(await publish({ isCurrent: async () => current })).toMatchObject({ ok: false, code: 'changed' });
    expect(lookup).toHaveBeenCalledWith(file('versions.json'));
    expect(drafts()).toEqual(['000003']);
  } finally { vi.restoreAllMocks(); }
});

it('leaves a newer writer alone and removes an interrupted archive', async () => {
  const controller = new AbortController();
  const isCurrent = async () => {
    const draft = drafts().find(n => n.startsWith('.draft-'));
    if (draft && fs.existsSync(file(dir + draft + '/delivery.zip'))) controller.abort();
    return true;
  };
  expect(await publish({ signal: controller.signal, isCurrent })).toMatchObject({ ok: false });
  expect(drafts()).toEqual(['000003']);
  const [a, b] = await Promise.all([publish(), publish()]);
  expect([a, b].filter(result => result.ok)).toHaveLength(1);
  expect(drafts()).toEqual(['000003', '000004']);
  expect(new AdmZip(file(dir + '000004/delivery.zip')).readFile('final.mp4')).toEqual(movie);
});

it('drops the private draft if the conversation changes during packaging and can retry without rendering', async () => {
  const isCurrent = async () => !drafts().some(n => n.startsWith('.draft-') && fs.existsSync(file(dir + n + '/delivery.zip')));
  expect(await publish({ isCurrent })).toMatchObject({ ok: false });
  expect(drafts()).toEqual(['000003']);
  expect(await publish()).toMatchObject({ ok: true });
  expect(drafts()).toEqual(['000003', '000004']);
});
