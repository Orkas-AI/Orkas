import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
}));

const TEST_UID = 'uVideoCanvasChannels';
const VIDEO_STUDIO = '79df9cc89f5f';
let tmpDir: string;
let prevWs: string | undefined;

function templates(name: string): string {
  const root = process.env.ORKAS_VIDEO_TEMPLATES_DIR ?? path.resolve(__dirname, '../../fixtures/video-templates');
  return path.join(root, name);
}

async function videoConversation(): Promise<{ cid: string; production: string }> {
  const chats = await import('../../../src/main/features/chats');
  const cid = (await chats.createConversation(TEST_UID, { title: 'Ad' })).conversation_id;
  await chats.bumpConversationActivity(TEST_UID, cid, new Date().toISOString(), { senderKind: 'agent', senderId: VIDEO_STUDIO });
  const { getConversationWorkspacePath } = await import('../../../src/main/features/group_chat/conv_workspace');
  const production = path.join(await getConversationWorkspacePath(TEST_UID, cid), 'ad');
  const video = path.join(production, 'videos', 'main');
  fs.mkdirSync(video, { recursive: true });
  fs.writeFileSync(path.join(video, 'manifest.json'), JSON.stringify({
    schema_version: 3, id: 'main', label: 'Main', canvas: { width: 64, height: 64, fps: 10 }, scenes: [{ id: 'one', duration: 1 }],
  }));
  return { cid, production };
}

async function channels() {
  const { createVideoCanvasChannels } = await import('../../../src/main/features/video_canvas_channels');
  return createVideoCanvasChannels({ isBusy: () => false });
}

const ctx = { userId: TEST_UID };

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-video-canvas-channels-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(TEST_UID);
});

