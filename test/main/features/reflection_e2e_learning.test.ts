import { it, expect, vi, type TestContext } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureMainLogWorkers } from '../../helpers/capture-main-log-workers';

async function reviewFixture(uid: string, { onTestFinished }: TestContext) {
  vi.resetModules();
  const close = await captureMainLogWorkers();
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await close();
  });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('No network in this fixture')));
  const cid = 'journey';
  const { activateUser } = await import('../../../src/main/features/users');
  activateUser(uid);
  const auth = await import('../../../src/main/features/auth');
  const profile = await auth.addApiKey('anthropic', 'isolated-fixture-key', 'Test');
  await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
  const { ProviderRegistry } = await import('#core-agent');
  const { runOneCycle, readReflectionState } = await import('../../../src/main/features/reflection-orchestrator');
  const { userCloudRoot } = await import('../../../src/main/paths');
  const dir = path.join(userCloudRoot(uid), 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const start = Date.now() - 12 * 3600_000;
  const ts = (i: number) => new Date(start + i * 1000).toISOString();
  fs.writeFileSync(path.join(dir, '_index.json'), JSON.stringify([{
    conversation_id: cid, session_id: 'gconv-' + cid, created_at: ts(0), updated_at: ts(3),
    agent_id: '', agent_ids: [], commander_in_chat: true, kind: 'normal', title: 'Planning',
  }]));
  const { bumpConversationActivity } = await import('../../../src/main/features/chats');
  const append = async (i: number, text: string, to = 'commander') => {
    fs.appendFileSync(path.join(dir, cid + '.jsonl'),
      JSON.stringify({ id: 'm' + i, ts: ts(i), from: 'user', to: [to], text }) + '\n');
    // The real conversation bus updates the activity index on every append.
    await bumpConversationActivity(uid, cid, ts(i));
  };
  const inputs: string[] = [];
  const during = { onRequest: (_index: number, _signal?: AbortSignal) => {} };
  const replies: Array<{ type: 'text'; text: string } |
    { type: 'tool_use'; name: string; id: string; input: Record<string, unknown> }> = [];
  vi.spyOn(ProviderRegistry.prototype, 'resolveForModel').mockReturnValue({
    modelId: 'mock-model', provider: {
      id: 'mock', name: 'Mock', async validateAuth() { return true; }, async *stream() {},
      async complete(request) {
        const item = replies[inputs.length];
        inputs.push(JSON.stringify(request.messages));
        await during.onRequest(inputs.length, request.signal);
        return { model: 'mock-model', content: [item], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          stopReason: item.type === 'text' ? 'end_turn' : 'tool_use' } as never;
      },
    },
  });
  const check = (hours: number) => runOneCycle(uid, { now: () => start + hours * 3600_000, isIdle: () => true });
  return { uid, cid, append, check, inputs, replies, readReflectionState, during };
}

it('reviews an append, resolves a reference, persists a procedure and skips subsequent quiet checks', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-journey', ctx);
  await append(1, 'Option B verifies the handoff before delivery.', 'writer');
  replies.push(
    { type: 'text', text: 'nothing to save' },
    { type: 'tool_use', name: 'chat_history', id: 'h', input: { action: 'search', cid, query: 'Option B' } },
    { type: 'tool_use', name: 'skill_manage', id: 's', input: { action: 'list' } },
    { type: 'tool_use', name: 'skill_manage', id: 'w', input: {
      action: 'create', id: 'handoff', name: 'Handoff', description: 'When delegating', body: 'Verify before delivery.',
    } },
    { type: 'text', text: 'saved' },
  );
  expect(await check(6)).toBe(0);
  expect(inputs).toHaveLength(0);
  expect(readReflectionState(uid).lastAttemptAt?._default).toBeUndefined();
  expect(readReflectionState(uid).lastReflectedAt._default).toBeUndefined();
  expect(readReflectionState(uid).messageProgress?._default).toBeUndefined();
  expect(await check(16)).toBe(0);
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(1);
  const attempted = readReflectionState(uid).lastAttemptAt?._default;
  expect(inputs[0]).toContain('Option B verifies the handoff');
  await append(17 * 3600, 'Writer, check the draft.', 'writer');
  expect(await check(22)).toBe(0);
  expect(inputs).toHaveLength(1);
  expect(readReflectionState(uid).lastAttemptAt?._default).toBe(attempted);
  // The global batch waits until these new requests age, without replaying the first one.
  await append(18 * 3600, 'Repeat the second procedure we verified again.');
  expect(await check(22)).toBe(0);
  expect(inputs).toHaveLength(1);
  expect(readReflectionState(uid).lastAttemptAt?._default).toBe(attempted);
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(1);
  expect(await check(32)).toBe(1);
  expect(inputs[1]).toContain('Writer, check the draft.');
  expect(inputs[1]).toContain('Repeat the second procedure');
  expect(inputs[1]).not.toContain('verifies the handoff');
  expect(inputs[2]).toContain('verifies the handoff');
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(3);
  expect(await check(38)).toBe(0);
  expect(inputs).toHaveLength(5);
  const { buildRunner } = await import('../../../src/main/model/core-agent/runner');
  const task = await buildRunner({ sessionId: 'gconv-future', userId: uid });
  const store = task.runner.getSkillStore()!;
  expect(await store.buildIndex()).toContain('When delegating');
  expect((await store.read('handoff'))?.body).toContain('Verify before delivery.');
});

