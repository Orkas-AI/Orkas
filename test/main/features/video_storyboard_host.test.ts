import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false }, ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));

const uid = 'uPlateDesktop';
const videoStudio = '79df9cc89f5f';
const skill = path.resolve(__dirname, '../../../resources/builtin/marketplace/agents', videoStudio, 'skills/video-studio');
const direction = createRequire(import.meta.url)(path.join(skill, 'scripts/direction.js'));
let home: string, root: string;

async function run(request: object) {
  fs.writeFileSync(path.join(root, 'request.json'), JSON.stringify(request));
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(home);
  try { return await direction({ args: ['--input', 'film/request.json', '--video', 'main'] }); }
  finally { cwd.mockRestore(); }
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-plate-'));
  root = path.join(home, 'film');
  fs.mkdirSync(path.join(root, 'videos/main'), { recursive: true });
  vi.stubEnv('ORKAS_WORKSPACE_ROOT', home);
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(uid);
}, 60_000);
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

// Local rendering needs no approval of its own, so a plate made for an approved shot renders at once
// and again in a later turn. It must not become a project of its own or a right to spend.
it('renders a local 3D plate without another confirmation and grants it no paid work', async () => {
  const canvas = await import('../../../src/main/features/video_canvas');
  const budget = await import('../../../src/main/features/video_production_budget');
  const { readDirectionSnapshot } = await import('../../../src/main/features/video_shot_plan');
  const key = { userId: uid, scope: 'scope1', video: 'main', root };
  const shots = [
    { id: 'can', action: 'Rotate', frames: 48, scene3d: { primitive: 'can', long_edge: 320 } },
    { id: 'open', action: 'Sail', frames: 1500, need: 'motion' },
  ];
  const plan = await run({ op: 'plan', output: 'video', scope: 'sequence', title: 'Port', fps: 24, aspect: '16:9',
    production: { video: 'auto', limit: 13 }, shots });
  expect(await canvas.importStoryboardTimeline(uid, root, 'main', plan.timeline_path, plan.base_revision)).toMatchObject({ ok: true });
  // A new video over 60 seconds waits for the user. This is the refusal the plate must not meet.
  expect(await budget.productionBlock({ ...key, turnId: 'create' })).toBe('confirmation_required');
  const review = await budget.prepareChatReview(key);
  expect(await budget.bindUnpricedReview({ ...key, turnId: 'create' }, review!, [])).toBe(true);
  const approval = await run({ op: 'approve', base: plan.revision });
  const plate = await run({ op: 'stage3d', base: approval.revision, shot: 'can' });
  expect(plate).toMatchObject({ ok: true, next: 'three' });

  const ready = { ...key, video: plate.video_id as string };
  for (const turnId of ['create', 'later']) {
    expect(await budget.productionBlock({ ...ready, turnId })).toBeUndefined();
    for (const kind of [undefined, 'image', 'video', 'music']) {
      expect(await budget.reviewForExecution({ ...ready, turnId, kind })).toBeUndefined();
    }
  }
  expect(await readDirectionSnapshot(root, plate.video_id)).toBeUndefined();
}, 60_000);
