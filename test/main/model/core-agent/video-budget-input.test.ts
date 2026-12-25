import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
const quote = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/main/features/video_production_services', async original => ({
  ...await original<typeof import('../../../../src/main/features/video_production_services')>(),
  checkVideoProductionServices: quote,
  configuredProductionRoute: () => ({ id: 'fixture-provider', parameters: 'configured parameters' }),
}));

const key = { userId: 'video-budget-input', scope: 'video-plan' };
let home: string;
let previous: string | undefined;
let root: string;
let tool: ReturnType<typeof import('../../../../src/main/model/core-agent/video-timeline-tool').createVideoTimelineTool>;

beforeEach(async () => {
  previous = process.env.ORKAS_WORKSPACE_ROOT;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-plan-'));
  process.env.ORKAS_WORKSPACE_ROOT = home;
  home = fs.realpathSync(home);
  root = path.join(home, 'workspace', 'production');
  fs.mkdirSync(root, { recursive: true });
  quote.mockReset().mockResolvedValue({
    sufficient: true, external_billing_estimate_available: false,
    externally_billed_segment_ids: ['planned-1-1'], unavailable_segment_ids: [], segments: [],
  });
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(key.userId);
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(key.userId, path.dirname(root));
  const { userMarketplaceAgentDir } = await import('../../../../src/main/paths');
  const agent = userMarketplaceAgentDir(key.userId, '79df9cc89f5f');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(path.join(agent, 'agent.json'), JSON.stringify({ version: '2.0.150', video_studio_contract: 4 }));
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  tool = createVideoTimelineTool({ userId: key.userId, cid: key.scope, agentId: '79df9cc89f5f', turnId: 'turn' } as any, {} as any);
});
afterEach(() => {
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(home, { recursive: true, force: true });
});

async function timeline(label = 'Demo', restrictions = {}) {
  const { adoptDesktopTimeline } = await import('../../../../src/main/features/video_canvas');
  const dir = path.join(root, 'videos', 'main');
  fs.mkdirSync(dir, { recursive: true });
  // The Agent writes the cut itself. The host verifies and records it where it is.
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    schema_version: 4, id: 'main', label,
    canvas: { width: 360, height: 640, fps: 30 },
    scenes: [{ id: 'intro', duration: 5, design: { need: 'motion' } }],
  }));
  const saved = await adoptDesktopTimeline(key.userId, root, 'main', restrictions);
  if (!saved.ok || !saved.revision) throw new Error(JSON.stringify(saved));
  return { ...key, root, video: 'main', revision: saved.revision };
}

async function request(planned: unknown, extra = {}, selected = tool) {
  const result = await selected.execute({ op: 'video.request_budget', production_dir: 'production', video_id: 'main', planned, ...extra },
    { workingDir: path.dirname(root), state: {} } as any);
  return JSON.parse(result.content as string);
}
const image = { kind: 'image', shot: 'intro' };
const budget = () => import('../../../../src/main/features/video_production_budget');

it('rejects an invalid item anywhere before pricing a partial timeline', async () => {
  const target = await timeline();
  const host = await budget();
  for (const kind of ['image', 'video', 'avatar', 'music', 'narration']) {
    const result = await request([{ kind: 'image' }, { kind, duration: 8, count: 21 }]);
    expect(result).toMatchObject({ errorCode: 'E_BUDGET_PLAN', message: expect.stringContaining('planned[1].count') });
    expect(result.message).toContain('20');
    expect(result.budget_request).toBeUndefined();
    expect(await host.reviewForExecution({ ...target, turnId: 'turn' })).toBeUndefined();
  }
  for (const count of [-1, 0, 1.5, '3', null]) {
    expect(await request([{ ...image, count }])).toMatchObject({ errorCode: 'E_BUDGET_PLAN' });
  }
  expect(quote).not.toHaveBeenCalled();
  expect(await host.reviewForExecution({ ...target, turnId: 'turn' })).toBeUndefined();
  const schema = tool.inputSchema as any;
  expect(schema.properties.planned.items.properties.count.maximum).toBe(20);
  expect(await request([{ ...image, count: 20 }])).toMatchObject({
    errorCode: 'E_BUDGET_REQUIRED', requires_user_decision: true, billed_to_own_key: true, external_billing_estimate_available: false,
  });
  expect(quote.mock.calls[0][0]).toHaveLength(20);
});

