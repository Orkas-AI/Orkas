import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setTimeout as realDelay } from 'node:timers/promises';
import { AgentRunner, createConfig, createPiProvider, defineTool, ProviderError, ProviderRegistry, RateLimitError,
  type AgentRunEvent, type CompletionParams, type StreamEvent } from '#core-agent';
import { createRotatingProvider } from '../../../../src/main/model/core-agent/rotating-provider';
import { _clearAll } from '../../../../src/main/model/core-agent/profile-cooldown';

const realNow = performance.now.bind(performance);
const waitForIo = realDelay;

async function driveFixtureTimers<T>(operation: Promise<T>): Promise<T> {
  let settled = false;
  const markSettled = () => { settled = true; };
  void operation.then(markSettled, markSettled);
  const deadline = realNow() + 5_000;
  while (!settled && realNow() < deadline) {
    // A fixed turn count can expire before the OS finishes one asynchronous read.
    await waitForIo(1);
    await vi.runAllTimersAsync();
  }
  expect(settled, 'provider fixture did not settle').toBe(true);
  return operation;
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { _clearAll(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function task(failures: unknown[], options: { signal?: AbortSignal; onRetry?: () => void; maxRetries?: number; incompleteTool?: boolean; secondEpisode?: boolean; offlinePrimary?: boolean } = {}) {
  let calls = 0, writes = 0, fallbacks = 0, offlineCalls = 0;
  const contexts: CompletionParams['messages'][] = [];
  const callTimes: number[] = [];
  const provider = {
    id: 'fixture', name: 'Fixture',
    async complete() { throw new Error('unused'); },
    async validateAuth() { return true; },
    async *stream(params: CompletionParams): AsyncIterable<StreamEvent> {
      contexts.push(JSON.parse(JSON.stringify(params.messages)));
      calls++;
      callTimes.push(Date.now());
      if (calls === 1) {
        yield { type: 'message_end', stopReason: 'tool_use', model: 'fixture-model',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          content: [{ type: 'tool_use', id: 'write-once', name: 'save_record', input: {} }] };
        return;
      }
      const error = failures[calls - 2];
      if (options.secondEpisode && calls === 3) {
        yield { type: 'message_end', stopReason: 'tool_use', model: 'fixture-model',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          content: [{ type: 'tool_use', id: 'write-second', name: 'save_record', input: {} }] };
        return;
      }
      if (error) {
        if (options.incompleteTool) {
          yield { type: 'tool_use_start', id: 'unfinished-call', name: 'save_record' };
          yield { type: 'tool_use_delta', id: 'unfinished-call', input: '{"record":' };
        } else yield { type: 'text_delta', text: 'Interrupted draft.' };
        throw error;
      }
      yield { type: 'text_delta', text: 'Completed summary.' };
      yield { type: 'message_end', stopReason: 'end_turn', model: 'fixture-model',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: [{ type: 'text', text: 'Completed summary.' }] };
    },
  };
  const rotating = createRotatingProvider({ providerId: 'fixture', networkRetryDelayMs: () => 0, candidates: [
    ...(options.offlinePrimary ? [{
      profileId: 'recovery-a', providerId: 'fixture', modelId: 'offline',
      build: async () => ({
        ...provider,
        async *stream(): AsyncIterable<StreamEvent> {
          offlineCalls++;
          throw Object.assign(new Error('connection dropped'), { code: 'ECONNRESET' });
        },
      }),
    }] : []), {
    profileId: 'recovery-a', providerId: 'fixture', modelId: 'fixture-model', build: async () => provider,
  }, {
    profileId: 'recovery-b', providerId: 'fixture', modelId: 'other-model',
    build: async () => { fallbacks++; throw new Error('must keep the committed model'); },
  }] });
  const registry = new ProviderRegistry();
  registry.registerFactory('fixture', () => rotating);
  const runner = new AgentRunner({ config: createConfig({ agent: {
    defaultProvider: 'fixture', defaultModel: 'fixture-model', maxRetries: options.maxRetries ?? 3,
  } }), providers: registry, evolution: { enabled: false }, tools: [defineTool({
    name: 'save_record', description: 'Save fixture record', inputSchema: { type: 'object', properties: {} },
    async execute() { writes++; return { content: `saved-receipt-${writes}` }; },
  })] });
  const events: AgentRunEvent[] = [];
  return {
    runner, contexts, events, callTimes, offlineCalls: () => offlineCalls,
    counts: () => ({ calls, writes, fallbacks }),
    async run() {
      const draining = (async () => {
        for await (const event of runner.runStream({ message: options.secondEpisode
          ? 'Save two records and report their outcomes.' : 'Save a record and report its outcome.', signal: options.signal })) {
          events.push(event);
          if (event.type === 'retry') options.onRetry?.();
        }
      })();
      await driveFixtureTimers(draining);
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      expect(events.at(-1)?.type).toBe('done');
      expect(writes).toBe(options.secondEpisode ? 2 : 1);
      expect(fallbacks).toBe(0);
      return events.at(-1) as Extract<AgentRunEvent, { type: 'done' }>;
    },
  };
}

it('finishes the tool round on the working model of the same credential', async () => {
  const t = task([], { offlinePrimary: true });
  expect((await t.run()).result.text).toBe('Completed summary.');
  expect(t.offlineCalls()).toBe(4);
  expect(t.counts()).toEqual({ calls: 2, writes: 1, fallbacks: 0 });
  expect(JSON.stringify(t.contexts[1])).toContain('saved-receipt-1');
});

it.each([0, 25_000, 59_999, 60_000])('recovers on the same model with the completed receipt after %s ms', async delay => {
  const t = task([new RateLimitError('limited', delay)]);
  const final = await t.run();
  expect(final.result.text).toBe('Completed summary.');
  expect(t.counts().calls).toBe(3);
  expect(t.events.filter(event => event.type === 'retry')).toMatchObject([{ waitMs: delay }]);
  expect(t.callTimes[2] - t.callTimes[1]).toBeGreaterThanOrEqual(delay);
  expect(JSON.stringify(t.contexts[2])).toContain('saved-receipt-1');
  expect(JSON.stringify(t.contexts[2])).not.toContain('Interrupted draft.');
});

it.each([
  [503, { headers: { 'Retry-After': '10' } }, 10_000],
  [502, { response: { headers: { 'retry-after-ms': '2300' } } }, 2300],
  [500, { retryAfterMs: 0 }, 0],
  [504, { retry_after_ms: 60_000 }, 60_000],
] as const)('honors the service delay after a partial HTTP %s response', async (status, hint, delay) => {
  const t = task([Object.assign(new Error('interrupted'), { status }, hint)]);
  expect((await t.run()).result.text).toBe('Completed summary.');
  expect(t.events.filter(e => e.type === 'retry')).toMatchObject([{ waitMs: delay, resetDraft: true }]);
  expect(t.callTimes[2] - t.callTimes[1]).toBeGreaterThanOrEqual(delay);
  expect(JSON.stringify(t.contexts[2])).toContain('saved-receipt-1');
  expect(JSON.stringify(t.contexts[2])).not.toContain('Interrupted draft.');
});

it('waits until the supplied HTTP date, including after an earlier retry', async () => {
  vi.setSystemTime(new Date('2026-12-17T08:00:00Z'));
  const t = task([
    Object.assign(new Error('overloaded'), { status: 503, retryAfterMs: 10_000 }),
    Object.assign(new Error('busy'), { status: 502, headers: { 'retry-after': 'Thu, 17 Dec 2026 08:00:30 GMT' } }),
  ]);
  expect((await t.run()).result.text).toBe('Completed summary.');
  expect(t.events.filter(e => e.type === 'retry')).toMatchObject([{ waitMs: 10_000 }, { waitMs: 20_000 }]);
});

it('preserves the HTTP error without retrying early when the first hint exceeds the budget', async () => {
  const t = task([Object.assign(new Error('interrupted'), { status: 503, retryAfterMs: 60_001 })]);
  expect((await t.run()).result.meta.error).toMatchObject({ statusCode: 503, message: 'interrupted' });
  expect(t.events.some(e => e.type === 'retry')).toBe(false);
  expect(t.counts().calls).toBe(2);
});

it('stops on the original service error when its wait exceeds the remaining budget', async () => {
  const t = task([new RateLimitError('limited', 35_000),
    Object.assign(new Error('interrupted'), { status: 503, retryAfterMs: 25_001 })]);
  const final = await t.run();
  expect(t.counts().calls).toBe(3);
  expect(t.events.filter(e => e.type === 'retry')).toMatchObject([{ waitMs: 35_000 }]);
  expect(final.result.meta.error?.statusCode).toBe(503);
});

it('does not retry a permanent rejection just because it carries a delay', async () => {
  const t = task([Object.assign(new Error('invalid'), { status: 400, retryAfterMs: 3000 })]);
  expect((await t.run()).result.meta.error?.statusCode).toBe(400);
  expect(t.events.some(e => e.type === 'retry')).toBe(false);
  expect(t.counts().calls).toBe(2);
});

it('rearms the recovery allowance only after a completed model round', async () => {
  const t = task([new RateLimitError('limited', 40_000), undefined, new RateLimitError('limited', 40_000)],
    { secondEpisode: true });
  expect((await t.run()).result.text).toBe('Completed summary.');
  expect(t.counts().calls).toBe(5);
  expect(t.events.filter(event => event.type === 'retry')).toHaveLength(2);
  expect(JSON.stringify(t.contexts[4])).toContain('saved-receipt-1');
  expect(JSON.stringify(t.contexts[4])).toContain('saved-receipt-2');
});

it('discards an incomplete tool proposal while keeping earlier completed work', async () => {
  const t = task([new RateLimitError('limited', 1)], { incompleteTool: true });
  expect((await t.run()).result.text).toBe('Completed summary.');
  expect(JSON.stringify(t.contexts[2])).not.toContain('unfinished-call');
  expect(t.counts().writes).toBe(1);
});

it('shares a three-retry cap even when the outer runner allows more attempts', async () => {
  const t = task(Array.from({ length: 8 }, () => new RateLimitError('limited', 1)), { maxRetries: 9 });
  const final = await t.run();
  expect(t.counts().calls).toBe(5); // One tool round plus initial generation and three retries.
  expect(t.events.filter(event => event.type === 'retry')).toHaveLength(3);
  expect(final.result.meta.error?.code).toBe('PROVIDER_RATE_LIMIT_EXHAUSTED');
  expect(t.runner.getSession().getSerializedContextState()?.activeTurn).toBeTruthy();
});

it('allows exactly 60 seconds of accumulated wait and stops at the next limit', async () => {
  const t = task(Array.from({ length: 5 }, () => new RateLimitError('limited', 20_000)));
  const final = await t.run();
  const retries = t.events.filter(event => event.type === 'retry');
  expect(retries).toHaveLength(3);
  expect(retries.reduce((sum, event) => sum + (event.waitMs ?? 0), 0)).toBe(60_000);
  expect(t.counts().calls).toBe(5);
  expect(final.result.meta.error?.code).toBe('PROVIDER_RATE_LIMIT_EXHAUSTED');
});

it('never retries earlier than a Retry-After beyond the remaining wait budget', async () => {
  const t = task([new RateLimitError('limited', 60_001)]);
  const final = await t.run();
  expect(t.events.some(event => event.type === 'retry')).toBe(false);
  expect(t.counts().calls).toBe(2);
  expect(final.result.meta.error?.code).toBe('PROVIDER_RATE_LIMIT_EXHAUSTED');
});

it.each([undefined, -1, NaN, Infinity])('uses bounded backoff for an absent/malformed delay: %s', async delay => {
  const t = task([new RateLimitError('limited', delay)]);
  expect((await t.run()).result.text).toBe('Completed summary.');
  const retry = t.events.find(event => event.type === 'retry');
  expect(retry?.type === 'retry' && retry.waitMs).toBeGreaterThan(0);
  expect(retry?.type === 'retry' && retry.waitMs).toBeLessThanOrEqual(60_000);
});

it('cancels during recovery without dispatching another model request', async () => {
  const controller = new AbortController();
  const t = task([new RateLimitError('limited', 30_000)], {
    signal: controller.signal, onRetry: () => controller.abort(new Error('user stopped')),
  });
  expect((await t.run()).result.meta.aborted).toBe(true);
  expect(t.counts().calls).toBe(2);
});

it.each([new RateLimitError('limited', 30_000), Object.assign(new Error('unavailable'), { status: 503, retryAfterMs: 30_000 })])
('interrupts an already pending recovery wait for %s', async error => {
  const controller = new AbortController();
  const t = task([error], {
    signal: controller.signal, onRetry: () => { setTimeout(() => controller.abort(new Error('user stopped')), 5000); },
  });
  expect((await t.run()).result.meta.aborted).toBe(true);
  expect(t.counts().calls).toBe(2);
});

it('uses a caller retry budget smaller than the default cap', async () => {
  const t = task([new RateLimitError('limited', 1), new RateLimitError('limited', 1)], { maxRetries: 1 });
  expect((await t.run()).result.meta.error?.code).toBe('PROVIDER_RATE_LIMIT_EXHAUSTED');
  expect(t.events.filter(event => event.type === 'retry')).toHaveLength(1);
  expect(t.counts().calls).toBe(3);
});

it('honors an explicit zero retry budget', async () => {
  const t = task([new RateLimitError('limited', 1)], { maxRetries: 0 });
  expect((await t.run()).result.meta.error).toBeTruthy();
  expect(t.events.some(event => event.type === 'retry')).toBe(false);
  expect(t.counts().calls).toBe(2);
});

it.each(['PROVIDER_OUTPUT_UNCERTAIN', 'TASK_TOKEN_LIMIT_REACHED', 'SESSION_PERSISTENCE_FAILED'])
('never makes a terminal failure recoverable through a rate-limit cause: %s', async code => {
  const error = Object.assign(new Error('terminal fixture failure'), { code, cause: new RateLimitError('limited', 1) });
  const t = task([error]);
  expect((await t.run()).result.meta.error?.code).toBe(code);
  expect(t.events.some(event => event.type === 'retry')).toBe(false);
  expect(t.counts().calls).toBe(2);
});

it('keeps the shared attempt budget when a rate-limit recovery meets a transient 503', async () => {
  const t = task([new RateLimitError('limited', 1), new ProviderError('unavailable', 'fixture', 503)]);
  expect((await t.run()).result.text).toBe('Completed summary.');
  expect(t.counts().calls).toBe(4);
  expect(t.events.filter(event => event.type === 'retry')).toHaveLength(2);
});

it('stops recovery when the next attempt is rejected for authentication', async () => {
  const t = task([new RateLimitError('limited', 1), Object.assign(new Error('sign in'), { status: 401 })]);
  expect((await t.run()).result.meta.error).toBeTruthy();
  expect(t.counts().calls).toBe(3);
  expect(t.events.filter(event => event.type === 'retry')).toHaveLength(1);
});

it('keeps the same model after a retry is throttled before producing its first delta', async () => {
  const throttled = new RateLimitError('limited', 1);
  let calls = 0, fallbacks = 0;
  const primary = {
    id: 'fixture', name: 'Fixture', async complete() { throw new Error('unused'); }, async validateAuth() { return true; },
    async *stream(): AsyncIterable<StreamEvent> {
      calls++;
      if (calls === 1) yield { type: 'text_delta', text: 'partial' };
      if (calls <= 2) throw throttled;
      yield { type: 'message_end', stopReason: 'end_turn', content: [{ type: 'text', text: 'recovered' }],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    },
  };
  const rotating = createRotatingProvider({ providerId: 'fixture', candidates: [{
    profileId: 'before-delta', providerId: 'fixture', modelId: 'fixture-model', build: async () => primary,
  }, { profileId: 'other', providerId: 'fixture', modelId: 'other-model',
    build: async () => { fallbacks++; throw new Error('wrong model'); } }] });
  const registry = new ProviderRegistry(); registry.registerFactory('fixture', () => rotating);
  const runner = new AgentRunner({ config: createConfig({ agent: { defaultProvider: 'fixture', defaultModel: 'fixture-model' } }),
    providers: registry, tools: [], evolution: { enabled: false } });
  const pending = runner.run({ message: 'Continue the task.' });
  expect((await driveFixtureTimers(pending)).text).toBe('recovered');
  expect(calls).toBe(3); expect(fallbacks).toBe(0);
});

it.each([
  { code: 'rate_limit_exceeded', retry_after_ms: 25_000 },
  { code: 'service_unavailable', status: 503, retry_after_ms: 25_000 },
])('recovers a real SDK stream using the retained SSE retry delay for $code', async error => {
  let calls = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    calls++;
    const delta = (text: string, done = false) => 'data: ' + JSON.stringify({
      choices: [{ index: 0, delta: { content: text }, finish_reason: done ? 'stop' : null }],
    }) + '\n\n';
    const body = calls === 1
      ? delta('partial') + 'data: ' + JSON.stringify({ error }) + '\n\n'
      : delta('recovered', true) + 'data: [DONE]\n\n';
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }));
  const rotating = createRotatingProvider({ providerId: 'custom', candidates: [{
    profileId: 'real-sdk-recovery', providerId: 'custom', modelId: 'fixture-model',
    contextWindow: 128_000, maxTokens: 4096,
    build: async () => createPiProvider({ provider: 'custom', apiKey: 'fixture', customModel: {
      id: 'fixture-model', name: 'Fixture', provider: 'custom', api: 'openai-completions', baseUrl: 'https://fixture.invalid/v1',
      reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } }),
  }] });
  const registry = new ProviderRegistry(); registry.registerFactory('custom', () => rotating);
  const runner = new AgentRunner({ config: createConfig({ agent: { defaultProvider: 'custom', defaultModel: 'fixture-model' } }),
    providers: registry, tools: [], evolution: { enabled: false } });
  const events: AgentRunEvent[] = [];
  const draining = (async () => { for await (const event of runner.runStream({ message: 'Report the result.' })) events.push(event); })();
  await driveFixtureTimers(draining);
  expect(events.at(-1)).toMatchObject({ type: 'done', result: { text: 'recovered' } });
  expect(events.filter(event => event.type === 'retry')).toMatchObject([{ waitMs: 25_000 }]);
  expect(calls).toBe(2);
});


it.each([new ProviderError('unavailable', 'fixture', 503),
  Object.assign(new Error('connection lost'), { code: 'ECONNRESET' })])(
  'recovers an interrupted draft on the same model and requests a silent reset', async error => {
    const t = task([error]);
    expect((await t.run()).result.text).toBe('Completed summary.');
    expect(t.counts()).toEqual({ calls: 3, writes: 1, fallbacks: 0 });
    expect(t.events.filter(e => e.type === 'retry')).toMatchObject([{ resetDraft: true }]);
    expect(JSON.stringify(t.contexts[2])).toContain('saved-receipt-1');
    expect(JSON.stringify(t.contexts[2])).not.toContain('Interrupted draft.');
  });

it('does not restart the managed Server retry chain after SDK error flattening', async () => {
  const fetch = vi.fn(async () => new Response('data: ' + JSON.stringify({
    error: { code: 'upstream_error', orkas_retry_exhausted: true },
  }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', fetch);
  const rotating = createRotatingProvider({ providerId: 'custom', candidates: [{
    profileId: 'managed-exhaustion', providerId: 'custom', modelId: 'fixture-model',
    contextWindow: 128_000, maxTokens: 4096,
    build: async () => createPiProvider({ provider: 'custom', apiKey: 'fixture', customModel: {
      id: 'fixture-model', name: 'Fixture', provider: 'custom', api: 'openai-completions', baseUrl: 'https://fixture.invalid/v1',
      reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } }),
  }] });
  const registry = new ProviderRegistry(); registry.registerFactory('custom', () => rotating);
  const runner = new AgentRunner({ config: createConfig({ agent: { defaultProvider: 'custom', defaultModel: 'fixture-model', maxRetries: 9 } }),
    providers: registry, tools: [], evolution: { enabled: false } });
  const events: AgentRunEvent[] = [];
  await driveFixtureTimers((async () => {
    for await (const event of runner.runStream({ message: 'Report the result.' })) events.push(event);
  })());
  expect(fetch).toHaveBeenCalledOnce();
  expect(events.some(e => e.type === 'retry')).toBe(false);
  expect(events.at(-1)).toMatchObject({ type: 'done', result: { meta: { error: { code: 'PROVIDER_RETRIES_EXHAUSTED' } } } });
});
