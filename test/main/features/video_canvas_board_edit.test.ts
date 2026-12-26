import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
}));

const UID = 'uBoardEdit';
const VIDEO_STUDIO = '79df9cc89f5f';
let tmp: string, previous: string | undefined, cid: string, root: string;

beforeEach(async () => {
  previous = process.env.ORKAS_WORKSPACE_ROOT;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'board-edit-'));
  process.env.ORKAS_WORKSPACE_ROOT = path.join(tmp, 'data');
  vi.resetModules();
  const chats = await import('../../../src/main/features/chats');
  cid = (await chats.createConversation(UID, { title: 'Trip' })).conversation_id;
  await chats.bumpConversationActivity(UID, cid, new Date().toISOString(), { senderKind: 'agent', senderId: VIDEO_STUDIO });
  const { getConversationWorkspacePath } = await import('../../../src/main/features/group_chat/conv_workspace');
  root = path.join(await getConversationWorkspacePath(UID, cid), 'ad');
});
afterEach(() => {
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const file = () => path.join(root, 'videos/main/manifest.json');
const saved = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
const seconds = (n: number) => ({ schema_version: 4, id: 'main', label: 'Trip', canvas: { width: 1080, height: 1350, fps: 24 },
  storyboard: { scope: 'sequence', mode: 'smart', title: 'Trip', language: 'en', aspect: '4:5', look: 'dawn', number: 1, revision: 'a'.repeat(64),
    looks: [{ id: 'dawn', light: 'Low sun', palette: ['#112233', '#ffeedd'] }, { id: 'noon', light: 'High sun', palette: ['#224466', '#ffffff'] }],
    subjects: [{ id: 'boat', kind: 'product', look: 'Red hull' }], model: 'generic', production: { video: 'auto' }, creative: { goal: 'Sell tickets' } },
  scenes: [
    { id: 'open', duration: n, text: { screen: { value: 'Harbor' } }, narration: { text: 'We leave at dawn' },
      design: { action: 'The boat leaves', camera: 'Slow pan', purpose: 'Set the place', subjects: ['boat'] } },
    { id: 'end', duration: n, design: { action: 'The boat lands', subjects: ['boat'], join: 'match' } },
  ] });
/** A cut the way the Agent leaves it: written to the file and verified by the host. */
async function save(cut: unknown) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(cut, null, 2) + '\n');
  const { adoptDesktopTimeline } = await import('../../../src/main/features/video_canvas');
  expect(await adoptDesktopTimeline(UID, root, 'main')).toMatchObject({ ok: true });
}
async function open() {
  const { createVideoCanvasChannels } = await import('../../../src/main/features/video_canvas_channels');
  const channels = createVideoCanvasChannels({ isBusy: () => false });
  const read = async () => ((await channels['videoCanvas.read']({ cid }, { userId: UID })) as any).productions[0];
  const video = async () => (await read()).videos[0];
  const revise = async (patch: Record<string, unknown>, base?: string) => channels['videoCanvas.edit']({ cid, dir: 'ad',
    base_revision: (await read()).revision,
    edit: { kind: 'revise_board', video: 'main', patch: { op: 'revise', base: base ?? (await video()).board.revision, changes: [], ...patch } } },
  { userId: UID }) as Promise<any>;
  return { read, video, revise };
}