it('rejects unsupported parameters before authorizing the provider', async () => {
  const target = await timeline();
  quote.mockRejectedValueOnce({ videoParameters: { reason: 'Unsupported video length.' } });
  expect(await request([{ kind: 'video', shot: 'intro', duration: 8 }])).toMatchObject({ errorCode: 'E_VIDEO_PARAMETERS_INVALID' });
  expect(await (await budget()).reviewForExecution({ ...target, turnId: 'turn' })).toBeUndefined();
  expect(await (await budget()).reviewForExecution({ ...target, turnId: 'turn', kind: 'video' })).toBeUndefined();
});

it('rejects a disabled video before checking availability and retains local image planning', async () => {
  const target = await timeline('Demo', { video: 'off' });
  expect(await request([{ kind: 'video', shot: 'intro', duration: 8 }])).toMatchObject({ errorCode: 'E_VIDEO_DISABLED' });
  expect(quote).not.toHaveBeenCalled();
  expect(await (await budget()).reviewForExecution({ ...target, turnId: 'turn' })).toBeUndefined();
  expect(await request([image])).toMatchObject({ errorCode: 'E_BUDGET_REQUIRED', outcome: 'need_user', billed_to_own_key: true });
  expect(quote).toHaveBeenCalledTimes(1);
});

it('identifies missing timelines and shots without exposing paths, and a chat confirmation never prices them', async () => {
  const missing = await request([image]);
  expect(missing).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'storyboard_missing' });
  expect(missing.message).not.toContain(home);
  await timeline();
  expect(await request([{ kind: 'image' }])).toMatchObject({ errorCode: 'E_SHOT_PLAN', message: expect.stringContaining('planned[0].shot') });
  expect(await request([{ kind: 'image', shot: 'other' }], { confirmed_in_chat: true })).toMatchObject({ errorCode: 'E_SHOT_PLAN' });
  expect(quote).not.toHaveBeenCalled();
  expect(await request([image], { confirmed_in_chat: true })).toMatchObject({
    errorCode: 'E_BUDGET_REQUIRED', requires_user_decision: true, billed_to_own_key: true, external_billing_estimate_available: false,
  });
});

it('rejects a quote if the desktop timeline changes during pricing', async () => {
  const target = await timeline();
  quote.mockImplementationOnce(async () => {
    await timeline('Revised');
    return { sufficient: true, external_billing_estimate_available: false, externally_billed_segment_ids: ['planned-1-1'],
      unavailable_segment_ids: [], segments: [] };
  });
  expect(await request([image])).toMatchObject({ errorCode: 'E_STORYBOARD_REQUIRED', reason: 'review_changed' });
  expect(quote).toHaveBeenCalledTimes(1);
  expect(await (await budget()).reviewForExecution({ ...target, turnId: 'turn' })).toBeUndefined();
});

it('requires an explicit video for pricing, even when only one cut exists', async () => {
  await timeline();
  expect(await request([image], { video_id: undefined })).toMatchObject({ errorCode: 'E_VIDEO_ID', message: expect.stringContaining('video_id') });
  expect(quote).not.toHaveBeenCalled();
});

async function laterTurn(turnId: string, text: string, id?: string) {
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  return createVideoTimelineTool({
    userId: key.userId, cid: key.scope, agentId: '79df9cc89f5f', turnId, currentUserMessage: { text, ...(id ? { videoQuoteReply: { text, id } } : {}) },
  } as any, {} as any);
}