afterEach(async () => {
  (await import('../../../src/main/features/video_canvas_jobs')).resetVideoCanvasJobsForTest();
  if (prevWs === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('video canvas channels › storyboard review', () => {
  it('distinguishes user footage from other references on the canvas without changing the ledger', async () => {
    const { cid, production } = await videoConversation();
    const assets = ['upload', 'stock', 'edited', 'page', 'generated'].map((origin, i) => ({
      id: 'pic' + i, kind: 'image', label: 'Same label', path: i + '.png', origin,
    }));
    for (const asset of assets) fs.writeFileSync(path.join(production, asset.path), 'image');
    const ledger = path.join(production, 'assets.json');
    const json = JSON.stringify({ assets });
    fs.writeFileSync(ledger, json);
    const handlers = await channels();
    const result = await handlers['videoCanvas.read']({ cid }, ctx) as any;
    const view = result.productions[0];
    expect(view.assets.map((item: any) => [item.id, item.origin])).toEqual([
      ['pic0', 'upload'], ['pic1', 'stock'], ['pic2', 'edited'], ['pic3', 'page'],
    ]);
    expect(view.shots[0].results[0].asset_id).toBe('pic4');
    expect(fs.readFileSync(ledger, 'utf8')).toBe(json);
  });

  it('keeps the shot notes after removing and restoring a catalog scene on the first edit', async () => {
    const { cid, production } = await videoConversation();
    fs.cpSync(templates('fractions/production'), production, { recursive: true });
    const folder = path.join(production, 'videos/main');
    const read = (name: string) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
    // A template lands only through the Worker's seed, which records the V4 cut's limits.
    const { adoptTimeline } = await import('../../../src/main/features/video_shot_plan');
    const { editableManifest } = await import('../../../src/main/features/video_timeline');
    expect(await adoptTimeline(TEST_UID, fs.realpathSync(production), null, editableManifest(read('manifest.json'))!,
      undefined, async () => {}, true)).toBe(true);
    const shot = read('direction/000002/board.json').shots[0];
    const handlers = await channels();
    const current = async () => (await handlers['videoCanvas.read']({ cid }, ctx) as any).productions[0];
    const change = (base_revision: string, edit: object) => handlers['videoCanvas.edit']({ cid, dir: 'ad', base_revision, edit }, ctx);
    expect(await change((await current()).revision, { kind: 'remove_scene', video: 'main', scene: shot.id })).toMatchObject({ ok: true });
    const after = await current();
    expect(await change(after.revision, { kind: 'restore_scene', video: 'main', removed: after.videos[0].removed_scenes[0].key }))
      .toMatchObject({ ok: true });
    expect(read('manifest.json').scenes[0]).toMatchObject({ id: shot.id, design: { action: shot.action, camera: shot.camera } });
  });

  it('binds a configured service to one review and rejects stale or foreign decisions', async () => {
    const { createHash } = await import('node:crypto');
    const { cid, production } = await videoConversation();
    const jobs = await import('../../../src/main/features/video_canvas_jobs');
    const budget = await import('../../../src/main/features/video_production_budget');
    const models = [{ id: 'configured-alpha', name: 'Alpha' }, { id: 'configured-beta', name: 'Beta' }];
    const offered = vi.spyOn(jobs, 'reviewModels').mockReturnValue(models);
    const handlers = await channels();
    const invoke = handlers['videoCanvas.review'];
    const data = { number: 1, next: 'review', output: 'video', shots: [{ id: 'one' }] };
    const revision = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    const folder = path.join(production, 'videos', 'main', 'direction', '000001');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'board.json'), JSON.stringify({ ...data, revision }));
    const target = { cid, dir: 'ad', video: 'main', revision, route: models[0].id };
    const key = { userId: TEST_UID, scope: cid };
    const keyForBoard = { ...key, root: production, video: 'main' };
    const route = () => budget.canvasReviewRoute({ ...keyForBoard, revision });
    expect(await invoke({ ...target, action: 'models' }, ctx)).toMatchObject({ ok: true, models });
    expect(offered).toHaveBeenCalledWith();
    expect(await invoke({ ...target, action: 'approve', route: 'unknown' }, ctx)).toMatchObject({ ok: false });
    expect(await invoke({ ...target, action: 'approve', revision: 'stale' }, ctx)).toMatchObject({ ok: false });
    expect(await route()).toBeUndefined();
    expect(await invoke({ ...target, action: 'approve' }, ctx)).toMatchObject({ ok: true });
    expect(await route()).toBe(target.route);
    expect(await invoke({ ...target, action: 'select', route: models[1].id }, ctx)).toMatchObject({ ok: true });
    expect(await route()).toBe(models[1].id);
    expect(await budget.bindUnpricedReview({ ...key, turnId: 'selected' }, (await budget.prepareChatReview(keyForBoard))!.previous!.id, [])).toBe(false);
    expect(await invoke({ ...target, action: 'approve', route: models[1].id }, ctx)).toMatchObject({ ok: true });
    const approvedId = (await budget.prepareChatReview(keyForBoard))!.previous!.id;
    expect(await budget.bindUnpricedReview({ ...key, turnId: 'make' }, approvedId, [])).toBe(true);
    expect(await budget.bindUnpricedReview({ ...key, turnId: 'replay' }, approvedId, [])).toBe(false);
    const approved = { ...data, next: 'produce', number: 2, approvedAt: 'today' };
    const path2 = path.join(folder, '..', '000002');
    fs.mkdirSync(path2);
    fs.writeFileSync(path.join(path2, 'board.json'), JSON.stringify({ ...approved,
      revision: createHash('sha256').update(JSON.stringify(approved)).digest('hex') }));
    const run = { ...keyForBoard, turnId: 'make' };
    expect(await budget.reviewForExecution({ ...run, kind: 'video' })).toBeUndefined();
    expect((await budget.reviewForExecution(run))?.route).toBe(models[1].id);
    expect(await budget.reviewForExecution({ ...run, video: 'another' })).toBeUndefined();
    expect(await budget.reviewForExecution({ ...run, root: tmpDir })).toBeUndefined();
    offered.mockRestore();
  });
});

describe('video canvas channels › edits from a page that is out of date (I3)', () => {
  it('checks the confirmed production again before quoting or starting queued work', async () => {
    const handlers = await channels();
    const { cid } = await videoConversation();
    for (const name of ['quoteRedo', 'quoteDraft', 'redo', 'generateDraft', 'render'] as const) {
      expect(await handlers[`videoCanvas.${name}`]({ cid, dir: 'ad', video: 'main', base_revision: 'old' }, ctx))
        .toEqual({ ok: false, code: 'changed' });
    }
  });

  it('accepts a write on the current revision and refuses one on a stale revision', async () => {
    const handlers = await channels();
    const { cid, production } = await videoConversation();
    const first = (await handlers['videoCanvas.read']({ cid }, ctx) as any).productions[0].revision;
    expect(first).toMatch(/^[a-f0-9]{32}$/);

    await expect(handlers['videoCanvas.layout']({ cid, dir: 'ad', cards: { 'video:main': { x: 1, y: 2 } }, base_revision: first }, ctx))
      .resolves.toEqual({ ok: true, production_revision: expect.stringMatching(/^[a-f0-9]{32}$/) });
    const second = (await handlers['videoCanvas.read']({ cid }, ctx) as any).productions[0].revision;
    expect(second).not.toBe(first);

    const before = fs.readFileSync(path.join(production, 'canvas.json'), 'utf8');
    await expect(handlers['videoCanvas.layout']({ cid, dir: 'ad', cards: { 'video:main': { x: 9, y: 9 } }, base_revision: first }, ctx))
      .resolves.toEqual({ ok: false, code: 'changed' });
    expect(fs.readFileSync(path.join(production, 'canvas.json'), 'utf8')).toBe(before);
  });

  it('updates a video from the canvas while its storyboard still waits for the user', async () => {
    const jobs = await import('../../../src/main/features/video_canvas_jobs');
    const { createHash } = await import('node:crypto');
    const { cid, production } = await videoConversation();
    const data = { number: 1, next: 'review', output: 'video', shots: [{ id: 'one' }] };
    const folder = path.join(production, 'videos', 'main', 'direction', '000001');
    fs.mkdirSync(folder, { recursive: true });
    const save = (board: object) => fs.writeFileSync(path.join(folder, 'board.json'),
      JSON.stringify({ ...board, revision: createHash('sha256').update(JSON.stringify(board)).digest('hex') }));
    save(data);
    const handlers = await channels();
    const revision = async () => (await handlers['videoCanvas.read']({ cid }, ctx) as any).productions[0].revision;
    expect(await handlers['videoCanvas.render']({ cid, dir: 'ad', video: 'main', base_revision: await revision() }, ctx)).toEqual({ ok: true, production_revision: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect(jobs.videoCanvasJobs(TEST_UID, cid, { busy: false })).toMatchObject([{ video_id: 'main', kind: 'render' }]);
    jobs.resetVideoCanvasJobsForTest();
    // A plan that is not for a video has nothing to update.
    save({ ...data, output: 'storyboard' });
    expect(await handlers['videoCanvas.render']({ cid, dir: 'ad', video: 'main' }, ctx)).toEqual({ ok: false, code: 'changed' });
  });

  it('lets only one of two writes from the same revision through', async () => {
    const handlers = await channels();
    const { cid } = await videoConversation();
    const base = (await handlers['videoCanvas.read']({ cid }, ctx) as any).productions[0].revision;
    const results = await Promise.all([
      handlers['videoCanvas.layout']({ cid, dir: 'ad', cards: { 'video:main': { x: 1, y: 1 } }, base_revision: base }, ctx),
      handlers['videoCanvas.layout']({ cid, dir: 'ad', cards: { 'video:main': { x: 2, y: 2 } }, base_revision: base }, ctx),
    ]);
    expect(results).toContainEqual({ ok: true, production_revision: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect(results).toContainEqual({ ok: false, code: 'changed' });
  });

  it('changes when a video manifest changes and refuses a malformed revision', async () => {
    const handlers = await channels();
    const { cid, production } = await videoConversation();
    const base = (await handlers['videoCanvas.read']({ cid }, ctx) as any).productions[0].revision;
    fs.appendFileSync(path.join(production, 'videos', 'main', 'manifest.json'), ' ');
    expect((await handlers['videoCanvas.read']({ cid }, ctx) as any).productions[0].revision).not.toBe(base);
    await expect(handlers['videoCanvas.edit']({ cid, dir: 'ad', edit: {}, base_revision: base }, ctx))
      .resolves.toEqual({ ok: false, code: 'changed' });
    await expect(handlers['videoCanvas.draft']({ cid, dir: 'ad', change: {}, base_revision: 42 }, ctx))
      .resolves.toEqual({ ok: false, code: 'invalid' });
  });

  it('accepts a write from an earlier client that names no revision', async () => {
    const handlers = await channels();
    const { cid } = await videoConversation();
    await expect(handlers['videoCanvas.layout']({ cid, dir: 'ad', cards: { 'video:main': { x: 1, y: 2 } } }, ctx))
      .resolves.toEqual({ ok: true });
  });
});
