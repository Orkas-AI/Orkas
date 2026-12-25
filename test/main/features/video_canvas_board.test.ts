import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const workspace = vi.hoisted(() => vi.fn());
const upload = vi.hoisted(() => vi.fn());
vi.mock('../../../src/main/features/group_chat/conv_workspace', () => ({
  getConversationWorkspacePath: workspace, readConversationAuthoringDir: workspace,
}));
vi.mock('../../../src/main/features/chat_attachments', () => ({
  uploadAttachment: upload, resolveLocalMediaPath: (absPath: string) => ({ ok: true, absPath }),
}));
import { readVideoCanvasProductions } from '../../../src/main/features/video_canvas';
import * as revisions from '../../../src/main/features/video_revision';

let root: string;
const write = (name: string, item: unknown) => {
  const file = path.join(root, 'ad', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(item));
  return file;
};
function plan(video: string, number = 1, extra = {}) {
  const board = { number, next: 'review', output: 'video', mode: 'director', title: 'Sunrise', fps: 24,
    aspect: '16:9', language: 'en', production: { video: 'off' }, handoff: true,
    subjects: [{ id: 'tin', look: 'silver', kind: 'product', asset: 'can' }],
    look: 'warm', looks: [{ id: 'warm', light: 'Gold', palette: ['#000000', '#ffddaa'] }],
    shots: [{ id: 'start', subjects: ['tin'], action: 'Open', camera: 'Wide', frames: 36, still: 'closeup' },
      { id: 'stop', subjects: ['tin'], action: 'Hold', camera: 'Pan', frames: 24, locked: true }],
    ...extra };
  const revision = createHash('sha256').update(JSON.stringify(board)).digest('hex');
  const folder = 'videos/' + video + '/direction/' + String(number).padStart(6, '0');
  const page = write(folder + '/storyboard.html', 'page');
  const file = write(folder + '/board.json', { ...board, revision });
  return { revision, file, page };
}
const read = async () => await readVideoCanvasProductions('alice', 'job') as any[];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-board-')));
  workspace.mockReset().mockResolvedValue(root);
  upload.mockReset().mockResolvedValue({ ok: true, info: { name: 'changes-1-2.json', bytes: 20, kind: 'file' } });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('allows previews of a matching first cut after approval but never of the pre-edit film', async () => {
  const file = 'versions/main-v2.mp4';
  write(file, 'cut');
  write('versions.json', { versions: [{ id: 'v2', video_id: 'main', path: file, sha256: 'a'.repeat(64),
    shipped_at: '2026-12-18T12:00:00Z', duration_sec: 2.5 }] });
  write('videos/main/manifest.json', { schema_version: 3, id: 'main', label: 'Current', canvas: { width: 1280, height: 720, fps: 24 },
    scenes: [{ id: 'start', duration: 1.5 }, { id: 'stop', duration: 1 }] });
  const current = async () => (await read())[0].videos[0].board;
  plan('main', 2, { next: 'produce', approvedAt: '2026-12-18T11:00:00Z' });
  expect(await current()).toMatchObject({ previewVersion: 'v2', outdated: false });
  expect(await current()).not.toHaveProperty('delivery');
  plan('main', 3, { next: 'produce', approvedAt: '2026-12-18T13:00:00Z' });
  expect(await current()).not.toHaveProperty('previewVersion');
  plan('main', 4);
  expect(await current()).not.toHaveProperty('previewVersion');
});

// Standalone tests use the shipped cut and board metadata. An explicit
// catalog root exercises the same assertions against the full productions.
const templateRoot = process.env.ORKAS_VIDEO_TEMPLATES_DIR || path.resolve(__dirname, '../../fixtures/video-templates');

it.each(['citrus-pour', 'pancake-flip', 'courtyard-angles', 'tatami-tour', 'two-coats'])(
  'opens %s with the shipped cut and a matching editable storyboard', async dir => {
    const source = path.join(templateRoot, dir, 'production');
    fs.cpSync(source, path.join(root, dir), { recursive: true });
    const [production] = await read();
    const card = production.videos.find((row: any) => row.id === 'main');
    expect(card.board).toMatchObject({ next: 'produce', output: 'video', drift: false, outdated: false,
      previewVersion: 'v1' });
    expect(card.board.shots.map((shot: any) => shot.id)).toEqual(card.scenes.map((scene: any) => scene.id));
  },
);

it('discovers a storyboard before footage, timeline or delivery without creating production files', async () => {
  const { revision, file } = plan('primary');
  const bytes = fs.readFileSync(file);
  const [ad] = await read();
  expect(ad?.videos).toMatchObject([{ id: 'primary', label: 'Sunrise', duration_sec: 2.5, versions: [], scenes: [],
    board: { revision, next: 'review', shots: [{ id: 'start', frames: 36 }, { id: 'stop', locked: true }] } }]);
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.readdirSync(path.join(root, 'ad/videos/primary'))).toEqual(['direction']);
});