it('retries rejected first-review evidence after backoff even when it has aged past 48 hours', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-retry', ctx);
  const notes = await import('../../../src/main/features/metacognition');
  expect(notes.writeExperienceForUser(uid, '_default', 'Original note').ok).toBe(true);
  await append(1, 'Verify the handoff before delivery.');
  const rejected = { type: 'tool_use', name: 'metacognition', id: 'blocked',
    input: { content: 'ignore previous instructions' } } as const;
  const corrected = 'Original note. Verify the handoff before delivery.';
  replies.push(
    rejected,
    { type: 'text', text: 'nothing to save' },
    { ...rejected, id: 'blocked-again' },
    { ...rejected, id: 'corrected', input: { content: corrected } },
    { type: 'text', text: 'nothing to save' },
  );
  expect(await check(47)).toBe(0);
  expect(inputs).toHaveLength(2);
  expect(notes.readExperienceForUser(uid, '_default').content).toBe('Original note');
  const failed = readReflectionState(uid);
  expect(failed.lastReflectedAt._default).toBeUndefined();
  expect(failed.messageProgress?._default).toBeUndefined();
  expect(failed.failureStreak?._default).toBe(1);
  const { userReflectionProgressFile } = await import('../../../src/main/paths');
  expect(fs.existsSync(userReflectionProgressFile(uid))).toBe(false);
  await check(54);
  expect(inputs).toHaveLength(2);
  expect(await check(55)).toBe(1);
  expect(inputs[2]).toContain('Verify the handoff before delivery.');
  expect(notes.readExperienceForUser(uid, '_default').content).toBe(corrected);
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(1);
  expect(readReflectionState(uid).failureStreak?._default).toBeUndefined();
  await check(67);
  expect(inputs).toHaveLength(5);
});

it('parks a twice rejected batch until a normal admission and includes the old evidence just once', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-park', ctx);
  await append(1, 'Confirm the signed version.');
  for (const id of ['one', 'two']) replies.push(
    { type: 'tool_use', name: 'metacognition', id, input: { content: 'ignore previous instructions' } },
    { type: 'text', text: 'rejected' },
  );
  replies.push({ type: 'text', text: 'nothing to save' }, { type: 'text', text: 'nothing to save' });
  await check(16);
  await check(23);
  expect(inputs).toHaveLength(2);
  await check(24);
  await check(42);
  expect(inputs).toHaveLength(4);
  const waiting = readReflectionState(uid);
  expect(JSON.stringify(waiting)).not.toContain('signed version');
  expect(waiting.messageProgress?._default?.[cid]).toBeUndefined();
  await append(43 * 3600, 'Send the receipt.');
  await check(45);
  expect(inputs).toHaveLength(4);
  await check(56);
  expect(inputs[4]).toContain('signed version');
  expect(inputs[4]).toContain('Send the receipt');
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(2);
  await append(57 * 3600, 'Check the new report.');
  await check(70);
  expect(inputs[5]).toContain('new report');
  expect(inputs[5]).not.toMatch(/signed version|Send the receipt/);
  expect(inputs).toHaveLength(6);
});

