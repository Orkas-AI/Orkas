// Local board decisions never stand in for permission to charge a provider.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
const key = { userId: 'video-review-gate', scope: 'video-gate' };
let home: string;
let previous: string | undefined;
let root: string;

beforeEach(async () => {
  previous = process.env.ORKAS_WORKSPACE_ROOT;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-gate-'));
  process.env.ORKAS_WORKSPACE_ROOT = home;
  root = path.join(home, 'workspace', 'production');
  fs.mkdirSync(root, { recursive: true });
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(key.userId);
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(key.userId, path.dirname(root));
  await install(4);
});
async function install(video_studio_contract: unknown) {
  const { userMarketplaceAgentDir } = await import('../../../../src/main/paths');
  const dir = userMarketplaceAgentDir(key.userId, '79df9cc89f5f');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ version: '1.0.8', video_studio_contract }));
}
afterEach(() => {
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(home, { recursive: true, force: true });
});

/** A board waiting for review, as the direction script publishes it: at 24 fps, one second a shot
 *  unless `frames` says otherwise. */
function board(shots: number, { number = 1, video = 'main', production = 'auto', frames = 24, fps = 24 as number | null } = {}) {
  const dir = path.join(root, 'videos', video, 'direction', String(number).padStart(6, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const data = { number, output: 'video', next: 'review', production: { video: production }, ...(fps === null ? {} : { fps }),
    shots: Array.from({ length: shots }, (_, i) => ({ id: `s${i + 1}`, frames })) };
  const revision = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify({ ...data, revision }));
  return { ...key, root, video, revision, route: '' };
}
function delivered(...videos: string[]) {
  fs.writeFileSync(path.join(root, 'versions.json'), JSON.stringify({
    versions: videos.map((video_id, i) => ({ id: `v${i + 1}`, video_id, path: `render/${video_id}.mp4` })),
  }));
}
async function turn(turnId: string, cid = key.scope) {
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  const tool = createVideoTimelineTool({ userId: key.userId, cid, agentId: '79df9cc89f5f', turnId } as any, {} as any);
  return async (planned: unknown, extra: Record<string, unknown> = {}) => {
    const result = await tool.execute({ op: 'video.request_budget', production_dir: 'production', video_id: 'main', planned, ...extra },
      { workingDir: path.dirname(root), state: {} } as any);
    return JSON.parse(result.content as string);
  };
}
async function saveCut(shots = 2, seconds = 5) {
  const folder = path.join(root, 'videos/main');
  fs.mkdirSync(folder, { recursive: true });
  const cut = { schema_version: 4, id: 'main', label: 'Room', canvas: { width: 1080, height: 1350, fps: 24 },
    scenes: Array.from({ length: shots }, (_, i) => ({ id: 's' + i, duration: seconds, design: { need: 'motion', action: 'Walk', pending: true } as Record<string, unknown> })) };
  const write = () => fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(cut));
  write();
  return { cut, write };
}


const host = () => import('../../../../src/main/features/video_production_budget');

it('rejects an invalid shot-bound plan before recording approval or checking a provider', async () => {
  const { cut, write } = await saveCut();
  cut.scenes[1].design.locked = true;
  write();
  const canvas = await import('../../../../src/main/features/video_canvas');
  expect(await canvas.adoptDesktopTimeline(key.userId, root, 'main')).toMatchObject({ ok: true });
  const request = await turn('shot-plan');
  for (const row of [
    { kind: 'video', shot: 'missing' },
    { kind: 'image', shot: 's1' },
    { kind: 'video', shot: 's0', count: 0 },
    { kind: 'video', shot: 's0', count: 2.5 },
    { kind: 'video' },
  ]) {
    expect(await request([{ kind: 'video', shot: 's0' }, row])).toMatchObject({
      errorCode: 'count' in row ? 'E_BUDGET_PLAN' : 'E_SHOT_PLAN',
    });
    expect(await executable('shot-plan')).toBe(false);
  }
  expect(await request([{ kind: 'video', shot: 's0' }])).toMatchObject({ errorCode: 'E_UNAVAILABLE' });
  expect(await executable('shot-plan', 'video')).toBe(false);
});