it('separates the board decision from the provider offer and rejects unconfirmed sends', async () => {
  const target = await timeline();
  const proposal = await request([image], { confirmed_in_chat: true });
  const host = await budget();
  expect(proposal).toMatchObject({ outcome: 'need_user', configured_quote: expect.any(String) });
  expect(await host.configuredQuoteForForm({ ...key, id: proposal.configured_quote, turnId: 'turn' })).toEqual({
    id: proposal.configured_quote, items: [{ kind: 'image', count: 1 }],
  });
  expect(await host.configuredQuoteForGeneration({ ...target, turnId: 'later' })).toBeUndefined();
  const offered = { ...key, id: proposal.configured_quote, formMessageId: 'form-1' };
  expect(await host.answerConfiguredQuote({ ...offered, scope: 'another-task', accepted: true })).toBe(false);
  expect(await host.answerConfiguredQuote({ ...offered, accepted: true })).toBe(true);
  expect(await host.answerConfiguredQuote({ ...offered, accepted: true })).toBe(true);
  expect(await host.answerConfiguredQuote({ ...offered, accepted: false })).toBe(false);
  expect(await host.configuredQuoteForGeneration({ ...target, turnId: 'turn' })).toBeUndefined();
  expect(await host.configuredQuoteForGeneration({ ...target, turnId: 'later' })).toMatchObject({
    id: proposal.configured_quote, revision: target.revision,
  });
  const consume = {
    ...target, turnId: 'later', quoteId: proposal.configured_quote, kind: 'image' as const, shot: 'main/intro',
    route: 'fixture-provider', parameters: 'configured parameters',
  };
  expect(await host.reserveConfiguredGeneration({ ...consume, fingerprint: 'c'.repeat(64), route: 'other-provider' }))
    .toMatchObject({ status: 'uncovered' });
  const simultaneous = await Promise.all([
    host.reserveConfiguredGeneration({ ...consume, fingerprint: 'a'.repeat(64) }),
    host.reserveConfiguredGeneration({ ...consume, fingerprint: 'b'.repeat(64) }),
  ]);
  expect(simultaneous.map(x => x.status).sort()).toEqual(['reserved', 'uncovered']);
  expect(await host.configuredQuoteForGeneration({ ...target, turnId: 'other-turn' })).toBeUndefined();
});

it('cannot use an obsolete offer, and recognizes a direct reply only on a later user turn', async () => {
  const original = await timeline();
  const { configured_quote: id } = await request([image]);
  const confirm = { price_answer: 'confirm' };
  expect(await request([], confirm, await laterTurn('turn', 'Confirm', id))).toMatchObject({ errorCode: 'E_PRICE_ANSWER' });
  expect(await request([], confirm, await laterTurn('later', 'Look at it again', id))).toMatchObject({ errorCode: 'E_PRICE_ANSWER' });
  expect(await request([], confirm, await laterTurn('later', 'Confirm'))).toMatchObject({ errorCode: 'E_PRICE_ANSWER' });
  expect(await request([], confirm, await laterTurn('later', 'Confirm', 'unrelated-card'))).toMatchObject({ errorCode: 'E_PRICE_ANSWER' });
  expect(await request([], confirm, await laterTurn('later', 'Yes, go ahead at that price.', id))).toMatchObject({ covered: true });
  expect(await (await budget()).configuredQuoteForGeneration({ ...original, turnId: 'later' })).toMatchObject({ id });
  await timeline('Changed cut');
  expect(await (await budget()).configuredQuoteForGeneration({ ...original, turnId: 'later' })).toBeUndefined();
  expect(await (await budget()).answerConfiguredQuote({ ...key, id, formMessageId: 'stale', accepted: true })).toBe(false);
});

it('keeps an audio-only plan local to its cut and turn', async () => {
  const target = await timeline();
  expect(await request([{ kind: 'narration', duration: 999 }])).toMatchObject({ errorCode: 'E_BUDGET_PLAN' });
  expect(await request([{ kind: 'narration', duration: 7 }])).toMatchObject({ covered: true });
  expect(quote).not.toHaveBeenCalled();
  expect(await (await budget()).hasConfiguredNarration({ ...target, turnId: 'turn' })).toBe(true);
  expect(await (await budget()).hasConfiguredNarration({ ...target, turnId: 'another-turn' })).toBe(false);
});