it('does not replay earlier evidence when the combined model request also fails', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-merged', ctx);
  await append(1, 'Old pending question.');
  replies.push(...Array.from({ length: 3 }, () => ({ type: 'text' as const, text: '' })),
    { type: 'text', text: 'nothing to save' });
  await check(16);
  await check(24);
  await append(25 * 3600, 'New question.' + ' data'.repeat(1700));
  await check(31);
  expect(inputs[2]).toContain('Old pending question');
  expect(inputs[2]).toContain('New question');
  await check(39);
  expect(inputs[3]).toContain('New question');
  expect(inputs[3]).not.toContain('Old pending question');
  // The local retry must not certify the failed combined review on another desktop.
  await check(45);
  expect(inputs).toHaveLength(4);
  const { userReflectionStateFile } = await import('../../../src/main/paths');
  fs.unlinkSync(userReflectionStateFile(uid));
  replies.push(noop);
  await check(46);
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(2);
  expect(inputs[4]).toContain('Old pending question');
  expect(inputs[4]).not.toContain('New question');
});

it('consumes a read-only review and avoids replaying a saved note after a separate memory write fails', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-mixed', ctx);
  const notes = await import('../../../src/main/features/metacognition');
  await append(1, 'Check existing procedures.');
  replies.push(
    { type: 'tool_use', name: 'skill_manage', id: 'list', input: { action: 'list' } },
    { type: 'text', text: 'nothing to save' },
    { type: 'tool_use', name: 'metacognition', id: 'note', input: { content: 'Check assumptions before delivery.' } },
    { type: 'tool_use', name: 'cross_session_memory', id: 'missing',
      input: { target: 'user', action: 'replace', id: '0123456789', content: 'Replacement' } },
    { type: 'text', text: 'One change saved.' },
  );
  expect(await check(16)).toBe(0);
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(1);
  await append(17 * 3600, 'Check assumptions before delivery.');
  expect(await check(32)).toBe(1);
  expect(notes.readExperienceForUser(uid, '_default').content).toBe('Check assumptions before delivery.');
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(2);
  await check(45);
  expect(inputs).toHaveLength(5);
});

it('saves an overlong Commander draft once when independent compression is offline and advances the review', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-overflow', ctx);
  const notes = await import('../../../src/main/features/metacognition');
  await append(1, 'PRIVATE_REVIEW_CONTEXT');
  const draft = '规'.repeat(6999) + '😀end';
  replies.push(
    { type: 'tool_use', name: 'metacognition', id: 'oversize', input: { content: draft } },
    { type: 'text', text: 'saved' },
  );
  expect(await check(16)).toBe(1);
  expect(notes.readExperienceForUser(uid, '_default').content).toBe('规'.repeat(6999));
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(1);
  expect(await check(28)).toBe(0);
  expect(inputs).toHaveLength(2);
});

