import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Phase 1 (long-task-streaming-reliability): the model-stream idle watchdog is
// phase-aware. While the MODEL is actively streaming text (no tool in flight)
// it uses the SHORT `streamIdleTimeout` so a stream that started then went
// silent recovers fast. Provider waits and incomplete tool input use separate
// middle windows, while a TOOL execution uses the long `idleTimeout`-derived
// watchdog so downloads are not false-killed. Either way the turn must
// terminate cleanly (yield error/final + done and RETURN — no wedge), so the
// bus worker can run its finally and accept the next message.

const h = vi.hoisted(() => ({
  powerCallbacks: new Map<string, () => void>(),
  makeStream: null as null | (() => AsyncGenerator),
  buildError: null as Error | null,
  lastBuildRunnerParams: null as null | Record<string, unknown>,
  lastRunStreamParams: null as null | Record<string, unknown>,
  runStreamCalls: 0,
  sessionStoreCalls: [] as string[],
  providerId: 'mock-provider',
  failureTrackingScope: null as null | object,
  logEntries: [] as Array<{ level: string; message: string; data?: Record<string, unknown> }>,
}));

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({
    info: (message: string, data?: Record<string, unknown>) => h.logEntries.push({ level: 'info', message, data }),
    warn: (message: string, data?: Record<string, unknown>) => h.logEntries.push({ level: 'warn', message, data }),
    error: (message: string, data?: Record<string, unknown>) => h.logEntries.push({ level: 'error', message, data }),
  }),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  powerMonitor: { on: (event: string, callback: () => void) => h.powerCallbacks.set(event, callback) },
  BrowserWindow: vi.fn(),
  dialog: {},
  shell: {},
}));

// The runner's "provider stream" is whatever the current test installs in
// `h.makeStream` — read at runStream() call time, so no module reset is needed.
vi.mock('../../../../src/main/model/core-agent/runner', () => ({
  buildRunner: async (params: Record<string, unknown>) => {
    if (h.buildError) throw h.buildError;
    return ({
    runner: { runStream: (runParams: Record<string, unknown>) => {
      h.runStreamCalls += 1;
      h.lastBuildRunnerParams = params;
      h.lastRunStreamParams = runParams;
      return h.makeStream!();
    } },
    failureTrackingScope: h.failureTrackingScope ?? {},
    resolvedSystemPrompt: 'sys',
    entryId: 'e1',
    profileId: 'p1',
    providerId: h.providerId,
    modelId: 'mock-model',
    toolDefs: [],
    skillDisplayNameById: new Map(),
    agentDisplayNameById: new Map(),
  }); },
}));

vi.mock('../../../../src/main/model/core-agent/session-store', () => ({
  getSession: async (id: string) => {
    h.sessionStoreCalls.push(`getSession:${id}`);
    return null;
  },
  getSessionForUser: async (userId: string, id: string) => {
    h.sessionStoreCalls.push(`getSessionForUser:${userId}:${id}`);
    return null;
  },
  evictEphemeralSession: (userId: string, id: string) => {
    h.sessionStoreCalls.push(`evictEphemeral:${userId}:${id}`);
  },
  // client.ts logs the session kind on every stream; without this export the
  // whole suite dies on an unmocked call rather than on anything it tests.
  sessionKindOf: (sessionId: string) => String(sessionId || '').split('-')[0] || '',
}));

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function completedEvent(text: string) {
  return {
    type: 'done',
    result: {
      text,
      content: text ? [{ type: 'text', text }] : [],
      meta: {
        durationMs: 1,
        model: 'mock-model',
        provider: 'mock-provider',
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: text ? 1 : 0, totalTokens: text ? 2 : 1 },
        toolLoops: 0,
        compactionCount: 0,
      },
    },
  };
}