it('waits for a storyboard the user asked to see, however short, at every later step until they confirm', async () => {
  await saveCut();
  const budget = await host();
  const video = { ...key, root, video: 'main' };
  const request = await turn('t1');
  expect(await request([], { user_review: true })).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'review_requested' });
  // The Agent leaves the flag out next time, or goes straight to the render.
  expect(await request([])).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'confirmation_required' });
  expect(await budget.productionBlock({ ...video, turnId: 't1' })).toBe('confirmation_required');
  const later = await turn('t2');
  expect(await later([], { confirmed_in_chat: true })).toMatchObject({ ok: true, covered: true });
  expect(await budget.productionBlock({ ...video, turnId: 't3' })).toBeUndefined();
});

it('asks for the storyboard once: later edits to a long video render directly', async () => {
  const { cut, write } = await saveCut(2, 40);
  const budget = await host();
  const video = { ...key, root, video: 'main' };
  expect(await budget.productionBlock({ ...video, turnId: 't1' })).toBe('confirmation_required');
  expect(await (await turn('t1'))([])).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED' });
  expect(await (await turn('t2'))([], { confirmed_in_chat: true })).toMatchObject({ ok: true, covered: true });
  cut.scenes[0].design.action = 'Run';
  write();
  const canvas = await import('../../../../src/main/features/video_canvas');
  expect(await canvas.adoptDesktopTimeline(key.userId, root, 'main')).toMatchObject({ ok: true });
  expect(await budget.productionBlock({ ...video, turnId: 't3' })).toBeUndefined();
  // Another video in the same conversation takes the current review. This one stays accepted.
  board(1, { video: 'teaser' });
  expect(await budget.approveReviewFromChat({ ...video, video: 'teaser' })).toBe(true);
  expect(await budget.productionBlock({ ...video, turnId: 't4' })).toBeUndefined();
});

const executable = async (turnId: string, kind?: string) =>
  !!await (await host()).reviewForExecution({ ...key, turnId, root, video: 'main', ...(kind ? { kind } : {}) });

it('makes a simple video of three shots without a storyboard stop', async () => {
  board(3);
  const request = await turn('t1');
  expect(await request([])).toMatchObject({ ok: true, covered: true });
  // Render and ship read this record: the local plan is cleared for this turn only.
  expect(await executable('t1')).toBe(true);
  expect(await executable('t2')).toBe(false);
});

it('stops a new board of sixteen shots until the user confirms it, on the canvas or in words', async () => {
  board(16);
  const next = await turn('t2');
  expect(await next([])).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'confirmation_required' });
  expect(await executable('t2')).toBe(false);
  // The user's words still confirm a board that needs it.
  expect(await next([], { confirmed_in_chat: true })).toMatchObject({ ok: true, covered: true });
  expect(await executable('t2')).toBe(true);
});

it('changes a delivered video of any length without a storyboard stop, but not another video\'s', async () => {
  board(16);
  delivered('teaser');
  const request = await turn('t1');
  expect(await request([])).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'confirmation_required' });
  delivered('teaser', 'main');
  expect(await request([])).toMatchObject({ ok: true, covered: true });
  expect(await executable('t1')).toBe(true);
});

it('does not count another video\'s approval for a new board', async () => {
  board(16, { video: 'teaser' });
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  const tool = createVideoTimelineTool({ userId: key.userId, cid: key.scope, agentId: '79df9cc89f5f', turnId: 't1' } as any, {} as any);
  const teaser = await tool.execute({ op: 'video.request_budget', production_dir: 'production', video_id: 'teaser', planned: [],
    confirmed_in_chat: true }, { workingDir: path.dirname(root), state: {} } as any);
  expect(JSON.parse(teaser.content as string)).toMatchObject({ ok: true, covered: true });
  board(16);
  expect(await (await turn('t1'))([])).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'confirmation_required' });
});

// The limits are the host's (60 seconds, 15 shots), from the board's own frames and fps, so a
// video the user asked to be long or busy stops however the Agent splits it.
it('goes ahead up to 60 seconds and 15 shots and stops just past either', async () => {
  let task = 0;
  // Each board in a conversation of its own, so no earlier approval makes it a known video.
  const at = async (shots: number, frames: number, fps: number | null = 24) => {
    fs.rmSync(path.join(root, 'videos'), { recursive: true, force: true });
    board(shots, { frames, fps });
    return (await turn('t1', `video-gate-${++task}`))([]);
  };
  expect(await at(15, 96)).toMatchObject({ ok: true, covered: true }); // 15 shots, 60 s
  expect(await at(2, 720)).toMatchObject({ ok: true, covered: true }); // 60 s
  expect(await at(16, 24)).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'confirmation_required' }); // 16 s
  expect(await at(2, 721)).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'confirmation_required' }); // 60.04 s
  // A board whose length cannot be told is not taken as short.
  expect(await at(2, 24, null)).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'confirmation_required' });
});