it('binds thumbnails by ledger ID and preserves the real timeline and unrelated or manually placed media', async () => {
  plan('main');
  write('videos/main/manifest.json', { schema_version: 3, id: 'main', label: 'Current', canvas: { width: 1280, height: 720, fps: 24 },
    scenes: [{ id: 'stop', duration: 1 }, { id: 'start', duration: 1.5 }] });
  write('assets.json', { assets: ['closeup', 'can', 'other'].map(id => ({ id, path: 'media/' + id + '.png', label: id, origin: 'upload', kind: 'image' })) });
  for (const id of ['closeup', 'can', 'other']) write('media/' + id + '.png', id);
  const [ad] = await read();
  expect(ad.videos.map((v: any) => v.id)).toEqual(['main']);
  const movie = ad.videos[0];
  expect(movie.scenes.map((s: any) => s.id)).toEqual(['stop', 'start']);
  expect(movie.board?.shots[0]).toMatchObject({ id: 'start', still: 'closeup', subjects: ['tin'] });
  expect(ad.assets.map((a: any) => a.id)).toEqual(['closeup', 'can', 'other']);
  expect(movie.board?.drift).toBe(true);
  expect(movie.board?.differences).toEqual([
    { at: 0, field: 'id', plan: 'start', timeline: 'stop' },
    { at: 1, field: 'id', plan: 'stop', timeline: 'start' },
  ]);
});

it('shows only the mismatched fields and counts actual clip in-points without counting overlays', async () => {
  plan('main', 1, { shots: [
    { id: 'start', frames: 36, action: 'Intro', subjects: [], source: 'can', trim: 12 },
    { id: 'stop', frames: 24, action: 'End', subjects: [], screen: 'Before', line: 'Stay' },
  ] });
  const timeline = { schema_version: 3, id: 'main', label: 'Cut', canvas: { width: 1280, height: 720, fps: 24 },
    scenes: [{ id: 'start', clips: [{ id: 'a', asset: 'can', in: .5, dur: 1.5 }, { id: 'b', asset: 'logo', in: 0, dur: .5, at: 0 }] },
      { id: 'stop', duration: 1, text: { screen: { value: 'After' } }, narration: { text: 'Stay' } }] };
  write('videos/main/manifest.json', timeline);
  const changes = async () => (await read())[0].videos[0].board.differences;
  expect(await changes()).toEqual([{ at: 1, field: 'screen', plan: 'Before', timeline: 'After' }]);
  timeline.scenes[0].clips![0].in = .75;
  write('videos/main/manifest.json', timeline);
  expect(await changes()).toContainEqual({ at: 0, field: 'source', plan: 'can @ 0.5s', timeline: 'can @ 0.75s' });
});

it('does not revive a stale board, expose scene files, or promote quick or document-only work to production', async () => {
  plan('draft');
  const corrupt = plan('draft', 2);
  fs.appendFileSync(corrupt.file, 'x');
  plan('quick', 1, { mode: 'quick', next: 'produce', handoff: false });
  plan('text', 1, { output: 'storyboard', next: 'document', models: { file: 'secret.py' } });
  const [ad] = await read();
  expect(ad?.videos.map((v: any) => [v.id, v.board?.next])).toEqual([['text', 'document']]);
  expect(JSON.stringify(ad)).not.toContain('secret.py');
});
it('keeps a direct MP4 bound to the right delivered board and never duplicates the generic delivery card', async () => {
  const hash = 'd'.repeat(64);
  plan('crab', 1, { next: 'produce', delivery: { id: 'v1', sha256: hash, duration: 2.5 },
    history: [{ id: 'v1', number: 1, sha256: hash, video: null }] });
  write('versions/v1.mp4', 'media');
  write('versions.json', { versions: [{ id: 'v1', path: 'versions/v1.mp4', sha256: hash, duration_sec: 2.5 }] });
  const [ad] = await read();
  expect(ad?.videos).toMatchObject([{ id: 'crab', versions: [{ id: 'v1' }], board: { delivery: { id: 'v1' } } }]);
});
it('accepts a reviewed draft only at the canvas boundary, rechecks the latest board and never approves or sends', async () => {
  const { page, revision: base, file } = plan('main');
  const raw = (changes: object[]) => JSON.stringify({ op: 'revise', base, changes });
  const valid = raw([{ id: 'start', action: 'Raise the can' }]);
  const stage = (patch: string) => revisions.stageCanvasRevision('alice', 'job', page, patch, () => true);
  for (const patch of [raw([{ id: 'stop', action: 'locked' }]), raw([{ id: 'start', action: 'a' }, { id: 'start', action: 'b' }]),
    JSON.stringify({ op: 'approve', base }), raw([{ id: 'start', still: '../wrong' }])]) {
    await expect(stage(patch)).rejects.toThrow();
  }
  expect(upload).not.toHaveBeenCalled();
  await expect(stage(valid)).resolves.toMatchObject({ name: 'changes-1-2.json' });
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).next).toBe('review');
  plan('main', 2);
  await expect(stage(valid)).rejects.toThrow();
  expect(upload).toHaveBeenCalledTimes(1);
});

it('exports the exact local draft as standalone HTML or JSON, without local playback or a chat write', async () => {
  const { page, revision } = plan('main');
  fs.writeFileSync(page, '<div id="snapshot" hidden>'+revision+'</div><div id="draft" hidden></div>'+
    '<div id="playback" hidden>private-movie</div><div id="local-takes" hidden>private-clip</div>');
  const patch = { op:'revise', base:revision, changes:[{id:'start',camera:'Tilt </div> & $&'}] };
  const raw = JSON.stringify(patch);
  expect(JSON.parse(await revisions.portableCanvasRevision(page,revision,raw,'json'))).toEqual(patch);
  const exported = await revisions.portableCanvasRevision(page,revision,raw,'html');
  expect(exported).toContain('Tilt &lt;/div&gt; &amp; $&amp;');
  expect(exported).not.toContain('private-');
  expect(fs.readFileSync(page,'utf8')).toContain('private-movie');
  await expect(revisions.portableCanvasRevision(page,'b'.repeat(64),raw,'html')).rejects.toThrow();
  expect(upload).not.toHaveBeenCalled();
});