let tmpDir: string;
let prevWs: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-client-stall-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  h.buildError = null;
  h.runStreamCalls = 0;
  h.sessionStoreCalls = [];
  h.lastRunStreamParams = null;
  h.logEntries = [];
  h.providerId = 'mock-provider';
  h.failureTrackingScope = null;
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  if (prevWs === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

type DrainedEvent = {
  type: string;
  text?: string;
  failureKind?: 'model' | 'config';
  failureCode?: string;
  failurePhase?: string;
  event?: { stream?: string; data?: Record<string, unknown> };
};

it.each(['answer', 'reasoning-only', 'missing-terminal'] as const)(
  'retains %s outcome evidence through the real bounded log redactor', async (shape) => {
    const { redact } = await vi.importActual<typeof import('../../../../src/main/logger')>(
      '../../../../src/main/logger',
    );
    h.makeStream = async function* () {
      const report = h.lastBuildRunnerParams!.onRequestFailure as (failure: unknown) => void;
      report({ phase: 'after_response', code: 'unknown', httpStatus: 503, elapsedMs: 5,
        aborted: false, source: 'http', lastEvent: 'none', requestSequence: 1 });
      // More than a round's retained evidence must not hide the last response.
      for (let i = 0; i < 40; i++) yield { type: 'provider_call', durationMs: 1,
        outcome: 'completed', model: 'fixture', output: {
          terminalSeen: true, stopReason: 'tool_use', textChars: 0, thinkingChars: 3, toolCalls: 1,
        } };
      if (shape !== 'missing-terminal') {
        yield { type: 'provider_call', durationMs: 1, outcome: 'completed', model: 'fixture',
          output: { terminalSeen: true, stopReason: 'end_turn', textChars: shape === 'answer' ? 6 : 0,
            thinkingChars: shape === 'answer' ? 0 : 20, toolCalls: 0 } };
        yield completedEvent(shape === 'answer' ? 'answer' : '');
      }
    };
    const { events } = await drain({ cid: 'private-conversation-fixture', turnId: 'fixture-turn',
      message: 'PRIVATE_USER_TEXT', systemPrompt: 'PRIVATE_SYSTEM_TEXT' });
    expect(events.filter(e => e.type === 'final').map(e => e.text)).toEqual(shape === 'answer' ? ['answer'] : []);
    if (shape !== 'answer') expect(events.find(e => e.type === 'error')).toMatchObject({ failureCode: 'empty_response' });
    for (const message of ['model turn stream drained', 'model turn finish']) {
      const entry = h.logEntries.find(e => e.message === message)!;
      // Match the transport's array/depth/node budget, not just the pre-log object.
      const [, data] = redact([message, entry.data]) as [string, any];
      expect(data.session_kind).toBe('gconv');
      expect(data.turn_id).toBeTruthy();
      expect(data.has_error).toBe(shape !== 'answer');
      expect(data.final_chars).toBe(shape === 'answer' ? 6 : 0);
      expect(data.diagnostics.providerRequestFailures).toMatchObject({
        provider_request_failure_count: 1, provider_last_failure_http_status: 503,
      });
      const beforeHostDone = message === 'model turn stream drained';
      expect(data.diagnostics.terminal_output).toMatchObject({ version: 1,
        output_kind: shape === 'answer' ? 'text' : shape === 'reasoning-only' ? 'reasoning_only'
          : beforeHostDone ? 'tool_calls' : 'unknown',
      });
      if (shape === 'missing-terminal') {
        expect(data.diagnostics.doneRawEventMs).toBeUndefined();
        // Drain still describes the last observed call; host completion clears
        // it because the newer unfinished call has no runner receipt.
        if (!beforeHostDone) expect(data.diagnostics.terminal_output).not.toHaveProperty('provider_text_chars');
      } else {
        expect(data.diagnostics.terminal_output.provider_text_chars).toBe(shape === 'answer' ? 6 : 0);
        expect(data.diagnostics.resultTextChars).toBe(shape === 'answer' ? 6 : 0);
      }
      expect(JSON.stringify(data)).not.toContain('PRIVATE_');
      if (message === 'model turn finish') expect(data.status).toBe(shape === 'answer' ? 'completed' : 'error');
    }
  },
);

async function drain(opts: Record<string, unknown>): Promise<{ events: DrainedEvent[]; ms: number }> {
  const client = await import('../../../../src/main/model/core-agent/client');
  const events: DrainedEvent[] = [];
  const start = Date.now();
  for await (const ev of client.streamChatWithModel({
    userId: 'u1',
    message: 'hi',
    sessionId: 'gconv-stalltest',
    ...opts,
  } as Parameters<typeof client.streamChatWithModel>[0])) {
    events.push(ev as DrainedEvent);
  }
  return { events, ms: Date.now() - start };
}

describe('streamChatWithModel — phase-aware idle watchdog (Phase 1)', () => {
  it.each([false, true])('releases the shared run activity count after a started reply, fails=%s', async fails => {
    const hooks = await import('../../../../src/main/model/core-agent/run-hooks');
    expect(hooks.activeAgentRunCount()).toBe(0);
    h.makeStream = async function* () {
      expect(hooks.activeAgentRunCount()).toBe(1);
      if (fails) throw new Error('Controlled provider failure');
      yield completedEvent('done');
    };
    const { events } = await drain({});
    expect(events.some(event => event.type === 'error')).toBe(fails);
    expect(events.at(-1)?.type).toBe('done');
    expect(hooks.activeAgentRunCount()).toBe(0);
    expect(h.runStreamCalls).toBe(1);
  });

  it.each(['wall', 'idle', 'cancel'] as const)('aborts a pending transport once on %s termination and settles the stream', async (termination) => {
    await import('../../../../src/main/model/core-agent/client');
    const transportAborted = vi.fn();
    vi.useFakeTimers();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    h.makeStream = async function* () {
      const signal = h.lastRunStreamParams?.signal as AbortSignal;
      started();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => {
        transportAborted(); resolve();
      }, {once:true}));
      expect(signal.aborted).toBe(true);
      throw new Error('Controlled transport abort');
    };
    const controller = new AbortController();
    try {
      const result = drain({ idleTimeout: termination === 'idle' ? 0.1 : 10,
        abortSignal: controller.signal,
        ...(termination === 'wall' ? { executionDeadlineAt: Date.now() + 200 } : {}) });
      await ready;
      if (termination === 'cancel') controller.abort();
      await vi.advanceTimersByTimeAsync(200);
      const { events } = await result;
      expect(events.filter(event => event.type === 'error')).toEqual([
        expect.objectContaining(termination === 'cancel' ? { aborted: true }
          : { failureCode: termination === 'wall' ? 'execution_wall_timeout' : 'idle_timeout' }),
      ]);
      expect(transportAborted).toHaveBeenCalledTimes(1);
      expect((h.lastRunStreamParams?.signal as AbortSignal).aborted).toBe(true);
      expect(h.runStreamCalls).toBe(1);
      expect(events.at(-1)?.type).toBe('done');
    } finally {
      controller.abort();
    }
  });


  it('does not charge the provider usage again when the enclosing run finishes', async () => {
    const meter = await import('../../../../src/main/util/conversation-cost-meter');
    const cid = 'client-budget-count-once';
    meter.resetTaskTokens(cid);
    h.makeStream = async function* () {
      meter.recordUsageTokens(cid, { inputTokens: 1, outputTokens: 1 });
      yield completedEvent('done');
    };
    try {
      const { events } = await drain({ cid });
      expect(events.find(event => event.type === 'final')).toMatchObject({ text: 'done' });
      expect(meter.taskTokens(cid)).toBe(2);
    } finally { meter.resetTaskTokens(cid); }
  });

  it.each(['final', 'process'] as const)('preserves host delivery ownership through the client adapter: %s', async (outputDelivery) => {
    h.makeStream = async function* () { yield completedEvent('done'); };
    await drain({ outputDelivery });
    expect(h.lastBuildRunnerParams?.outputDelivery).toBe(outputDelivery);
  });

  it('localizes a directly thrown task backstop without suggesting a model retry', async () => {
    h.makeStream = async function* () { throw Object.assign(new Error('Task token limit reached'), { code: 'TASK_TOKEN_LIMIT_REACHED' }); };
    const { t } = await import('../../../../src/main/i18n');
    const { events } = await drain({});
    expect(events.find(event => event.type === 'error')).toMatchObject({
      text: t('chat.cost_limit_reached'), failureKind: 'model', failureCode: 'task_token_limit_reached', retryExhausted: true,
    });
    expect(h.runStreamCalls).toBe(1);
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(h.logEntries.filter(entry => entry.level === 'error').map(entry => entry.message)).toEqual(['model turn stream error']);
  });

  it('surfaces a failed save during resume preflight without invoking a model', async () => {
    h.buildError = Object.assign(new Error('private storage path'), { code: 'SESSION_PERSISTENCE_FAILED' });
    const { t } = await import('../../../../src/main/i18n');
    const result = await drain({ sessionId: 'gconv-save-recovery' });
    expect(h.runStreamCalls).toBe(0);
    expect(result.events.filter(e => e.type === 'error')).toEqual([expect.objectContaining({
      text: t('errors.session_save_failed'), failureKind: 'config',
      failureCode: 'session_persistence_failed', retryExhausted: true,
    })]);
    expect(result.events.filter(e => e.type === 'done')).toHaveLength(1);
    expect(h.logEntries.filter(e => e.level === 'error')).toEqual([expect.objectContaining({ message: 'model turn stream error' })]);
    expect(JSON.stringify(result.events)).not.toContain('private storage path');
  });

  it.each(['session', 'global'] as const)(
    'cancels a turn waiting for the %s gate without disturbing the holder or a later waiter',
    async (gate) => {
      const { sessionLock, globalSlots } = await import('../../../../src/main/util/locks');
      const sessionId = `gconv-cancel-wait-${gate}`;
      const held: Array<() => void> = [];
      if (gate === 'session') held.push(await sessionLock(`u1\0${sessionId}`).acquire());
      else for (let index = 0; index < 10; index++) held.push((await globalSlots.acquire())[1]);
      h.makeStream = () => (async function* () { yield completedEvent('survivor completed'); })();
      const controller = new AbortController();
      const cancelled = drain({ sessionId, abortSignal: controller.signal, idleTimeout: 0.01 });
      await vi.waitFor(() => expect(h.logEntries.some((entry) => entry.message === 'model turn queued')).toBe(true));
      // Waiting for admission is not idle model/tool execution.
      await delay(30);
      expect(h.logEntries.filter((entry) => entry.level === 'warn' || entry.level === 'error')).toEqual([]);
      controller.abort();
      let survivor: ReturnType<typeof drain> | undefined;
      let cancelledBeforeRelease = false;
      let holderStillOwnsGate = false;
      let cancelledStoreCalls: string[] = [];
      try {
        cancelledBeforeRelease = await Promise.race([cancelled.then(() => true), delay(100).then(() => false)]);
        holderStillOwnsGate = gate === 'session'
          ? sessionLock(`u1\0${sessionId}`).isLocked()
          : globalSlots.getValue() === 0;
        cancelledStoreCalls = [...h.sessionStoreCalls];
        survivor = drain({ sessionId });
        await delay(10);
        expect(h.runStreamCalls).toBe(0);
      } finally {
        held.forEach((release) => release());
      }
      const [cancelledResult, survivorResult] = await Promise.all([cancelled, survivor!]);
      expect(cancelledBeforeRelease).toBe(true);
      expect(holderStillOwnsGate).toBe(true);
      expect(cancelledStoreCalls).toEqual([]);
      expect(cancelledResult.events.filter((event) => event.type === 'done')).toHaveLength(1);
      expect(cancelledResult.events.find((event) => event.type === 'error')).toMatchObject({ text: 'aborted' });
      expect(survivorResult.events.find((event) => event.type === 'final')).toMatchObject({ text: 'survivor completed' });
      expect(h.runStreamCalls).toBe(1);
      expect(globalSlots.getValue()).toBe(10);
      expect(sessionLock(`u1\0${sessionId}`).isLocked()).toBe(false);
      expect(h.logEntries.filter((entry) => entry.level === 'warn' || entry.level === 'error')).toEqual([]);
    },
  );

  it('honors direct session cancellation while global admission is pending', async () => {
    const { globalSlots, sessionLock } = await import('../../../../src/main/util/locks');
    const client = await import('../../../../src/main/model/core-agent/client');
    const held: Array<() => void> = [];
    for (let index = 0; index < 10; index++) held.push((await globalSlots.acquire())[1]);
    const sessionId = 'gconv-direct-queued-abort';
    h.makeStream = () => (async function* () { yield completedEvent('must not start'); })();
    const pending = drain({ sessionId });
    await vi.waitFor(() => expect(sessionLock(`u1\0${sessionId}`).isLocked()).toBe(true));
    const count = client.abortActiveSession(sessionId, 'u1');
    let settledBeforeRelease = false;
    try {
      settledBeforeRelease = await Promise.race([pending.then(() => true), delay(100).then(() => false)]);
      expect(globalSlots.getValue()).toBe(0);
    } finally {
      held.forEach((release) => release());
    }
    const result = await pending;
    expect(count).toBe(1);
    expect(settledBeforeRelease).toBe(true);
    expect(h.runStreamCalls).toBe(0);
    expect(h.sessionStoreCalls).toEqual([]);
    expect(result.events.filter((event) => event.type === 'done')).toHaveLength(1);
    // The cancelled semaphore waiter returns its eventual lease in a promise
    // continuation after the last holder releases; it must not leak capacity.
    await vi.waitFor(() => expect(globalSlots.getValue()).toBe(10));
    expect(h.logEntries.filter((entry) => entry.level === 'warn' || entry.level === 'error')).toEqual([]);
  });

  it.each(['session', 'global'] as const)('returns a %s lease when grant and cancellation race', async (gate) => {
    const { globalSlots, sessionLock } = await import('../../../../src/main/util/locks');
    const sessionId = `gconv-grant-abort-${gate}`;
    const held: Array<() => void> = [];
    if (gate === 'session') held.push(await sessionLock(`u1\0${sessionId}`).acquire());
    else for (let index = 0; index < 10; index++) held.push((await globalSlots.acquire())[1]);
    h.makeStream = () => (async function* () { yield completedEvent('must not start'); })();
    const controller = new AbortController();
    const pending = drain({ sessionId, abortSignal: controller.signal });
    await vi.waitFor(() => expect(h.logEntries.some((entry) => entry.message === 'model turn queued')).toBe(true));
    held.forEach((release) => release());
    controller.abort();
    const result = await pending;
    await vi.waitFor(() => expect(globalSlots.getValue()).toBe(10));
    expect(sessionLock(`u1\0${sessionId}`).isLocked()).toBe(false);
    expect(h.runStreamCalls).toBe(0);
    expect(h.sessionStoreCalls).toEqual([]);
    expect(result.events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect(result.events.find((event) => event.type === 'error')).toMatchObject({ text: 'aborted' });
    expect(h.logEntries.filter((entry) => entry.level === 'warn' || entry.level === 'error')).toEqual([]);
  });

  it('does not acquire gates or build a runner for an already cancelled turn', async () => {
    const { globalSlots, sessionLock } = await import('../../../../src/main/util/locks');
    const controller = new AbortController();
    controller.abort();
    const result = await drain({ sessionId: 'gconv-pre-aborted', abortSignal: controller.signal });
    expect(globalSlots.getValue()).toBe(10);
    expect(sessionLock('u1\0gconv-pre-aborted').isLocked()).toBe(false);
    expect(h.runStreamCalls).toBe(0);
    expect(h.sessionStoreCalls).toEqual([]);
    expect(result.events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect(result.events.find((event) => event.type === 'error')).toMatchObject({ text: 'aborted' });
    expect(h.logEntries.filter((entry) => entry.level === 'warn' || entry.level === 'error')).toEqual([]);
  });

  it('keeps nested dispatch independent of a full global gate', async () => {
    const { globalSlots } = await import('../../../../src/main/util/locks');
    const held: Array<() => void> = [];
    for (let index = 0; index < 10; index++) held.push((await globalSlots.acquire())[1]);
    h.makeStream = () => (async function* () { yield completedEvent('nested completed'); })();
    const pending = drain({ sessionId: 'gworker-full-global', nested: true });
    let completedBeforeRelease = false;
    try {
      completedBeforeRelease = await Promise.race([pending.then(() => true), delay(100).then(() => false)]);
      expect(globalSlots.getValue()).toBe(0);
    } finally {
      held.forEach((release) => release());
    }
    const result = await pending;
    expect(completedBeforeRelease).toBe(true);
    expect(result.events.find((event) => event.type === 'final')).toMatchObject({ text: 'nested completed' });
    expect(h.runStreamCalls).toBe(1);
    expect(globalSlots.getValue()).toBe(10);
    expect(h.logEntries.filter((entry) => entry.level === 'warn' || entry.level === 'error')).toEqual([]);
  });

  it('finishes a real textless terminal-tool run without empty-response errors or another model call', async () => {
    const { AgentRunner, ProviderRegistry, createConfig, defineTool } = await import('#core-agent');
    const provider: import('#core-agent').LLMProvider = {
      id: 'mock', name: 'Mock',
      async validateAuth() { return true; },
      async complete() { throw new Error('Unexpected synthesis'); },
      async *stream() {
        yield { type: 'message_start' };
        yield { type: 'message_end',
          content: [{ type: 'tool_use', id: 'h1', name: 'handoff_fixture', input: {} }],
          stopReason: 'tool_use', model: 'mock-model',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    };
    const streamSpy = vi.spyOn(provider, 'stream');
    const registry = new ProviderRegistry();
    registry.registerFactory('mock', () => provider);
    const execute = vi.fn(async () => ({ content: 'Admitted', endTurn: true, endTurnReason: 'handed_off' as const }));
    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model' } }),
      providers: registry,
      tools: [defineTool({ name: 'handoff_fixture', description: 'Transfer ownership', inputSchema: { type: 'object' }, execute })],
    });
    h.makeStream = () => runner.runStream({ message: 'Delegate this work' });
    const { events } = await drain({});
    expect(execute).toHaveBeenCalledTimes(1);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === 'error' || event.type === 'final')).toEqual([]);
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
    // This metric describes the completed model invocation, not the downstream task.
    expect(events.find((event) => event.event?.stream === 'agent_run_terminal')?.event?.data)
      .toMatchObject({ result: 'success', terminal_status: 'completed' });
    expect(h.logEntries.filter((entry) => entry.level === 'error' || entry.level === 'warn')).toEqual([]);
  });

  it.each(['provider', 'text'] as const)('uses the shared 30-minute default for a stalled %s stream', async (phase) => {
    await import('../../../../src/main/model/core-agent/client');
    vi.useFakeTimers();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    h.makeStream = () => (async function* () {
      if (phase === 'text') yield { type: 'text_delta', text: 'partial' };
      started();
      await new Promise(() => {});
    })();
    const result = drain({});
    await ready;
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect((h.lastRunStreamParams?.signal as AbortSignal).aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    const { events } = await result;
    expect(events.filter(e => e.type === 'error')).toEqual([
      expect.objectContaining({ failureCode: 'idle_timeout' }),
    ]);
    expect(events.at(-1)?.type).toBe('done');
    expect((h.lastRunStreamParams?.signal as AbortSignal).aborted).toBe(true);
  });

  it.each([
    ['custom', undefined, true],
    ['openai', undefined, false],
    ['openai', 'custom', true],
    ['custom', 'openai', false],
  ] as const)('uses the served model for advice after a second %s no-progress stop (candidate %s)', async (providerId, servedProviderId, advises) => {
    // 2026-11-19 sample: a self-hosted custom model hit the 30-minute stop twice
    // in one conversation; the user saw only the generic retry text.
    await import('../../../../src/main/model/core-agent/client');
    const { resetCustomEndpointFailureTracking } = await import('../../../../src/main/model/core-agent/event-mapper');
    resetCustomEndpointFailureTracking();
    h.providerId = providerId;
    h.failureTrackingScope = {};
    vi.useFakeTimers();
    const stalledRun = async () => {
      let started!: () => void;
      const ready = new Promise<void>(resolve => { started = resolve; });
      h.makeStream = () => (async function* () {
        if (servedProviderId) {
          const report = h.lastBuildRunnerParams!.onCandidateChosen as (candidate: { providerId: string; modelId: string; profileId: string }) => void;
          report({ providerId: servedProviderId, modelId: 'served-fixture', profileId: 'fixture-profile' });
        }
        started();
        await new Promise(() => {});
      })();
      const result = drain({});
      await ready;
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      const { events } = await result;
      const errors = events.filter(e => e.type === 'error');
      expect(errors).toEqual([expect.objectContaining({ failureCode: 'idle_timeout' })]);
      return String((errors[0] as { text?: string }).text || '');
    };
    expect(await stalledRun()).not.toContain('stronger model');
    const second = await stalledRun();
    expect(second.includes('stronger model')).toBe(advises);
    resetCustomEndpointFailureTracking();
  });

  it('allows active work beyond two hours, stops at 24 hours, and permits a fresh user continuation', async () => {
    await import('../../../../src/main/model/core-agent/client');
    vi.useFakeTimers();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    h.makeStream = () => (async function* () {
      const signal = h.lastRunStreamParams?.signal as AbortSignal;
      started();
      while (!signal.aborted) {
        yield { type: 'thinking', text: 'working' };
        await delay(20 * 60_000);
      }
    })();
    const result = drain({});
    await ready;
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect((h.lastRunStreamParams?.signal as AbortSignal).aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(21 * 60 * 60_000);
    const { events } = await result;
    expect(events.filter(e => e.type === 'error')).toEqual([
      expect.objectContaining({ failureCode: 'execution_wall_timeout' }),
    ]);
    expect(events.at(-1)?.type).toBe('done');
    h.makeStream = () => (async function* () { yield completedEvent('continued'); })();
    const next = await drain({});
    expect(next.events.filter(e => e.type === 'error')).toEqual([]);
    expect(next.events).toContainEqual(expect.objectContaining({ type: 'final', text: 'continued' }));
  });

  it('ignores UI-only tool heartbeats but suspends idle detection while user action is pending', async () => {
    await import('../../../../src/main/model/core-agent/client');
    vi.useFakeTimers();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    h.makeStream = () => (async function* () {
      yield { type: 'tool_start', id: 'approval-1', name: 'bash', input: {} };
      yield { type: 'tool_progress', id: 'approval-1', name: 'bash', message: 'Waiting', data: { heartbeat: true, userAction: true } };
      started();
      await delay(2_000);
      yield { type: 'tool_progress', id: 'approval-1', name: 'bash', message: 'Running', data: { heartbeat: true } };
      const signal = h.lastRunStreamParams?.signal as AbortSignal;
      while (!signal.aborted) {
        await delay(100);
        yield { type: 'tool_progress', id: 'approval-1', name: 'bash', message: 'Running', data: { heartbeat: true } };
      }
    })();
    const result = drain({ idleTimeout: 1 });
    await ready;
    await vi.advanceTimersByTimeAsync(1_900);
    expect((h.lastRunStreamParams?.signal as AbortSignal).aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_400);
    const { events } = await result;
    expect(events.filter(e => e.type === 'error')).toEqual([
      expect.objectContaining({ failureCode: 'idle_timeout', failurePhase: 'tool' }),
    ]);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('writes one terminal timing breakdown for a completed reply', async () => {
    h.makeStream = () => (async function* () {
      yield {
        type: 'done',
        result: {
          text: 'ok',
          content: [{ type: 'text', text: 'ok' }],
          meta: {
            durationMs: 20,
            model: 'mock-model',
            provider: 'mock-provider',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            timings: {
              providerMs: 12,
              toolMs: 3,
              compactionMs: 1,
              retryWaitMs: 2,
              otherMs: 2,
            },
          },
        },
      };
    })();

    await drain({});

    const finishes = h.logEntries.filter((entry) => entry.message === 'model turn finish');
    expect(finishes).toHaveLength(1);
    const timings = finishes[0]?.data?.timings as Record<string, number>;
    expect(timings).toMatchObject({
      provider_ms: 12,
      tool_ms: 3,
      compaction_ms: 1,
      retry_wait_ms: 2,
    });
    expect(timings.total_ms).toBe(
      timings.provider_ms
      + timings.tool_ms
      + timings.compaction_ms
      + timings.retry_wait_ms
      + timings.other_ms,
    );
  });

  it('leaves provider reasoning controls unset unless the caller explicitly selects one', async () => {
    h.makeStream = () => (async function* () {
      yield {
        type: 'done',
        result: {
          text: 'ok',
          content: [{ type: 'text', text: 'ok' }],
          meta: {
            durationMs: 1,
            model: 'mock-model',
            provider: 'mock-provider',
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        },
      };
    })();

    await drain({});
    expect(h.lastRunStreamParams).not.toHaveProperty('thinkingLevel');

    for (const thinkingLevel of ['off', 'low', 'high'] as const) {
      await drain({ thinkingLevel });
      expect(h.lastRunStreamParams).toMatchObject({ thinkingLevel });
    }
  });

  it('keeps partial blocking-call text after a provider network interruption', async () => {
    h.makeStream = () => (async function* () {
      yield { type: 'text_delta', text: '正文和产物说明已经生成。' };
      yield {
        type: 'done',
        result: {
          text: '',
          content: [],
          meta: {
            durationMs: 25,
            model: 'mock-model',
            provider: 'mock-provider',
            stopReason: 'error',
            usage: { inputTokens: 1, outputTokens: 8, totalTokens: 9 },
            error: { kind: 'provider_error', message: 'fetch failed', code: 'PROVIDER_NETWORK' },
          },
        },
      };
    })();

    const client = await import('../../../../src/main/model/core-agent/client');
    const result = await client.chatWithModel({
      userId: 'u1',
      message: 'hi',
      sessionId: 'gconv-partial-provider-network',
    });

    expect(result).toMatchObject({
      ok: false,
      text: '正文和产物说明已经生成。',
      aborted: false,
    });
    expect(result.error).not.toBe('');
  });

  it('blocking chat omits a discarded draft when later recovery also fails', async () => {
    h.makeStream = () => (async function* () {
      yield { type: 'text_delta', text: 'Abandoned draft.', phase: 'final_answer' };
      yield { type: 'provider_call', outcome: 'failed', durationMs: 1, model: 'mock-model' };
      yield { type: 'retry', attempt: 1, reason: 'fetch failed', resetDraft: true, silent: true };
      yield { type: 'text_delta', text: 'Latest partial.', phase: 'final_answer' };
      yield { type: 'done', result: { text: '', content: [], meta: {
        durationMs: 25, model: 'mock-model', provider: 'mock-provider', stopReason: 'error',
        usage: { inputTokens: 1, outputTokens: 8, totalTokens: 9 },
        error: { kind: 'provider_error', message: 'fetch failed', code: 'PROVIDER_NETWORK' },
      } } };
    })();
    const client = await import('../../../../src/main/model/core-agent/client');
    const result = await client.chatWithModel({ userId: 'u1', message: 'hi', sessionId: 'gconv-discarded-draft' });
    expect(result.ok).toBe(false);
    expect(result.text).toBe('Latest partial.');
  });

  it('streams a task draft immediately and preserves it when cancelled before phase resolution', async () => {
    const controller = new AbortController();
    h.makeStream = () => (async function* () {
      yield { type: 'text_delta', text: 'Partial task result' };
      await new Promise(() => {});
    })();
    const { streamChatWithModel } = await import('../../../../src/main/model/core-agent/client');
    const events: any[] = [];
    for await (const event of streamChatWithModel({
      userId: 'u', message: 'Complete the task', cid: 'draft-cancel',
      sessionId: 'gconv-draft-cancel', abortSignal: controller.signal, idleTimeout: 0.2,
    })) {
      events.push(event);
      if (event.type === 'delta') controller.abort();
    }
    expect(events).toContainEqual({ type: 'delta', text: 'Partial task result', phase: 'pending' });
    expect(events.filter(e => e.type === 'commentary-finalized'))
      .toEqual([{ type: 'commentary-finalized', text: 'Partial task result' }]);
    expect(events.some(e => e.type === 'final')).toBe(false);
    expect(events.find(e => e.type === 'error')).toMatchObject({ aborted: true });
    expect(h.runStreamCalls).toBe(1);
  });

  it('SHORT model-stream window catches a stream that started then stalled (no long wait)', async () => {
    // Stream emits one delta, then goes silent. After the first text event, the
    // model-stream phase uses streamIdleTimeout (0.3s), NOT idleTimeout (10s).
    h.makeStream = () =>
      (async function* () {
        yield { type: 'text_delta', text: 'partial answer' };
        yield { type: 'text_phase', phase: 'final_answer' };
        await new Promise(() => {}); // silent stall
      })();

    const { events, ms } = await drain({ streamIdleTimeout: 0.3, idleTimeout: 10 });
    const types = events.map((e) => e.type);
    expect(types).toContain('delta');
    expect(types).toContain('error');
    expect(types[types.length - 1]).toBe('done');
    const failure = events.find((e) => e.type === 'error');
    expect(failure?.text || '').toMatch(/no progress/i);
    expect(failure).toMatchObject({
      failureKind: 'model',
      failureCode: 'idle_timeout',
    });
    // Fired on the 0.3s short window, not the 10s long one.
    expect(ms).toBeLessThan(3000);
  }, 8000);

  it('TOOL phase is NOT false-killed by the short window (long/silent tool survives)', async () => {
    // A tool runs 0.6s with NO heartbeat — longer than the 0.2s short window but
    // under the 10s long window. toolDepth>0 must keep the long window in force.
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_start', id: 't1', name: 'bash', input: {} };
        await delay(600);
        yield { type: 'tool_end', id: 't1', name: 'bash', result: 'downloaded', isError: false };
        yield { type: 'text_delta', text: 'done downloading' };
        yield { type: 'text_phase', phase: 'final_answer' };
        yield completedEvent('done downloading');
      })();

    const { events, ms } = await drain({ streamIdleTimeout: 0.2, idleTimeout: 10 });
    const types = events.map((e) => e.type);
    expect(types).toContain('final');
    expect(events.find((e) => e.type === 'final')?.text || '').toContain('done downloading');
    // No idle timeout fired — the tool outlived the short window unharmed.
    expect(events.some((e) => e.type === 'error' && /no response|exceeded/i.test(e.text || ''))).toBe(false);
    expect(types[types.length - 1]).toBe('done');
    expect(ms).toBeGreaterThanOrEqual(550);
  }, 8000);

  it('tool-phase backstop stays behind the recoverable per-tool watchdog it configures', async () => {
    // Production regression: both watchdogs shared the same 1800s deadline, so
    // the session timer won and killed the whole turn instead of letting the
    // per-tool watchdog return one recoverable tool error. The host must pass
    // the base timeout to the runtime and keep its own backstop strictly later.
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_start', id: 't1', name: 'video_studio', input: {} };
        await new Promise(() => {}); // tool never returns and never heartbeats
      })();

    const { events, ms } = await drain({ streamIdleTimeout: 0.2, idleTimeout: 2 });
    expect(h.lastBuildRunnerParams?.toolIdleTimeoutMs).toBe(2000);
    const failure = events.find((event) => event.type === 'error');
    expect(failure).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'tool',
    });
    // The mocked runner cannot emit its own tool-stall result, so the host
    // fallback fires at 2.3s (2s x 1.15), not at the shared 2s deadline.
    expect(failure?.text || '').toContain('2.3');
    expect(ms).toBeGreaterThanOrEqual(2200);
    expect(events.map((event) => event.type).at(-1)).toBe('done');
  }, 10000);

  it('keeps the tool-phase backstop strictly later at a sub-centisecond boundary', async () => {
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_start', id: 't1', name: 'video_studio', input: {} };
        await new Promise(() => {});
      })();

    const { events } = await drain({ streamIdleTimeout: 0.001, idleTimeout: 0.01 });
    expect(h.lastBuildRunnerParams?.toolIdleTimeoutMs).toBe(10);
    const failure = events.find((event) => event.type === 'error');
    expect(failure).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'tool',
    });
    // A 10 ms runtime watchdog gets a 12 ms host backstop. The previous
    // centisecond rounding collapsed both deadlines to the same 10 ms value.
    expect(failure?.text || '').toContain('0.012');
    expect(events.map((event) => event.type).at(-1)).toBe('done');
  });

  it('does not stack a Commander watchdog on an executor-owned delegation', async () => {
    h.makeStream = () =>
      (async function* () {
        yield {
          type: 'tool_start',
          id: 'delegated-1',
          name: 'dispatch_to',
          input: {},
          executionTimeoutOwner: 'executor',
        };
        await delay(80);
        yield { type: 'tool_end', id: 'delegated-1', name: 'dispatch_to', result: 'agent done', isError: false };
        yield { type: 'text_delta', text: 'continued after agent result' };
        yield { type: 'text_phase', phase: 'final_answer' };
        yield completedEvent('continued after agent result');
      })();

    const { events, ms } = await drain({ streamIdleTimeout: 0.01, idleTimeout: 0.03 });
    expect(events.find((event) => event.type === 'final')?.text || '')
      .toContain('continued after agent result');
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(ms).toBeGreaterThanOrEqual(70);
  });

  it('re-arms the provider watchdog after an executor-owned delegation returns', async () => {
    h.makeStream = () =>
      (async function* () {
        yield {
          type: 'tool_start',
          id: 'delegated-1',
          name: 'run_worker',
          input: {},
          executionTimeoutOwner: 'executor',
        };
        yield { type: 'tool_end', id: 'delegated-1', name: 'run_worker', result: 'worker done', isError: false };
        await new Promise(() => {});
      })();

    const { events } = await drain({ streamIdleTimeout: 0.01, idleTimeout: 0.03 });
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'provider_wait',
    });
  });

  it('keeps the Commander backstop when an ordinary tool runs beside a delegation', async () => {
    h.makeStream = () =>
      (async function* () {
        yield {
          type: 'tool_start',
          id: 'delegated-1',
          name: 'dispatch_to',
          input: {},
          executionTimeoutOwner: 'executor',
        };
        yield { type: 'tool_start', id: 'ordinary-1', name: 'bash', input: {} };
        await new Promise(() => {});
      })();

    const { events } = await drain({ streamIdleTimeout: 0.01, idleTimeout: 0.03 });
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'tool',
    });
  });

  it('post-tool model thinking is NOT false-killed by the short window', async () => {
    // Once a tool finishes, the next provider call can legitimately spend a
    // while thinking before the first text token. That post-tool cold-start
    // gap should use the long idle window until text starts streaming again.
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_start', id: 't1', name: 'bash', input: {} };
        yield { type: 'tool_end', id: 't1', name: 'bash', result: 'downloaded', isError: false };
        await delay(600);
        yield { type: 'text_delta', text: 'final answer after thinking' };
        yield { type: 'text_phase', phase: 'final_answer' };
        yield completedEvent('final answer after thinking');
      })();

    const { events, ms } = await drain({ streamIdleTimeout: 0.2, idleTimeout: 10 });
    const types = events.map((e) => e.type);
    expect(types).toContain('final');
    expect(events.find((e) => e.type === 'final')?.text || '').toContain('final answer after thinking');
    expect(events.some((e) => e.type === 'error' && /no response|exceeded/i.test(e.text || ''))).toBe(false);
    expect(types[types.length - 1]).toBe('done');
    expect(ms).toBeGreaterThanOrEqual(550);
  }, 8000);

  it('tool-call argument assembly is NOT false-killed by the short model window', async () => {
    // A large write_file call can emit tool input before core-agent has the
    // complete JSON needed for tool_start. That raw tool_delta may not map to a
    // visible UI event yet, but it is still provider activity and should switch
    // the watchdog to the long window.
    h.makeStream = () =>
      (async function* () {
        yield { type: 'text_delta', text: 'drafting file' };
        yield { type: 'tool_delta', id: 't1', name: 'write_file', inputDelta: '', inputBytes: 0 };
        await delay(600);
        yield {
          type: 'tool_start',
          id: 't1',
          name: 'write_file',
          input: { path: 'composition/index.html', content: '<html></html>' },
        };
        yield { type: 'tool_end', id: 't1', name: 'write_file', result: 'ok', isError: false };
        yield { type: 'text_delta', text: 'done' };
        yield { type: 'text_phase', phase: 'final_answer' };
        yield completedEvent('done');
      })();

    const { events, ms } = await drain({ streamIdleTimeout: 0.2, idleTimeout: 10 });
    const types = events.map((e) => e.type);
    expect(types).toContain('final');
    expect(events.find((e) => e.type === 'final')?.text || '').toContain('done');
    expect(events.some((e) => e.type === 'error' && /no response|exceeded/i.test(e.text || ''))).toBe(false);
    expect(types[types.length - 1]).toBe('done');
    expect(ms).toBeGreaterThanOrEqual(550);
  }, 8000);

  it('clamps the tool-input deadline to the caller\'s smaller global idle bound', async () => {
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_delta', id: 't1', name: 'write_file', inputDelta: '{', inputBytes: 1 };
        await new Promise(() => {});
      })();

    const { events } = await drain({ streamIdleTimeout: 0.01, idleTimeout: 0.1 });
    const failure = events.find((event) => event.type === 'error');
    expect(failure).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'tool_input',
    });
    // The independent default is 600s, but the caller's 100ms outer bound wins.
    expect(failure?.text || '').toContain('0.1s');
    expect(events.map((event) => event.type).at(-1)).toBe('done');
  });

  it('uses the independent tool-input deadline and renews it on each argument delta', async () => {
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_delta', id: 't1', name: 'write_file', inputDelta: '{', inputBytes: 1 };
        await delay(60);
        yield { type: 'tool_delta', id: 't1', name: 'write_file', inputDelta: '"path"', inputBytes: 6 };
        await new Promise(() => {});
      })();

    const { events, ms } = await drain({
      streamIdleTimeout: 0.01,
      idleTimeout: 1,
      toolInputIdleTimeout: 0.1,
    });
    const failure = events.find((event) => event.type === 'error');
    expect(failure).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'tool_input',
    });
    expect(failure?.text || '').toContain('0.1s');
    // Total duration exceeds one window because the second delta renewed it.
    expect(ms).toBeGreaterThanOrEqual(140);
    expect(ms).toBeLessThan(800);
    expect(events.map((event) => event.type).at(-1)).toBe('done');
  });

  it('does not renew the tool-input deadline for unrelated provider events', async () => {
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_delta', id: 't1', name: 'write_file', inputDelta: '{', inputBytes: 1 };
        await delay(200);
        yield { type: 'thinking', text: 'unrelated reasoning event' };
        await new Promise(() => {});
      })();

    const { events, ms } = await drain({
      streamIdleTimeout: 0.01,
      idleTimeout: 2,
      toolInputIdleTimeout: 0.4,
    });
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'tool_input',
    });
    // The thinking event at 200ms must not push a 400ms no-delta deadline to
    // roughly 600ms. Keep enough scheduling margin for loaded CI hosts.
    expect(ms).toBeGreaterThanOrEqual(340);
    expect(ms).toBeLessThan(550);
  });

  it('a fully silent (cold-start) stall still terminates cleanly — no wedge', async () => {
    // Regression guard for the main-side wedge: even with ZERO events the turn
    // must yield a terminal error + done and the generator must RETURN.
    h.makeStream = () =>
      (async function* () {
        await new Promise(() => {});
        yield { type: 'done' }; // unreachable
      })();

    const { events } = await drain({ streamIdleTimeout: 5, idleTimeout: 0.3 });
    const types = events.map((e) => e.type);
    expect(types).toContain('error');
    expect(types[types.length - 1]).toBe('done');
  }, 8000);

  it('tool-phase backstop widens beyond the per-tool watchdog it forwards', async () => {
    // 2026-08-22 turn kill: the session watchdog and core-agent's per-tool
    // stall watchdog shared the exact same 1800s window, and the session one
    // won the race — one stalled video render killed the whole turn instead
    // of failing as a recoverable tool error. The session tool tier must
    // (a) forward the per-tool window derived from the same idleTimeout and
    // (b) itself fire strictly later, so the per-tool watchdog always owns
    // first detection.
    h.makeStream = () =>
      (async function* () {
        yield { type: 'tool_start', id: 't1', name: 'video_studio', input: {} };
        await new Promise(() => {}); // tool never returns and never heartbeats
      })();

    const { events, ms } = await drain({ streamIdleTimeout: 0.2, idleTimeout: 2 });
    expect(h.lastBuildRunnerParams?.toolIdleTimeoutMs).toBe(2000);
    const failure = events.find((event) => event.type === 'error');
    expect(failure).toMatchObject({
      failureCode: 'idle_timeout',
      failurePhase: 'tool',
    });
    // Fired on the widened 2.3s backstop (2s × 1.15), not the base 2s window.
    expect(failure?.text || '').toContain('2.3');
    expect(ms).toBeGreaterThanOrEqual(2200);
    expect(events.map((event) => event.type).at(-1)).toBe('done');
  }, 10000);

  it('the provider-wait middle tier fires long before the tool backstop window', async () => {
    // A dead stream in the provider-wait phase (zero events) must be detected
    // by the middle tier, not sit out the long tool-phase backstop.
    h.makeStream = () =>
      (async function* () {
        await new Promise(() => {});
        yield { type: 'done' }; // unreachable
      })();

    const { events, ms } = await drain({
      streamIdleTimeout: 5,
      idleTimeout: 10,
      providerWaitIdleTimeout: 0.3,
    });
    const types = events.map((e) => e.type);
    expect(types).toContain('error');
    expect(types[types.length - 1]).toBe('done');
    expect(ms).toBeLessThan(5000);
  }, 8000);

  it('thinking heartbeats keep the provider-wait middle window alive', async () => {
    // Total silent-reasoning time far exceeds the middle window, but every
    // thinking delta resets the watchdog — slow reasoning must complete, only
    // a stream with ZERO events for the whole window is treated as dead.
    h.makeStream = () =>
      (async function* () {
        for (let i = 0; i < 6; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          yield { type: 'thinking', text: `step ${i}` };
        }
        yield { type: 'text_delta', text: 'done thinking' };
        yield {
          type: 'done',
          result: {
            text: 'done thinking',
            content: [{ type: 'text', text: 'done thinking' }],
            meta: {
              durationMs: 1,
              model: 'mock-model',
              provider: 'mock-provider',
              stopReason: 'end_turn',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            },
          },
        };
      })();

    const { events } = await drain({
      streamIdleTimeout: 5,
      idleTimeout: 10,
      providerWaitIdleTimeout: 0.4,
    });
    const types = events.map((e) => e.type);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(types).toContain('final');
    expect(types[types.length - 1]).toBe('done');
  }, 8000);

  it.each([
    [undefined, 2500, 0],
    [500, 200, 200],
    [500, 500, 500],
    [500, 2500, 500],
  ] as const)('accounts for explicit wait %s only until cancellation at %i ms', async (waitMs, elapsed, expectedWait) => {
    await import('../../../../src/main/model/core-agent/client');
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    vi.useFakeTimers();
    h.makeStream = async function* () {
      yield { type: 'retry', silent: true, attempt: 1, reason: 'fixture', waitMs };
      started();
      await new Promise(() => {});
    };
    const pending = drain({ abortSignal: controller.signal, idleTimeout: 10 });
    await ready;
    await vi.advanceTimersByTimeAsync(elapsed);
    controller.abort();
    const { events } = await pending;
    const data = events.find(e => e.event?.stream === 'agent_run_terminal')?.event?.data;
    expect(data).toMatchObject({ result: 'aborted', retry_wait_ms: expectedWait, provider_ms: elapsed - expectedWait });
  });

  it('reports a live phase snapshot when the user aborts before runner done metadata', async () => {
    const controller = new AbortController();
    h.makeStream = () =>
      (async function* () {
        yield {
          type: 'tool_start',
          id: 't1',
          name: 'dispatch_to',
          input: {},
          executionTimeoutOwner: 'executor',
        };
        await new Promise(() => {});
      })();
    setTimeout(() => controller.abort(), 80);

    const { events } = await drain({ abortSignal: controller.signal, idleTimeout: 10 });
    const result = events.find((event) => event.event?.stream === 'agent_run_terminal')?.event?.data;
    expect(result).toMatchObject({
      result: 'aborted',
      failure_phase: 'tool',
      provider_ms: expect.any(Number),
      tool_ms: expect.any(Number),
      compaction_ms: expect.any(Number),
      retry_wait_ms: expect.any(Number),
      other_ms: expect.any(Number),
    });
    expect(Number(result?.tool_ms)).toBeGreaterThan(0);
  }, 8000);

  it('forwards maxToolLoops to buildRunner when set (commander policy), omits it otherwise', async () => {
    const quick = () => (async function* () { yield { type: 'text_delta', text: 'ok' }; })();

    h.makeStream = quick;
    h.lastBuildRunnerParams = null;
    await drain({ maxToolLoops: 120 });
    expect(h.lastBuildRunnerParams?.maxToolLoops).toBe(120);

    h.makeStream = quick;
    h.lastBuildRunnerParams = null;
    await drain({});
    expect(h.lastBuildRunnerParams?.maxToolLoops).toBeUndefined();
  }, 8000);

  it('forwards the project shortcut observer unchanged to the native runner', async () => {
    h.makeStream = () => (async function* () { yield { type: 'text_delta', text: 'ok' }; })();
    const onProjectCreated = vi.fn();
    await drain({ onProjectCreated } as any);
    expect(h.lastBuildRunnerParams?.onProjectCreated).toBe(onProjectCreated);
    expect(onProjectCreated).not.toHaveBeenCalled();
  });

  it('forwards attachment metadata used by conditional OCR tool exposure', async () => {
    h.makeStream = () => (async function* () { yield { type: 'text_delta', text: 'ok' }; })();
    h.lastBuildRunnerParams = null;

    await drain({
      attachmentMetadata: {
        hasAttachments: true,
        attachmentTypes: ['image'],
      },
    });

    expect(h.lastBuildRunnerParams?.attachmentMetadata).toEqual({
      hasAttachments: true,
      attachmentTypes: ['image'],
    });
  }, 8000);

  it('forwards the host-owned current user message by reference to approval tools', async () => {
    h.makeStream = async function* () { yield completedEvent('ok'); };
    const currentUserMessage = { text: '<msg from="user">original</msg>' };
    await drain({ currentUserMessage });
    expect(h.lastBuildRunnerParams?.currentUserMessage).toBe(currentUserMessage);
    expect(h.lastRunStreamParams).not.toHaveProperty('currentUserMessage');
  });

  it('preserves the exhausted first-event timeout in the visible error and local terminal event', async () => {
    h.makeStream = async function* () {
      const event = completedEvent('');
      yield { ...event, result: { ...event.result, meta: { ...event.result.meta,
        error: { kind: 'provider_error', message: 'provider never started', code: 'PROVIDER_NO_FIRST_EVENT_TIMEOUT' },
      } } };
    };
    const { events } = await drain({});
    expect(events.filter(event => event.type === 'error')).toEqual([expect.objectContaining({
      failureKind: 'model', failureCode: 'provider_no_first_event', failurePhase: 'provider_wait',
    })]);
    expect(events.find(event => event.event?.stream === 'agent_run_terminal')?.event?.data)
      .toMatchObject({ terminal_status: 'error', error_code: 'provider_no_first_event', failure_phase: 'provider_wait' });
    expect(h.runStreamCalls).toBe(1);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('forwards the host-owned system skill allowlist to buildRunner', async () => {
    h.makeStream = () => (async function* () { yield { type: 'text_delta', text: 'ok' }; })();
    h.lastBuildRunnerParams = null;

    await drain({ systemSkillList: ['skill-creator', 'package-installer'] });

    expect(h.lastBuildRunnerParams?.systemSkillList).toEqual([
      'skill-creator',
      'package-installer',
    ]);
  }, 8000);

  it('does not serialize identical session ids that belong to different accounts', async () => {
    const bothStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let starts = 0;
    h.makeStream = () =>
      (async function* () {
        starts += 1;
        if (starts === 2) bothStarted.resolve();
        await release.promise;
        yield { type: 'text_delta', text: 'ok' };
      })();

    const first = drain({ userId: 'account-a', sessionId: 'gconv-shared-lock' });
    const second = drain({ userId: 'account-b', sessionId: 'gconv-shared-lock' });
    let startError: Error | null = null;
    try {
      await Promise.race([
        bothStarted.promise,
        delay(500).then(() => { throw new Error('second account was blocked by the first account session lock'); }),
      ]);
    } catch (error) {
      startError = error as Error;
    } finally {
      release.resolve();
    }
    await Promise.all([first, second]);

    if (startError) throw startError;
    expect(starts).toBe(2);
  }, 8000);

  it('aborts only the requested account when two accounts have the same conversation id', async () => {
    const bothStarted = Promise.withResolvers<void>();
    let starts = 0;
    h.makeStream = () =>
      (async function* () {
        starts += 1;
        if (starts === 2) bothStarted.resolve();
        await new Promise(() => {});
      })();

    const first = drain({ userId: 'account-a', sessionId: 'gconv-shared-abort', cid: 'shared-abort' });
    let secondSettled = false;
    const second = drain({ userId: 'account-b', sessionId: 'gconv-shared-abort', cid: 'shared-abort' })
      .finally(() => { secondSettled = true; });
    await bothStarted.promise;

    const client = await import('../../../../src/main/model/core-agent/client');
    const firstAbortCount = client.abortActiveSessionsForConversation('shared-abort', 'account-a');
    await first;
    await delay(20);
    const secondWasStillRunning = !secondSettled;
    const secondAbortCount = client.abortActiveSessionsForConversation('shared-abort', 'account-b');
    await second;

    expect(firstAbortCount).toBe(1);
    expect(secondWasStillRunning).toBe(true);
    expect(secondAbortCount).toBe(1);
  }, 8000);
});