it('waits for the user who asked to see the storyboard first, even for a short or delivered video', async () => {
  board(2);
  const asked = await turn('t1');
  expect(await asked([], { user_review: true })).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'review_requested' });
  expect(await executable('t1')).toBe(false);
  // Their confirmation in the next turn lets production go ahead.
  const confirmed = await turn('t2');
  expect(await confirmed([], { confirmed_in_chat: true })).toMatchObject({ ok: true, covered: true });
  expect(await executable('t2')).toBe(true);
  // A change to a delivered video waits too when they ask to see it first.
  delivered('main');
  board(2, { number: 2 });
  const change = await turn('t3');
  expect(await change([], { user_review: true })).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'review_requested' });
  expect(await executable('t3')).toBe(false);
  expect(await change([], { user_review: true, confirmed_in_chat: true })).toMatchObject({ ok: true, covered: true });
  expect(await (await turn('t4'))([], { user_review: 'yes' })).toMatchObject({ errorCode: 'E_USER_REVIEW' });
});

it('keeps a newer storyboard request when an automatic decision finishes late', async () => {
  const target = board(2);
  const budget = await import('../../../../src/main/features/video_production_budget');
  const pending = await budget.prepareAutoReview(target);
  expect(pending).toBeDefined();
  const request = await turn('t1');
  expect(await request([], { user_review: true })).toMatchObject({ reason: 'review_requested' });
  expect(await budget.bindUnpricedReview({ ...key, turnId: 't1' }, pending!, [])).toBe(false);
  expect(await executable('t1')).toBe(false);
  expect(await budget.awaitsStoryboard(target)).toBe(true);
  expect(await (await turn('t2'))([], { confirmed_in_chat: true })).toMatchObject({ ok: true, covered: true });
  expect(await executable('t2')).toBe(true);
});


it('keeps a storyboard decision separate from permission to repeat or start paid work', async () => {
  const target = board(2);
  expect(await (await turn('local'))([])).toMatchObject({ ok: true, covered: true });
  const b = await host();
  for (const kind of ['image', 'video', 'music', 'narration']) expect(await executable('local', kind)).toBe(false);
  await b.holdForUserReview(target);
  expect(await b.productionBlock({ ...target, turnId: 'local' })).toBe('confirmation_required');
  expect(await b.awaitsStoryboard(target)).toBe(true);
  expect(await b.updateCanvasReview(target, 'approve')).toBe(true);
  expect(await b.awaitsStoryboard(target)).toBe(false);
  expect(await executable('local', 'video')).toBe(false);
});

it('holds both render and delivery, including an unnamed delivery, until the requested review', async () => {
  board(2);
  expect(await (await turn('initial'))([], { user_review: true })).toMatchObject({ reason: 'review_requested' });
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  const tool = createVideoTimelineTool({ userId: key.userId, cid: key.scope, agentId: '79df9cc89f5f', turnId: 'other' }, {} as any);
  for (const request of [{ op: 'video.render', video_id: 'main' }, { op: 'video.ship', video_id: 'main' }, { op: 'video.ship' }]) {
    const out = await tool.execute({ ...request, production_dir: 'production' }, { workingDir: path.dirname(root), state: {} } as any);
    expect(JSON.parse(out.content as string)).toMatchObject({ ok: false, errorCode: 'E_STORYBOARD_REQUIRED' });
  }
  expect(fs.existsSync(path.join(root, 'versions.json'))).toBe(false);
});

it('keeps independent storyboard holds and rejects stale canvas decisions', async () => {
  const first = board(1);
  const second = board(1, { video: 'other' });
  const b = await host();
  await b.holdForUserReview(first);
  await b.holdForUserReview(second);
  board(2, { number: 2 });
  expect(await b.updateCanvasReview(first, 'approve')).toBe(false);
  expect(await b.awaitsStoryboard(first)).toBe(true);
  expect(await b.updateCanvasReview(second, 'approve')).toBe(true);
  expect(await b.awaitsStoryboard(first)).toBe(true);
  expect(await b.awaitsStoryboard(second)).toBe(false);
});