describe('saving a storyboard edit from the canvas', () => {
  it('writes every edited field into the cut and changes nothing else', async () => {
    const before = seconds(2);
    await save(before);
    const { revise, video } = await open();
    expect((await video()).board.aspect).toBe('4:5');
    expect(await revise({
      changes: [{ id: 'open', purpose: 'Show the crew', start: 'Rope on the quay', sound: 'Gulls', action: 'The crew casts off', screen: 'Old harbor', line: 'We leave at six' }],
      creative: { goal: 'Fill the first boat' }, title: 'First trip', look: 'noon', descriptions: [{ id: 'boat', look: 'Blue hull' }],
    })).toMatchObject({ ok: true, changed_videos: ['main'] });
    const after = saved();
    expect(after.scenes[0]).toEqual({ ...before.scenes[0], text: { screen: { value: 'Old harbor' } }, narration: { text: 'We leave at six' },
      design: { ...before.scenes[0].design, purpose: 'Show the crew', start: 'Rope on the quay', sound: 'Gulls', action: 'The crew casts off' } });
    expect(after.scenes[1]).toEqual(before.scenes[1]);
    expect(after.storyboard).toEqual({ ...before.storyboard, title: 'First trip', look: 'noon', creative: { goal: 'Fill the first boat' },
      subjects: [{ id: 'boat', kind: 'product', look: 'Blue hull' }] });
    expect(after.canvas).toEqual(before.canvas);
    // The cut is the storyboard. No second document is written for it.
    expect(fs.existsSync(path.join(root, 'videos/main/direction'))).toBe(false);
    expect((await video()).board).toMatchObject({ title: 'First trip', look: 'noon', drift: false, outdated: false });
  });

  it('adds only what the user wrote to a cut that never had a storyboard', async () => {
    const plain = { schema_version: 4, id: 'main', label: 'Trip', canvas: { width: 640, height: 360, fps: 30 },
      scenes: [{ id: 'intro', duration: 3, text: { title: { value: 'Lamp' } } }, { id: 'recap', duration: 2 }] };
    await save(plain);
    const { revise } = await open();
    expect(await revise({ changes: [{ id: 'intro', camera: 'Push in' }] })).toMatchObject({ ok: true });
    expect(saved()).toEqual({ ...plain, scenes: [{ ...plain.scenes[0], design: { camera: 'Push in' } }, plain.scenes[1]] });
  });

  it('changes a shot length on the cut itself and refuses an empty one', async () => {
    const before = seconds(2);
    await save(before);
    const { revise, video } = await open();
    expect(await revise({ timings: [{ id: 'open', frames: 72 }] })).toMatchObject({ ok: true });
    expect(saved().scenes.map((s: { duration: number }) => s.duration)).toEqual([3, 2]);
    expect((await video()).board.shots.map((s: { frames: number }) => s.frames)).toEqual([72, 48]);
    expect(await revise({ timings: [{ id: 'end', frames: 0 }] })).toMatchObject({ ok: false, code: 'invalid' });
    expect(saved().scenes[1].duration).toBe(2);
  });

  it('changes one shot of a film whose lengths fall between frames and leaves the others as they are', async () => {
    const lengths = [2.43, 3.18, 2.76, 3.91];
    const cut: any = seconds(2);
    cut.canvas.fps = 30;
    cut.scenes = lengths.map((duration, i) => ({ id: 's' + i, duration, narration: { text: 'Line ' + i, asset: 'v' + i }, design: { action: 'Move ' + i } }));
    delete cut.storyboard;
    fs.mkdirSync(path.join(root, 'media'), { recursive: true });
    // One second of 8 kHz mono, which every line fits into.
    const wav = Buffer.alloc(44 + 16_000);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + 16_000, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8_000, 24); wav.writeUInt32LE(16_000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16_000, 40);
    lengths.forEach((_, i) => fs.writeFileSync(path.join(root, `media/v${i}.wav`), wav));
    fs.writeFileSync(path.join(root, 'assets.json'), JSON.stringify({ assets: lengths.map((_, i) => ({
      id: 'v' + i, kind: 'audio', label: 'Line ' + i, path: `media/v${i}.wav`, origin: 'generated' })) }));
    await save(cut);
    const { revise, video } = await open();
    for (const frames of [74, 80, 100]) {
      expect(await revise({ timings: [{ id: 's0', frames }] })).toMatchObject({ ok: true });
      expect(saved().scenes.map((s: { duration: number }) => s.duration)).toEqual([frames / 30, ...lengths.slice(1)]);
      expect((await video()).board.shots[0].frames).toBe(frames);
    }
  });

  it('refuses an edit of a storyboard that has moved on, and one of a locked shot', async () => {
    await save(seconds(2));
    const { revise, video } = await open();
    const old = (await video()).board.revision;
    expect(await revise({ changes: [{ id: 'open', locked: true }] })).toMatchObject({ ok: true });
    const locked = fs.readFileSync(file(), 'utf8');
    expect(await revise({ changes: [{ id: 'end', action: 'Too late' }] }, old)).toMatchObject({ ok: false, code: 'changed' });
    expect(await revise({ changes: [{ id: 'open', action: 'Changed' }] })).toMatchObject({ ok: false });
    expect(await revise({ timings: [{ id: 'open', frames: 24 }] })).toMatchObject({ ok: false });
    expect(await revise({ changes: [{ id: 'missing', action: 'Changed' }] })).toMatchObject({ ok: false });
    expect(fs.readFileSync(file(), 'utf8')).toBe(locked);
    expect(await revise({ changes: [{ id: 'end', action: 'The boat turns' }] })).toMatchObject({ ok: true });
    expect(await revise({ changes: [{ id: 'open', locked: false }] })).toMatchObject({ ok: true });
    expect(await revise({ changes: [{ id: 'open', action: 'The boat waits' }] })).toMatchObject({ ok: true });
    expect(saved().scenes.map((s: any) => s.design.action)).toEqual(['The boat waits', 'The boat turns']);
  });

  it('locks and unlocks a shot without writing anything the user did not set', async () => {
    const cut: any = seconds(2);
    // The view gives each of these a default: no subjects, no action, and a join on the first shot.
    cut.scenes[0].design = { camera: 'Slow pan', join: 'match', carry: 'reference' };
    delete cut.scenes[1].design;
    await save(cut);
    const { revise } = await open();
    for (const [at, id] of ['open', 'end'].entries()) {
      expect(await revise({ changes: [{ id, locked: true }] })).toMatchObject({ ok: true });
      expect(saved().scenes[at].design).toEqual({ ...cut.scenes[at].design, locked: true });
      expect(await revise({ changes: [{ id, action: 'Changed' }] })).toMatchObject({ ok: false });
      expect(await revise({ changes: [{ id, locked: false, action: 'Changed' }] })).toMatchObject({ ok: false });
      expect(await revise({ changes: [{ id, locked: false }] })).toMatchObject({ ok: true });
      expect(saved().scenes[at].design).toEqual({ ...cut.scenes[at].design, locked: false });
      expect(await revise({ changes: [{ id, purpose: 'Changed' }] })).toMatchObject({ ok: true });
    }
  });

  it('edits and unlocks a cut that never had a storyboard of its own', async () => {
    const { storyboard: _none, ...cut } = seconds(2);
    for (const scene of cut.scenes) delete (scene as any).design;
    await save(cut);
    const { revise } = await open();
    expect(await revise({ changes: [{ id: 'open', locked: true }] })).toMatchObject({ ok: true });
    expect(await revise({ changes: [{ id: 'open', action: 'Changed' }] })).toMatchObject({ ok: false });
    expect(await revise({ changes: [{ id: 'end', purpose: 'Close' }] })).toMatchObject({ ok: true });
    expect(await revise({ title: 'Named' })).toMatchObject({ ok: true });
    expect(await revise({ changes: [{ id: 'open', locked: false }] })).toMatchObject({ ok: true });
    expect(await revise({ changes: [{ id: 'open', action: 'The boat waits' }] })).toMatchObject({ ok: true });
    expect(saved().scenes[0].design).toMatchObject({ action: 'The boat waits', locked: false });
  });

  it('leaves retakes, new looks and earlier versions to the Agent', async () => {
    await save(seconds(2));
    const { revise } = await open();
    const before = fs.readFileSync(file(), 'utf8');
    for (const patch of [{ changes: [{ id: 'open', redo: true }] }, { restore: 'v1' }, { style: { brief: 'Warmer' } },
      { changes: [{ id: 'open', unknown: 'x' }] }]) {
      expect(await revise(patch)).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });

  it('keeps the voice of a changed line, queues a new line for that voice, and leaves a recording alone', async () => {
    fs.mkdirSync(path.join(root, 'media'), { recursive: true });
    const line = (id: string, extra: object) => {
      fs.writeFileSync(path.join(root, 'media', id + '.mp3'), id);
      return { id, label: id, kind: 'audio', path: `media/${id}.mp3`, duration: 1.5, ...extra };
    };
    fs.writeFileSync(path.join(root, 'assets.json'), JSON.stringify({ assets: [
      line('voiced', { origin: 'generated', prompt: 'We leave at dawn', request: { route_ref: 'orkas', voice_ref: 'maya', voice: 'Maya' } }),
      line('mine', { origin: 'upload' })] }));
    const cut = seconds(2);
    Object.assign(cut.scenes[0].narration!, { asset: 'voiced' });
    cut.scenes.push({ id: 'last', duration: 2, narration: { text: 'My own words', asset: 'mine' }, design: { action: 'Wave', subjects: ['boat'] } } as any);
    await save(cut);
    const { revise, video } = await open();
    expect((await video()).narration_changes).toEqual([]);
    expect(await revise({ changes: [{ id: 'open', line: 'We leave at six' }, { id: 'end', line: 'We are home' }] })).toMatchObject({ ok: true });
    expect(saved().scenes[0].narration).toEqual({ text: 'We leave at six', asset: 'voiced' });
    expect((await video()).narration_changes.map((row: any) => [row.scene, row.text])).toEqual([['open', 'We leave at six'], ['end', 'We are home']]);
    const before = fs.readFileSync(file(), 'utf8');
    expect(await revise({ changes: [{ id: 'last', line: 'Other words' }] })).toMatchObject({ ok: false, code: 'invalid' });
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });

  it('keeps the locks and notes of an earlier storyboard when a direct edit upgrades its cut', async () => {
    const plan = { number: 1, handoff: true, output: 'video', scope: 'sequence', mode: 'director', next: 'produce', title: 'Turn', project: 'p',
      fps: 25, aspect: '16:9', model: 'generic', language: 'en', subjects: [], production: { video: 'off' },
      look: 'warm', looks: [{ id: 'warm', light: 'Gold', palette: ['#110000', '#ffff00'] }] };
    const store = (shots: string[], locked: string[]) => {
      const raw = { ...plan, shots: shots.map(id => ({ id, frames: 25, camera: 'Wide', subjects: [], action: id, locked: locked.includes(id) })) };
      const folder = path.join(root, 'videos/main/direction/000001');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'board.json'), JSON.stringify({ ...raw, revision: createHash('sha256').update(JSON.stringify(raw)).digest('hex') }));
      fs.writeFileSync(file(), JSON.stringify({ schema_version: 3, id: 'main', label: 'Turn', canvas: { width: 320, height: 180, fps: 25 },
        scenes: [{ id: 'open', duration: 1 }, { id: 'turn', duration: 1, text: { headline: { value: 'Turn' } } }] }));
    };
    const { createVideoCanvasChannels } = await import('../../../src/main/features/video_canvas_channels');
    const channels = createVideoCanvasChannels({ isBusy: () => false });
    const edit = async (scene: string, previous: string, value: string) => channels['videoCanvas.edit']({ cid, dir: 'ad',
      base_revision: ((await channels['videoCanvas.read']({ cid }, { userId: UID })) as any).productions[0].revision,
      edit: { kind: 'set_design', video: 'main', scene, field: 'action', previous, value } }, { userId: UID }) as Promise<any>;
    // A plan the cut has moved away from cannot be merged. It must not cost a lock, and without one it blocks nothing.
    store(['open', 'gone'], ['open']);
    expect(await edit('turn', '', 'Turns')).toMatchObject({ ok: false, code: 'changed', detail: expect.stringContaining('current storyboard') });
    expect(saved().schema_version).toBe(3);
    store(['open', 'gone'], []);
    expect(await edit('turn', '', 'Turns')).toMatchObject({ ok: true });
    expect(saved().scenes[1].design).toMatchObject({ action: 'Turns' });
    store(['open', 'turn'], ['open']);
    expect(await edit('turn', '', 'Turns')).toMatchObject({ ok: true });
    expect(saved().scenes.map((s: any) => [s.design.locked, s.design.camera, s.design.action])).toEqual([[true, 'Wide', 'open'], [false, 'Wide', 'Turns']]);
    expect(await edit('open', 'open', 'Changed')).toMatchObject({ ok: false });
  });

  it('asks for a confirmation only before a long video is first made', async () => {
    await save(seconds(2));
    const { video, revise } = await open();
    expect((await video()).board).toMatchObject({ next: 'review', confirm: false });
    await save(seconds(40));
    expect((await video()).board).toMatchObject({ next: 'review', confirm: true });
    const { updateCanvasReview } = await import('../../../src/main/features/video_production_budget');
    expect(await updateCanvasReview({ userId: UID, scope: cid, root, video: 'main', revision: (await video()).board.revision, route: '' }, 'approve')).toBe(true);
    expect((await video()).board.confirm).toBe(false);
    // Once confirmed, the user edits it without being asked again.
    expect(await revise({ changes: [{ id: 'end', action: 'The boat turns' }] })).toMatchObject({ ok: true });
    expect((await video()).board.confirm).toBe(false);
  });
});