describe('streamChatWithModel — post-run ephemeral session eviction', () => {
  it('evicts the run session after the post-turn heal lookup', async () => {
    h.makeStream = () => (async function* () { yield { type: 'text_delta', text: 'ok' }; })();

    await drain({ sessionId: 'anon-evictwire1' });

    const healIdx = h.sessionStoreCalls.indexOf('getSessionForUser:u1:anon-evictwire1');
    const evictIdx = h.sessionStoreCalls.indexOf('evictEphemeral:u1:anon-evictwire1');
    expect(evictIdx, `calls: ${JSON.stringify(h.sessionStoreCalls)}`).toBeGreaterThanOrEqual(0);
    expect(healIdx).toBeGreaterThanOrEqual(0);
    expect(evictIdx).toBeGreaterThan(healIdx);
  }, 8000);
});


// All host actors share this entry; sleep must preserve each phase's allowance.
it.each([
  ['gconv-sleep', 'provider_wait', 1000],
  ['gmember-sleep', 'model_text', 1000],
  ['gworker-sleep', 'tool_input', 1000],
  ['agent-sleep', 'tool', 1150],
] as const)('excludes OS suspension for %s in %s and retains the remaining idle allowance', async (sessionId, phase, windowMs) => {
  await import('../../../../src/main/model/core-agent/client');
  const { getAgentIdleClock } = await import('../../../../src/main/util/system-activity');
  vi.useFakeTimers();
  const awakeNow = await getAgentIdleClock();
  h.makeStream = async function* () {
    if (phase === 'model_text') yield { type: 'text_delta', text: 'partial' };
    if (phase === 'tool_input') yield { type: 'tool_delta', id: 'sleep-call', delta: '{' };
    if (phase === 'tool') yield { type: 'tool_start', id: 'sleep-call', name: 'bash', input: {} };
    await new Promise(() => {});
  };
  const controller = new AbortController();
  let ended = false;
  const result = drain({ sessionId, idleTimeout: 1, abortSignal: controller.signal }).then(value => { ended = true; return value; });
  try {
    await vi.advanceTimersByTimeAsync(200);
    expect(h.runStreamCalls).toBe(1);
    const beforeSleep = awakeNow();
    h.powerCallbacks.get('suspend')!();
    await vi.advanceTimersByTimeAsync(5000);
    expect(awakeNow()).toBe(beforeSleep);
    expect(ended).toBe(false);
    h.powerCallbacks.get('resume')!();
    await vi.advanceTimersByTimeAsync(windowMs - 201);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
    const { events } = await result;
    expect(events.filter(event => event.type === 'error')).toEqual([
      expect.objectContaining({ failureCode: 'idle_timeout', failurePhase: phase }),
    ]);
    expect(h.lastBuildRunnerParams?.idleNow).toBe(awakeNow);
    expect(h.runStreamCalls).toBe(1);
  } finally {
    h.powerCallbacks.get('resume')!();
    controller.abort();
    await result;
  }
});