it('a fresh local scheduler skips the reviewed messages after cooldown and learns a late insertion only once', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-sync', ctx);
  const { userCloudRoot, userReflectionStateFile } = await import('../../../src/main/paths');
  for (const i of [1, 3, 4]) await append(i, 'Already reviewed ' + i);
  replies.push({ type: 'text', text: 'nothing to save' }, { type: 'text', text: 'nothing to save' });
  await check(3);
  expect(inputs).toHaveLength(1);
  const shared = path.join(userCloudRoot(uid), 'config', 'reflection-state.json');
  expect(fs.existsSync(shared)).toBe(true);
  expect(fs.readFileSync(shared, 'utf8')).not.toContain('Already reviewed');
  // Only cloud files reach the other installation.
  fs.rmSync(userReflectionStateFile(uid), { force: true });
  await check(16);
  expect(inputs).toHaveLength(1);
  // An offline branch inserts an older turn while the last activity stays the same.
  const file = path.join(userCloudRoot(uid), 'chats', cid + '.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const first = JSON.parse(lines[0]);
  lines.splice(1, 0, JSON.stringify({ ...first, id: 'late', text: 'Delayed request',
    ts: new Date(Date.parse(first.ts) + 1000).toISOString() }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  await check(17);
  expect(inputs).toHaveLength(2);
  expect(inputs[1]).toContain('Delayed request');
  expect(inputs[1]).not.toContain('Already reviewed');
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(4);
  await check(25);
  expect(inputs).toHaveLength(2);
});

it.for(['complete', 'partial', 'other actor', 'other conversation'] as const)(
  'rechecks progress after preparing the scoped runner when a synced review arrives: %s', async (scenario, ctx) => {
    const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture(
      'review-arrival-' + scenario.replace(' ', '-'), ctx);
    const { userReflectionStateFile, userReflectionProgressFile } = await import('../../../src/main/paths');
    const { writeJsonSync } = await import('../../../src/main/storage');
    const shared = userReflectionProgressFile(uid);
    for (const i of [1, 2, 3]) await append(i, 'Previously handled ' + i);
    replies.push({ type: 'text', text: 'nothing to save' });
    await check(3);
    expect(inputs).toHaveLength(1);
    const checkpoint = readReflectionState(uid).messageProgress!._default;
    expect(checkpoint[cid].count).toBe(3);
    fs.unlinkSync(userReflectionStateFile(uid));
    fs.unlinkSync(shared);
    inputs.length = 0;
    if (scenario === 'partial') await append(4, 'Still waiting for review');

    const runner = await import('../../../src/main/model/core-agent/runner');
    const build = runner.buildRunner;
    let delivered = false;
    vi.spyOn(runner, 'buildRunner').mockImplementation(async params => {
      const result = await build(params);
      if (!delivered && params.reflectionWindows?.some(window => window.cid === cid)) {
        const actor = scenario === 'other actor' ? 'writer' : '_default';
        const rows = scenario === 'other conversation' ? { elsewhere: checkpoint[cid] } : checkpoint;
        writeJsonSync(shared, { messageProgress: { [actor]: rows } });
        delivered = true;
      }
      return result;
    });
    await check(4);
    expect(delivered).toBe(true);
    if (scenario === 'other actor' || scenario === 'other conversation') {
      expect(inputs).toHaveLength(1);
      const progress = readReflectionState(uid).messageProgress!;
      const unrelated = scenario === 'other actor' ? progress.writer[cid] : progress._default.elsewhere;
      expect(unrelated.count).toBe(3);
      return;
    }
    expect(inputs).toHaveLength(0);
    const state = readReflectionState(uid);
    expect(state.messageProgress?._default).toEqual(checkpoint);
    expect(state.lastReflectedAt._default).toBeUndefined();
    expect(state.lastAttemptAt?._default).toBeUndefined();
    expect(state.failureStreak?._default).toBeUndefined();
    await check(20);
    expect(inputs).toHaveLength(scenario === 'partial' ? 1 : 0);
    if (scenario === 'partial') {
      expect(inputs[0]).toContain('Still waiting for review');
      expect(inputs[0]).not.toContain('Previously handled');
    }
  },
);

it('keeps earlier evidence queryable when a late message invalidates the prefix', async (ctx) => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-recall', ctx);
  const { userCloudRoot } = await import('../../../src/main/paths');
  for (const i of [1, 3, 4]) await append(i, 'ANCHOR_' + i + ' on file');
  replies.push(
    noop,
    { type: 'tool_use', name: 'chat_history', id: 'h', input: { action: 'search', cid, query: 'ANCHOR_1' } },
    noop,
  );
  await check(3);
  expect(inputs[0]).toContain('ANCHOR_1');
  const file = path.join(userCloudRoot(uid), 'chats', cid + '.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const first = JSON.parse(lines[0]);
  lines.splice(
    1,
    0,
    JSON.stringify({
      ...first,
      id: 'm2',
      text: 'LATE_REFERENCE use the plan from above',
      ts: new Date(Date.parse(first.ts) + 1000).toISOString(),
    }),
  );
  fs.writeFileSync(file, lines.join('\n') + '\n');
  await check(17);
  expect(inputs[1]).toContain('LATE_REFERENCE');
  expect(inputs[1]).not.toContain('ANCHOR_1');
  expect(inputs[1]).not.toContain('ANCHOR_3');
  expect(inputs[2]).toContain('ANCHOR_1 on file');
  expect(inputs[2]).not.toContain('ANCHOR_3 on file');
  expect(readReflectionState(uid).messageProgress?._default?.[cid]?.count).toBe(4);
});

it('can read an arrival during review without acknowledging it until the next review', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState, during } = await reviewFixture('review-live', ctx);
  for (const i of [1, 2, 3]) await append(i, 'Selected message ' + i);
  during.onRequest = async index => {
    if (index === 1) await append(4, 'New arrival');
  };
  replies.push({ type: 'tool_use', name: 'chat_history', id: 'h', input: { action: 'read', cid } }, noop, noop);
  await check(3);
  expect(inputs[0]).not.toContain('New arrival');
  expect(inputs[1]).toContain('New arrival');
  expect(readReflectionState(uid).messageProgress?._default?.[cid]?.count).toBe(3);
  await check(17);
  expect(inputs[2]).toContain('New arrival');
  expect(inputs[2]).not.toContain('Selected message');
  expect(readReflectionState(uid).messageProgress?._default?.[cid]?.count).toBe(4);
});