it.each(['cancel', 'wall'] as const)('retains %s termination while the OS sleep clock is frozen', async (terminal) => {
  await import('../../../../src/main/model/core-agent/client');
  const { getAgentIdleClock } = await import('../../../../src/main/util/system-activity');
  vi.useFakeTimers();
  await getAgentIdleClock();
  h.makeStream = async function* () { await new Promise(() => {}); };
  const controller = new AbortController();
  const result = drain({ idleTimeout: 1, abortSignal: controller.signal,
    ...(terminal === 'wall' ? { executionDeadlineAt: Date.now() + 2000 } : {}) });
  try {
    await vi.advanceTimersByTimeAsync(200);
    h.powerCallbacks.get('suspend')!();
    if (terminal === 'cancel') controller.abort();
    await vi.advanceTimersByTimeAsync(1800);
    const { events } = await result;
    expect(events.filter(event => event.type === 'error')).toEqual([
      expect.objectContaining(terminal === 'cancel' ? { aborted: true } : { failureCode: 'execution_wall_timeout' }),
    ]);
    expect(h.runStreamCalls).toBe(1);
  } finally { h.powerCallbacks.get('resume')!(); controller.abort(); await result; }
});

// Drive observable provider/tool events without making elapsed time emit progress.
function controlledRawEvents() {
  const queue: import('#core-agent').AgentRunEvent[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    push(...events: import('#core-agent').AgentRunEvent[]) { queue.push(...events); wake?.(); },
    close() { closed = true; wake?.(); },
    async *stream() {
      while (!closed) {
        if (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
        while (queue.length && !closed) yield queue.shift()!;
      }
    },
  };
}

async function prepareSleepCase() {
  await import('../../../../src/main/model/core-agent/client');
  const { getAgentIdleClock } = await import('../../../../src/main/util/system-activity');
  vi.useFakeTimers();
  await getAgentIdleClock();
  return {
    suspend: () => h.powerCallbacks.get('suspend')!(),
    resume: () => h.powerCallbacks.get('resume')!(),
  };
}

it('isolates concurrent Agent idle allowances across sleep and releases both sessions for new work', async () => {
  const power = await prepareSleepCase();
  const channels = [controlledRawEvents(), controlledRawEvents()];
  let next = 0;
  h.makeStream = () => channels[next++].stream();
  const controller = new AbortController();
  const ended = [false, false];
  const runs = channels.map((_, index) => drain({ sessionId: `gmember-concurrent-${index}`, idleTimeout: 1, abortSignal: controller.signal })
    .then(result => { ended[index] = true; return result; }));
  try {
    await vi.advanceTimersByTimeAsync(200);
    expect(h.runStreamCalls).toBe(2);
    power.suspend();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ended).toEqual([false, false]);
    power.resume();
    channels[0].push({ type: 'text_delta', text: 'New result' });
    await vi.advanceTimersByTimeAsync(799);
    expect(ended).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(199);
    expect(ended[0]).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toEqual([true, true]);
    const results = await Promise.all(runs);
    expect(results.map(result => result.events.filter(event => event.type === 'error'))).toEqual([
      [expect.objectContaining({ failureCode: 'idle_timeout', failurePhase: 'model_text' })],
      [expect.objectContaining({ failureCode: 'idle_timeout', failurePhase: 'provider_wait' })],
    ]);
    h.makeStream = async function* () { yield completedEvent('fresh work'); };
    for (const index of [0, 1]) {
      const result = await drain({ sessionId: `gmember-concurrent-${index}`, idleTimeout: 1 });
      expect(result.events.filter(event => event.type === 'error')).toEqual([]);
      expect(result.events.find(event => event.type === 'final')).toMatchObject({ text: 'fresh work' });
    }
    expect(h.runStreamCalls).toBe(4);
    expect(h.logEntries.filter(entry => entry.level === 'error')).toEqual([]);
    expect(h.logEntries.filter(entry => entry.level === 'warn').map(entry => entry.message)).toEqual([
      'idle-watchdog fired; aborting and releasing locks', 'idle-watchdog fired; aborting and releasing locks',
    ]);
  } finally { power.resume(); controller.abort(); channels.forEach(channel => channel.close()); await Promise.all(runs); }
});

it('renews only substantive tool progress across repeated sleep and ignores later UI heartbeats', async () => {
  const power = await prepareSleepCase();
  const channel = controlledRawEvents();
  channel.push({ type: 'tool_start', id: 'work', name: 'bash', input: {} });
  h.makeStream = () => channel.stream();
  const controller = new AbortController();
  let ended = false;
  const run = drain({ idleTimeout: 1, abortSignal: controller.signal }).then(value => { ended = true; return value; });
  try {
    await vi.advanceTimersByTimeAsync(400);
    power.suspend(); power.suspend();
    await vi.advanceTimersByTimeAsync(5000);
    power.resume(); power.resume();
    expect(ended).toBe(false);
    channel.push({ type: 'tool_progress', id: 'work', name: 'bash', message: 'Saved a result' });
    await vi.advanceTimersByTimeAsync(500);
    // Resume arrives before the old timer is delivered this time.
    power.suspend(); vi.setSystemTime(Date.now() + 5000); power.resume();
    channel.push({ type: 'tool_progress', id: 'work', name: 'bash', message: 'Still running', data: { heartbeat: true } });
    await vi.advanceTimersByTimeAsync(649);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
    const { events } = await run;
    expect(events.filter(event => event.type === 'error')).toEqual([
      expect.objectContaining({ failureCode: 'idle_timeout', failurePhase: 'tool' }),
    ]);
    expect(h.runStreamCalls).toBe(1);
    expect(h.logEntries.filter(entry => entry.level === 'error')).toEqual([]);
    expect(h.logEntries.filter(entry => entry.level === 'warn').map(entry => entry.message))
      .toEqual(['idle-watchdog fired; aborting and releasing locks']);
  } finally { power.resume(); controller.abort(); channel.close(); await run; }
});