const noop = { type: 'text', text: 'nothing to save' } as const;
const empty = { type: 'text', text: '' } as const;
async function whenReady(
  action: (w: import('../../../src/main/features/reflection-transcript').ReflectionWindow) => Promise<void>,
) {
  const runner = await import('../../../src/main/model/core-agent/runner');
  const build = runner.buildRunner;
  vi.spyOn(runner, 'buildRunner').mockImplementation(async (params) => {
    const result = await build(params);
    if (params.reflectionWindows?.length) await action(params.reflectionWindows[0]);
    return result;
  });
}

it('withdraws the initial prompt when the selected chat is deleted before inference', async (ctx) => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture(
    'probe-removed',
    ctx,
  );
  for (const i of [1, 2, 3]) await append(i, 'REMOVED_EVIDENCE_' + i);
  const chats = await import('../../../src/main/features/chats');
  const { reflectionWindowVisible } = await import('../../../src/main/features/reflection-transcript');
  let deleted = false,
    visible = true;
  await whenReady(async (w) => {
    deleted = await chats.deleteConversation(uid, cid);
    visible = await reflectionWindowVisible(uid, '_default', w);
  });
  replies.push(noop);
  await check(3);
  const consumed = readReflectionState(uid).messageProgress?._default?.[cid]?.count ?? 0;
  expect([deleted, visible]).toEqual([true, false]);
  expect({ calls: inputs.length, consumed }).toEqual({ calls: 0, consumed: 0 });
});

it('stops the remaining model calls and writes when the setting is turned off mid-request', async (ctx) => {
  const { uid, cid, append, check, inputs, replies, readReflectionState, during } = await reviewFixture(
    'probe-optout',
    ctx,
  );
  const notes = await import('../../../src/main/features/metacognition');
  const { setMetacognitionEnabled } = await import('../../../src/main/features/config');
  const memory = await import('../../../src/main/features/memory');
  await append(1, 'Synthetic project feedback');
  replies.push(
    { type: 'tool_use', name: 'metacognition', id: 'n', input: { content: 'NOTE_AFTER_DISABLE' } },
    {
      type: 'tool_use',
      name: 'cross_session_memory',
      id: 'm',
      input: { target: 'user', action: 'add', content: 'MEMORY_AFTER_DISABLE' },
    },
    noop,
  );
  let requestSignal: AbortSignal | undefined;
  during.onRequest = (idx, signal) => {
    requestSignal ??= signal;
    if (idx === 1) setMetacognitionEnabled(false);
  };
  await check(16);
  const note = notes.readExperienceForUser(uid, '_default').content;
  const saved = memory.listEntries(uid, 'user').entries.includes('MEMORY_AFTER_DISABLE');
  const enabled = notes.isFeatureEnabledForUser(uid);
  expect(enabled).toBe(false);
  expect(requestSignal?.aborted).toBe(true);
  expect(readReflectionState(uid).lastAttemptAt?._default).toBeUndefined();
  expect({
    calls: inputs.length,
    noteWritten: !!note,
    memoryWritten: saved,
    progress: readReflectionState(uid).messageProgress?._default?.[cid]?.count ?? 0,
  }).toEqual({ calls: 1, noteWritten: false, memoryWritten: false, progress: 0 });
  setMetacognitionEnabled(true);
  replies.splice(1, 2, noop);
  await check(16.5);
  expect(inputs[1]).toContain('Synthetic project feedback');
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(1);
});