it('keeps overlapping user waits paused through sleep until the last tool resumes', async () => {
  const power = await prepareSleepCase();
  const channel = controlledRawEvents();
  for (const id of ['first', 'second']) channel.push(
    { type: 'tool_start', id, name: 'bash', input: {} },
    { type: 'tool_progress', id, name: 'bash', message: 'Waiting for input', data: { heartbeat: true, userAction: true } },
  );
  h.makeStream = () => channel.stream();
  const controller = new AbortController();
  let ended = false;
  const run = drain({ idleTimeout: 1, abortSignal: controller.signal }).then(value => { ended = true; return value; });
  try {
    await vi.advanceTimersByTimeAsync(200);
    power.suspend(); await vi.advanceTimersByTimeAsync(5000); power.resume();
    channel.push({ type: 'tool_progress', id: 'first', name: 'bash', message: 'Running', data: { heartbeat: true } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(ended).toBe(false);
    channel.push({ type: 'tool_progress', id: 'second', name: 'bash', message: 'Running', data: { heartbeat: true } });
    await vi.advanceTimersByTimeAsync(1149);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
    const { events } = await run;
    expect(events.filter(event => event.type === 'error')).toEqual([
      expect.objectContaining({ failureCode: 'idle_timeout', failurePhase: 'tool' }),
    ]);
    expect(h.runStreamCalls).toBe(1);
    expect(h.logEntries.filter(entry => entry.level === 'error')).toEqual([]);
    expect(h.logEntries.filter(entry => entry.level === 'warn').map(entry => entry.message))
      .toEqual(['idle-watchdog fired; aborting and releasing locks']);
  } finally { power.resume(); controller.abort(); channel.close(); await run; }
});

it('hands timeout ownership back from mixed tools to delegation and then to the provider after sleep', async () => {
  const power = await prepareSleepCase();
  const channel = controlledRawEvents();
  channel.push(
    { type: 'tool_start', id: 'child', name: 'run_worker', input: {}, executionTimeoutOwner: 'executor' },
    { type: 'tool_start', id: 'ordinary', name: 'bash', input: {} },
  );
  h.makeStream = () => channel.stream();
  const controller = new AbortController();
  let ended = false;
  const run = drain({ idleTimeout: 1, abortSignal: controller.signal }).then(value => { ended = true; return value; });
  try {
    await vi.advanceTimersByTimeAsync(200);
    power.suspend(); await vi.advanceTimersByTimeAsync(5000); power.resume();
    expect(ended).toBe(false);
    channel.push({ type: 'tool_end', id: 'ordinary', name: 'bash', result: 'done', isError: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(ended).toBe(false);
    channel.push({ type: 'tool_end', id: 'child', name: 'run_worker', result: 'done', isError: false });
    await vi.advanceTimersByTimeAsync(999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
    const { events } = await run;
    expect(events.filter(event => event.type === 'error')).toEqual([
      expect.objectContaining({ failureCode: 'idle_timeout', failurePhase: 'provider_wait' }),
    ]);
    expect(h.runStreamCalls).toBe(1);
    expect(h.logEntries.filter(entry => entry.level === 'error')).toEqual([]);
    expect(h.logEntries.filter(entry => entry.level === 'warn').map(entry => entry.message))
      .toEqual(['idle-watchdog fired; aborting and releasing locks']);
  } finally { power.resume(); controller.abort(); channel.close(); await run; }
});

it('lets the real inner tool watchdog recover after sleep before the host backstop can terminate the turn', async () => {
  const power = await prepareSleepCase();
  const { AgentRunner, ProviderRegistry, createConfig, defineTool } = await import('#core-agent');
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const requests: import('#core-agent').Message[][] = [];
  const provider: import('#core-agent').LLMProvider = {
    id: 'mock', name: 'Mock', async validateAuth() { return true; },
    async complete() { throw new Error('Unexpected completion'); },
    async *stream(params) {
      requests.push(structuredClone(params.messages));
      const content: import('#core-agent').MessageContent[] = requests.length === 1
        ? [{ type: 'tool_use', id: 'wedged', name: 'sleep_tool', input: {} }]
        : [{ type: 'text', text: 'Reported the tool failure' }];
      yield { type: 'message_start' };
      yield { type: 'message_end', content, stopReason: requests.length === 1 ? 'tool_use' : 'end_turn',
        model: 'mock-model', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    },
  };
  const providers = new ProviderRegistry();
  providers.registerFactory('mock', () => provider);
  let toolSignal: AbortSignal | undefined;
  const execute = vi.fn(async (_input, ctx: import('#core-agent').ToolContext) => {
    toolSignal = ctx.signal;
    started();
    return await new Promise<import('#core-agent').ToolResult>((_resolve, reject) => {
      ctx.signal?.addEventListener('abort', () => reject(new Error('fixture tool cancelled')), { once: true });
    });
  });
  const rawEvents: import('#core-agent').AgentRunEvent[] = [];
  h.makeStream = async function* () {
    const runner = new AgentRunner({
      config: createConfig({ agent: { defaultProvider: 'mock', defaultModel: 'mock-model', toolIdleTimeoutMs: h.lastBuildRunnerParams?.toolIdleTimeoutMs as number } }),
      providers, idleNow: h.lastBuildRunnerParams?.idleNow as () => number,
      tools: [defineTool({ name: 'sleep_tool', description: 'Controlled unresponsive tool', inputSchema: { type: 'object' }, execute })],
    });
    for await (const event of runner.runStream({ message: 'Run once', signal: h.lastRunStreamParams?.signal as AbortSignal })) {
      rawEvents.push(event); yield event;
    }
  };
  const controller = new AbortController();
  const run = drain({ idleTimeout: 1, abortSignal: controller.signal });
  try {
    await ready;
    await vi.advanceTimersByTimeAsync(200);
    power.suspend(); await vi.advanceTimersByTimeAsync(5000); power.resume();
    await vi.advanceTimersByTimeAsync(799);
    expect(toolSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { events } = await run;
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events.find(event => event.type === 'final')).toMatchObject({ text: 'Reported the tool failure' });
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(rawEvents.filter(event => event.type === 'tool_end')).toEqual([
      expect.objectContaining({ isError: true, errorCode: 'tool_execution_stalled' }),
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[1].flatMap(message => message.content).filter(content => content.type === 'tool_result')).toEqual([
      expect.objectContaining({ toolUseId: 'wedged', isError: true, content: expect.stringContaining('stalled after 1000ms') }),
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(h.logEntries.filter(entry => entry.message === 'idle-watchdog fired; aborting and releasing locks')).toEqual([]);
    expect(h.logEntries.filter(entry => entry.level === 'error')).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(vi.getTimerCount()).toBe(0);
  } finally { power.resume(); controller.abort(); await run; }
});


it('keeps local provider failure summaries bounded, content-free and separate from cancellation', async () => {
  h.makeStream = async function* () {
    const report = h.lastBuildRunnerParams!.onRequestFailure as (failure: unknown) => void;
    report({ phase: 'PRIVATE_PHASE', code: 'PRIVATE_CODE', elapsedMs: Infinity, httpStatus: 700,
      source: 'PRIVATE_SOURCE', lastEvent: 'PRIVATE_EVENT', requestSequence: -1, aborted: false });
    report({ phase: 'before_response', code: 'rate_limit_error', elapsedMs: 500,
      source: 'http', lastEvent: 'none', requestSequence: 2, httpStatus: 429, aborted: true });
    yield completedEvent('recovered');
  };
  const { events } = await drain({ message: 'PRIVATE_USER_INPUT' });
  expect(events.filter(event => event.type === 'final').map(event => event.text)).toEqual(['recovered']);
  const finish = h.logEntries.find(entry => entry.message === 'model turn finish')!;
  expect(finish.data!.diagnostics).toMatchObject({ providerRequestFailures: {
    provider_failure_breakdown_version: 1, provider_failure_unknown_count: 1,
    provider_request_failure_count: 1, provider_request_abort_count: 1,
    provider_request_failure_ms: 0, provider_last_failure_code: 'unknown',
    provider_last_failure_phase: 'unknown', provider_last_failure_source: 'unknown',
    provider_last_failure_event: 'unknown', provider_last_failure_request_sequence: 0,
  } });
  expect((finish.data!.diagnostics as any).providerRequestFailures).not.toHaveProperty('provider_last_failure_http_status');
  expect(JSON.stringify(h.logEntries)).not.toContain('PRIVATE_');
});

describe('local provider failure context through the model client', () => {
  const chromiumCodes = [
    'ERR_EMPTY_RESPONSE', 'ERR_SSL_PROTOCOL_ERROR', 'ERR_CONNECTION_CLOSED',
    'ERR_CONNECTION_RESET', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_TIMED_OUT',
    'ERR_TIMED_OUT', 'ERR_NAME_NOT_RESOLVED', 'ERR_INTERNET_DISCONNECTED',
    'ERR_NETWORK_CHANGED', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED',
    'ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_DATE_INVALID', 'ERR_CERT_COMMON_NAME_INVALID',
  ];
  const receipt = (extra: Record<string, unknown> = {}) => ({ phase: 'after_response',
    code: 'invalid_request_error', elapsedMs: 5, httpStatus: 400, source: 'http',
    lastEvent: 'toolcall_delta', requestSequence: 1, aborted: false, ...extra });
  async function reportOnce(failure: Record<string, unknown>) {
    h.makeStream = async function* () {
      (h.lastBuildRunnerParams!.onRequestFailure as (failure: unknown) => void)(failure);
      yield completedEvent('recovered');
    };
    const { events } = await drain({});
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events.find(event => event.type === 'final')).toMatchObject({ text: 'recovered' });
    expect(h.runStreamCalls).toBe(1);
    const warnings = h.logEntries.filter(entry => entry.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toBe('provider request failed');
    return warnings[0].data!;
  }

  it.each(chromiumCodes)('retains %s in the local warning and run summary', async code => {
    const data = await reportOnce(receipt({ code, source: 'transport', phase: 'before_response', httpStatus: undefined }));
    expect(data).toMatchObject({ provider_last_failure_code: code.toLowerCase(),
      provider_attempt_failure_count: 1, provider_request_failure_count: 1 });
    const finish = h.logEntries.find(entry => entry.message === 'model turn finish')!.data!;
    expect((finish.diagnostics as any).providerRequestFailures).toMatchObject({
      provider_last_failure_code: code.toLowerCase(), provider_request_failure_count: 1,
    });
  });

  it.each(['openai-completions', 'openai-responses'])('keeps the portable %s argument failure shape without its content', async api => {
    const data = await reportOnce(receipt({ toolArguments: { version: 1,
      code: 'tool_arguments_invalid', api, stop_reason: 'tool_use', stream_json: 'non_strict',
      json_root: 'invalid_json', stream_chars: 42, stream_chunks: 2,
      arguments: 'PRIVATE_ARGUMENT', argumentsError: 'PRIVATE_ERROR', tool: 'PRIVATE_TOOL' } }));
    expect(data.tool_arguments).toEqual({ version: 1, code: 'tool_arguments_invalid', api,
      stop_reason: 'tool_use', stream_json: 'non_strict', json_root: 'invalid_json',
      stream_chars: 42, stream_chunks: 2 });
    expect(JSON.stringify(h.logEntries)).not.toContain('PRIVATE_');
  });

  it('preserves bounded argument, Responses and budget facts through the real log redactor', async () => {
    const rows = Array.from({ length: 4 }, (_, i) => ({ i, kind: 'reasoning', origin: 'observed',
      source_sequence: 2, wire_status: 'in_progress', history_status: 'incomplete',
      source_status: 'completed', source_response_status: 'completed', same_model: true,
      source_request_ref: 'a'.repeat(32), private: 'PRIVATE_STATUS' }));
    // An enormous history must not be traversed beyond the four-row contract.
    Object.defineProperty(rows, 4, { get() { throw new Error('PRIVATE_EXTRA_ROW'); } });
    rows.length = 1_000_000;
    const data = await reportOnce(receipt({ requestRef: 'b'.repeat(32),
      toolArguments: { version: 1, code: 'tool_arguments_invalid', api: 'openai-responses',
        stop_reason: 'max_tokens', stream_json: 'non_strict', json_root: 'invalid_json',
        stream_chars: 2_000_000_000, stream_chunks: 8, arguments: 'PRIVATE_ARGUMENTS' },
      responsesStatus: { version: 1, input_count: 9, prefix_limit: 6, rejected_index: 2,
        rejected_field: 'status', rows, private: 'PRIVATE_STATUS' },
      contextBudget: { version: 1, estimated_input_tokens: 14_000, output_reservation: 32_000,
        compaction_before_tokens: 28_000, compaction_after_tokens: 12_000,
        compaction_attempts: 1, compaction_failures: 0, input_ceiling_tokens: 2_000_000_000,
        estimate_source: 'anchored', window_source: 'catalog', emergency_result: 'not_needed',
        private: 'PRIVATE_BUDGET' }, contextWindow: 128_000, outputLimit: 1_000,
    }));
    const { redact } = await vi.importActual<typeof import('../../../../src/main/logger')>('../../../../src/main/logger');
    const [, logged] = redact(['provider request failed', data]) as [string, any];
    expect(logged.tool_arguments).toEqual({ version: 1, code: 'tool_arguments_invalid',
      api: 'openai-responses', stop_reason: 'max_tokens', stream_json: 'non_strict',
      json_root: 'invalid_json', stream_chars: 1_000_000_000, stream_chunks: 8 });
    expect(logged.responses_status).toEqual({ version: 1, input_count: 9, prefix_limit: 6,
      rejected_index: 2, rejected_field: 'status', rows: Array.from({ length: 4 }, (_, i) => ({
        i, kind: 'reasoning', origin: 'observed', source_sequence: 2,
        wire_status: 'in_progress', history_status: 'incomplete', source_status: 'completed',
        source_response_status: 'completed', same_model: true,
      })) });
    expect(logged.context_budget).toEqual({ version: 1, estimated_input_tokens: 14_000,
      output_reservation: 32_000, compaction_before_tokens: 28_000, compaction_after_tokens: 12_000,
      compaction_attempts: 1, compaction_failures: 0, input_ceiling_tokens: 1_000_000_000,
      estimate_source: 'anchored', window_source: 'catalog', emergency_result: 'not_needed' });
    expect(logged).toMatchObject({ context_window: 128_000, output_limit: 1_000 });
    expect(JSON.stringify(h.logEntries)).not.toContain('PRIVATE_');
    expect(JSON.stringify(h.logEntries)).not.toContain('a'.repeat(32));
    expect(JSON.stringify(h.logEntries)).not.toContain('b'.repeat(32));
    expect(data).not.toHaveProperty('request_ref');
    const finish = h.logEntries.find(entry => entry.message === 'model turn finish')!.data!;
    expect((finish.diagnostics as any).providerRequestFailures).not.toHaveProperty('context_budget');
  });

  it('rejects unregistered enums and non-numeric look-alikes without logging their content', async () => {
    const data = await reportOnce(receipt({
      toolArguments: { version: 1, code: 'tool_arguments_invalid', api: 'PRIVATE_API',
        stop_reason: 'PRIVATE_REASON', stream_json: 'PRIVATE_JSON', json_root: 'PRIVATE_ROOT',
        stream_chars: 'PRIVATE_COUNT', stream_chunks: -1 },
      responsesStatus: { version: 1, input_count: -1, prefix_limit: Infinity,
        rejected_index: 'PRIVATE_INDEX', rejected_field: 'PRIVATE_FIELD', rows: [null, [], {
          kind: 'PRIVATE_KIND', origin: 'PRIVATE_ORIGIN', i: 1.5, source_sequence: -1,
          wire_status: 'PRIVATE_STATE', same_model: 'PRIVATE_BOOL', source_request_ref: 'c'.repeat(32),
        }] },
      contextBudget: { version: 1, estimated_input_tokens: 'PRIVATE_COUNT', output_reservation: -1,
        estimate_source: 'PRIVATE_SOURCE', emergency_result: 'PRIVATE_RESULT' },
      contextWindow: 'PRIVATE_WINDOW', outputLimit: Infinity,
    }));
    expect(data.tool_arguments).toEqual({ version: 1, code: 'tool_arguments_invalid',
      api: 'unknown', stop_reason: 'unknown', stream_json: 'unobserved', json_root: 'unobserved' });
    expect(data.responses_status).toEqual({ version: 1,
      rows: [{ kind: 'other', origin: 'unobserved', wire_status: 'other_string' }] });
    expect(data.context_budget).toEqual({ version: 1 });
    expect(data).not.toHaveProperty('context_window');
    expect(data).not.toHaveProperty('output_limit');
    expect(JSON.stringify(h.logEntries)).not.toMatch(/PRIVATE_|cccccccccccccccccccccccccccccccc/);
  });

  it.each([null, [], 'PRIVATE_TEXT', { version: 2 }, { version: '1', code: 'tool_arguments_invalid' }])
  ('omits malformed diagnostic envelopes (%#)', async value => {
    const data = await reportOnce(receipt({ toolArguments: value, responsesStatus: value, contextBudget: value }));
    for (const key of ['tool_arguments', 'responses_status', 'context_budget']) expect(data[key]).toBeUndefined();
    expect(JSON.stringify(h.logEntries)).not.toContain('PRIVATE_');
  });

  it('does not inspect optional failure context during cancellation', async () => {
    const read = vi.fn(() => { throw new Error('PRIVATE_CANCELLED_CONTEXT'); });
    const metadata = new Proxy({}, { get: read });
    const data = await reportOnce(receipt({ aborted: true, toolArguments: metadata,
      responsesStatus: metadata, contextBudget: metadata, contextWindow: 128_000, outputLimit: 1_000 }));
    expect(read).not.toHaveBeenCalled();
    for (const key of ['tool_arguments', 'responses_status', 'context_budget', 'context_window', 'output_limit'])
      expect(data[key]).toBeUndefined();
    expect(data.aborted).toBe(true);
    const finish = h.logEntries.find(entry => entry.message === 'model turn finish')!.data!;
    expect((finish.diagnostics as any).providerRequestFailures).toEqual({ provider_request_abort_count: 1 });
  });

  it('keeps diagnostic accessors from changing a recovered model outcome', async () => {
    const metadata = new Proxy({}, { get() { throw new Error('PRIVATE_METADATA'); } });
    const data = await reportOnce(receipt({ toolArguments: metadata, responsesStatus: metadata, contextBudget: metadata }));
    expect(JSON.stringify(data)).not.toContain('PRIVATE_');
  });
});

it.each(['aborted', 'completed'] as const)('reports observed cache usage and keeps three local high-write requests when %s', async (status) => {
  const { redact } = await vi.importActual<typeof import('../../../../src/main/logger')>('../../../../src/main/logger');
  const controller = new AbortController();
  h.makeStream = async function* () {
    const observe = h.lastBuildRunnerParams!.onRequestUsage as (usage: object, position: object) => void;
    const failure = h.lastBuildRunnerParams!.onRequestFailure as (failure: object) => void;
    failure({ phase: 'before_request', source: 'payload', lastEvent: 'none', aborted: false,
      code: 'context_capacity_insufficient', elapsedMs: 0, requestRound: 2, contextBudget: { version: 1, candidate_index: 1 } });
    for (const [index, cacheWriteTokens] of [10, 1000, 30, 40, 0].entries()) {
      const usage = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 4000, cacheWriteTokens };
      observe(usage, { requestRound: index + 1, candidateIndex: 2, attempt: 1 });
      yield { type: 'provider_call', outcome: 'completed', durationMs: 1, usage };
    }
    if (status === 'aborted') controller.abort();
    else yield completedEvent('finished');
  };
  await drain({ abortSignal: controller.signal });
  const finish = redact(h.logEntries.find(row => row.message === 'model turn finish')?.data) as Record<string, unknown>;
  expect(finish.top_cache_write_requests).toEqual([
    { request_round: 2, candidate_index: 2, attempt: 1, cache_write_tokens: 1000, cache_read_tokens: 4000, input_tokens: 7 },
    { request_round: 4, candidate_index: 2, attempt: 1, cache_write_tokens: 40, cache_read_tokens: 4000, input_tokens: 7 },
    { request_round: 3, candidate_index: 2, attempt: 1, cache_write_tokens: 30, cache_read_tokens: 4000, input_tokens: 7 },
  ]);
  expect(finish.observed_usage_only).toBe(status === 'aborted' ? true : undefined);
  expect(finish.diagnostics).toMatchObject({ usage: status === 'aborted'
    ? { inputTokens: 35, outputTokens: 15, cacheReadTokens: 20000, cacheWriteTokens: 1080 }
    : { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  expect(h.logEntries.find(row => row.message === 'provider request failed')?.data).toMatchObject({ request_round: 2 });
});