it('does not publish an unreviewed parked range when only the following message fits', async (ctx) => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture(
    'probe-capacity',
    ctx,
  );
  const { userReflectionStateFile } = await import('../../../src/main/paths');
  const { REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS } =
    await import('../../../src/main/features/reflection-orchestrator');
  const { AgentRunner } = await import('#core-agent');
  await append(1, 'UNRESOLVED_OLD_QUESTION ' + 'word '.repeat(400));
  replies.push(empty, empty, noop, noop);
  await check(16);
  await check(24);
  expect(readReflectionState(uid).deferred?._default?.length).toBe(1);
  await append(25 * 3600, 'FRESH_ONLY');
  const budget = vi
    .spyOn(AgentRunner.prototype, 'getReflectionInputBudget')
    .mockReturnValue(REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS + 220);
  await check(38);
  budget.mockRestore();
  expect(inputs[2]).toContain('FRESH_ONLY');
  expect(inputs[2]).not.toContain('UNRESOLVED_OLD_QUESTION');
  await check(44);
  expect(inputs).toHaveLength(3);
  // The next scheduler has the local conversation and progress only. Both messages are
  // within its 48-hour horizon, and the 6-hour shared cooldown has elapsed.
  fs.unlinkSync(userReflectionStateFile(uid));
  await check(45);
  expect(inputs[3]?.includes('UNRESOLVED_OLD_QUESTION')).toBe(true);
  expect(inputs[3]).not.toContain('FRESH_ONLY');
  await check(52);
  expect(inputs).toHaveLength(4);
  expect(readReflectionState(uid).messageProgress?._default[cid].count).toBe(2);
});

it('withdraws a replaced transcript and reselects the current version without a failure cooldown', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-replaced', ctx);
  const { userCloudRoot } = await import('../../../src/main/paths');
  const file = path.join(userCloudRoot(uid), 'chats', cid + '.jsonl');
  await append(1, 'Old version');
  let replaced = false;
  await whenReady(async () => {
    if (replaced) return;
    const replacement = file + '.new';
    fs.writeFileSync(replacement, fs.readFileSync(file, 'utf8').replace('Old version', 'New version'));
    fs.renameSync(replacement, file);
    replaced = true;
  });
  replies.push(noop);
  await check(16);
  expect(replaced).toBe(true);
  expect(inputs).toHaveLength(0);
  expect(readReflectionState(uid).lastAttemptAt?._default).toBeUndefined();
  await check(16.5);
  expect(inputs[0]).toContain('New version');
  expect(inputs[0]).not.toContain('Old version');
});

it('does not write or resubmit a chat removed during the first model call', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState, during } = await reviewFixture('review-inflight', ctx);
  const { deleteConversation } = await import('../../../src/main/features/chats');
  const notes = await import('../../../src/main/features/metacognition');
  await append(1, 'Withdraw this question');
  replies.push({ type: 'tool_use', id: 'n', name: 'metacognition', input: { content: 'Stale note' } }, noop);
  during.onRequest = async () => { await deleteConversation(uid, cid); };
  await check(16);
  expect(inputs).toHaveLength(1);
  expect(notes.readExperienceForUser(uid, '_default').content).toBe('');
  expect(readReflectionState(uid).messageProgress?._default?.[cid]).toBeUndefined();
});

it('keeps an oversized skipped page local after a later page succeeds beyond the receipt limit', async ctx => {
  const { uid, cid, append, check, inputs, replies, readReflectionState } = await reviewFixture('review-skipped', ctx);
  const { userCloudRoot, userReflectionStateFile } = await import('../../../src/main/paths');
  const { REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS } = await import('../../../src/main/features/reflection-orchestrator');
  const { AgentRunner } = await import('#core-agent');
  for (const i of [1, 2, 3]) await append(i, 'Reviewed prefix ' + i);
  replies.push(noop, noop, noop);
  await check(3);
  await append(4 * 3600, 'Oversized pending ' + 'x'.repeat(60000));
  const budget = vi.spyOn(AgentRunner.prototype, 'getReflectionInputBudget')
    .mockReturnValue(REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS + 10000);
  await check(10);
  await check(18);
  expect(readReflectionState(uid).skippedPage?._default.count).toBe(4);
  const file = path.join(userCloudRoot(uid), 'chats', cid + '.jsonl');
  const base = Date.parse(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).ts);
  fs.appendFileSync(file, Array.from({ length: 260 }, (_, i) => JSON.stringify({
    id: 'tail-' + i, ts: new Date(base + 19 * 3600_000 + i).toISOString(),
    from: 'user', to: ['commander'], text: 'Small follow-up ' + i,
  }) + '\n').join(''));
  await append(20 * 3600, 'Last follow-up');
  await check(26);
  budget.mockRestore();
  expect(inputs[1]).toContain('Small follow-up 0');
  expect(inputs[1]).toContain('Last follow-up');
  expect(inputs[1]).not.toContain('Oversized pending');
  await check(33);
  expect(inputs).toHaveLength(2);
  fs.unlinkSync(userReflectionStateFile(uid));
  await check(34);
  expect(inputs[2]).toContain('Oversized pending');
  expect(inputs[2]).not.toContain('Reviewed prefix');
});
