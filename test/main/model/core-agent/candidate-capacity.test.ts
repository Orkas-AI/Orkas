import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentRunner, createConfig, createPiProvider, defineTool, estimateCompletionRequestInputTokens, ProviderRegistry, Session, PersistentSession,
  type CompletionParams, type CompletionResult, type LLMProvider, type StreamEvent } from '#core-agent';
import { createRotatingProvider, type RotatingCandidate } from '../../../../src/main/model/core-agent/rotating-provider';
import { clearCooldownEntry, getCooldown, modelCooldownId } from '../../../../src/main/model/core-agent/profile-cooldown';
import { mapCoreAgentEvents } from '../../../../src/main/model/core-agent/event-mapper';
import { withTaskBudget } from '../../../../src/main/model/core-agent/task-budget-provider';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const result: CompletionResult = { model: 'fixture', content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn', usage };
const success = (calls: CompletionParams[]): LLMProvider => ({
  id: 'fixture', name: 'Fixture',
  async complete(params) { calls.push(params); return result; },
  async *stream(params) {
    calls.push(params);
    yield { type: 'text_delta', text: 'done' };
    yield { type: 'message_end', ...result };
  },
  async validateAuth() { return true; },
});
function candidate(id: string, window: number, output: number, provider: LLMProvider): RotatingCandidate {
  return { profileId: id, providerId: 'fixture', modelId: id, contextWindow: window,
    maxTokens: output, build: vi.fn(async () => provider) };
}
async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// Scenario portfolio: retain a user's complete task across heterogeneous
// fallback, reject impossible prompt/tool/image loads before network admission,
// and preserve interrupted work for a smaller subsequent request. Synthetic
// transport only; the real SDK wire is the independent input-preservation oracle.
describe('candidate request capacity', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('anchors usage to the images the selected candidate actually received', async () => {
    const capture = (size: number) => {
      const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000000000000000806000000', 'hex');
      png.writeUInt32BE(size, 16);
      png.writeUInt32BE(size, 20);
      return { mediaType: 'image/png', data: png.toString('base64') };
    };
    const large = capture(4096);
    const small = capture(1024);
    const imagePolicy = 'openai-auto-original';
    const calls: CompletionParams[] = [];
    const outputs = [
      { name: 'capture_large', content: 'Full capture', images: [large] },
      { name: 'capture_small', content: 'Detail capture', images: [small] },
      { name: 'read_caption', content: 'Caption for the detail' },
    ];
    const tools = outputs.map(({ name, ...output }) => defineTool({
      name, description: name, inputSchema: { type: 'object' }, async execute() { return output; },
    }));
    const upstream: LLMProvider = { ...success([]), async *stream(request) {
      const step = calls.length;
      calls.push(request);
      const inputTokens = estimateCompletionRequestInputTokens(request, imagePolicy);
      const outputTokens = 9;
      const tool = outputs[step];
      yield { type: 'message_end', ...result, model: 'vision',
        usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
        ...(tool ? { content: [{ type: 'tool_use', id: String(step), name: tool.name, input: {} }],
          stopReason: 'tool_use' } : {}),
      };
    } };
    const providers = new ProviderRegistry();
    providers.registerFactory('fixture', () => createRotatingProvider({ providerId: 'fixture', candidates: [
      { ...candidate('vision', 128_000, 8192, upstream), maxInputImages: 1, imageInputPolicy: imagePolicy },
    ] }));
    const runner = new AgentRunner({ providers, tools, config: createConfig({
      agent: { defaultProvider: 'fixture', defaultModel: 'vision' }, evolution: { enabled: false },
    }) });
    expect((await runner.run({ message: 'Review the captures and caption.' })).text).toBe('done');
    expect(calls).toHaveLength(4);
    const imagesIn = (request: CompletionParams) => request.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'tool_result' ? block.images ?? [] : []);
    expect(imagesIn(calls[1])).toMatchObject([large]);
    expect(imagesIn(calls[2])).toMatchObject([small]);
    expect(imagesIn(calls[3])).toMatchObject([small]);
    const noticesIn = (request: CompletionParams) => request.messages.filter(message => message.role === 'developer')
      .flatMap(message => message.content).map(block => block.type === 'text' ? block.text : '').join('\n');
    expect(noticesIn(calls[2])).toContain('omitted_images="1"');
    expect(noticesIn(calls[3])).not.toContain('omitted_images=');
    const finalBudget = calls[3].requestMetadata?.contextBudgetDiagnostics;
    expect(finalBudget?.estimate_source).toBe('anchored');
    expect(Math.abs(Number(finalBudget?.estimated_input_tokens)
      - estimateCompletionRequestInputTokens(calls[3], imagePolicy))).toBeLessThan(100);
  });

  it('admits a candidate using an already priced image measurement once', async () => {
    const calls: CompletionParams[] = [];
    const entry = { ...candidate('vision', 32_000, 8_192, success(calls)), imageInputPolicy: 'openai-auto-original' as const };
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [entry] });
    const data = Buffer.from('89504e470d0a1a0a0000000d4948445200000800000008000806000000', 'hex').toString('base64');
    const messages: CompletionParams['messages'] = [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data }] }];
    const budget = provider.contextBudget?.();
    await collect(provider.stream({ model: entry.modelId, messages, requestTokenEstimate: {
      model: entry.modelId, messages, source: 'estimated', tokens: 18_000, budget,
    } }));
    expect(calls).toHaveLength(1);
    expect(calls[0].requestMetadata?.contextBudgetDiagnostics).toMatchObject({ estimated_input_tokens: 18_000 });
  });

  it('estimates the full fallback request afresh when the prepared candidate cannot fit it', async () => {
    const small = { ...candidate('vision', 32_000, 8_192, success([])), imageInputPolicy: 'openai-auto-original' as const };
    const calls: CompletionParams[] = [];
    const fallback = candidate('other', 32_000, 8_192, success(calls));
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [small, fallback] });
    const data = Buffer.from('89504e470d0a1a0a0000000d4948445200001000000010000806000000', 'hex').toString('base64');
    const messages: CompletionParams['messages'] = [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data }] }];
    const budget = provider.contextBudget?.();
    await collect(provider.stream({ model: small.modelId, messages, requestTokenEstimate: {
      model: small.modelId, messages, source: 'anchored', tokens: 30_000, budget,
    }, requestMetadata: { contextBudgetDiagnostics: { estimate_source: 'anchored', estimated_input_tokens: 30_000 } } }));
    expect(small.build).not.toHaveBeenCalled();
    expect(calls.map(call => call.messages)).toEqual([messages]);
    const diagnostics = calls[0].requestMetadata?.contextBudgetDiagnostics;
    expect(diagnostics).toMatchObject({ estimate_source: 'estimated' });
    expect(diagnostics?.estimated_input_tokens).toBeGreaterThanOrEqual(1_600);
    expect(diagnostics?.estimated_input_tokens).toBeLessThan(2_000);
  });

  it('keeps the original image on an eligible route when OpenAI auto detail cannot admit it', async () => {
    const directCalls: CompletionParams[] = [];
    const fallbackCalls: CompletionParams[] = [];
    const direct = { ...candidate('gpt-5.6-sol', 120_000, 8_192, success(directCalls)),
      providerId: 'openai', imageInputPolicy: 'openai-auto-original' as const };
    const fallback = candidate('other-vision', 64_000, 8_192, success(fallbackCalls));
    const provider = createRotatingProvider({ providerId: 'openai', candidates: [direct, fallback] });
    const header = Buffer.from('89504e470d0a1a0a0000000d4948445200001770000017700806000000', 'hex');
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: header.toString('base64') };
    const params: CompletionParams = { model: direct.modelId, messages: [{ role: 'user', content: [image] }] };
    await collect(provider.stream(params));
    expect(directCalls).toHaveLength(0);
    expect(fallbackCalls.map(call => call.messages)).toEqual([params.messages]);
  });

  it('prices deferred images against the widest usable vision route without constructing a provider', () => {
    const fixture = success([]);
    const primary = candidate('primary', 32_000, 8_192, fixture);
    const widerVision = candidate('vision', 80_000, 8_192, fixture);
    const largerReservation = candidate('large-output', 120_000, 60_000, fixture);
    const textOnly = { ...candidate('text-only', 200_000, 8_192, fixture), maxInputImages: 0 };
    const candidates = [primary, largerReservation, textOnly, widerVision];
    const provider = createRotatingProvider({ providerId: 'fixture', candidates });
    expect(provider.contextBudget?.('next')?.model).toBe('primary');
    expect(provider.contextBudget?.('image')).toMatchObject({ model: 'vision', contextWindow: 80_000, maxOutputTokens: 8_192 });

    const unknown = { ...candidate('unknown', 32_000, 8_192, fixture), contextWindow: undefined };
    const unpriced = createRotatingProvider({ providerId: 'fixture', candidates: [...candidates, unknown] });
    expect(unpriced.contextBudget?.('image')).toBeUndefined();
    for (const entry of [...candidates, unknown]) expect(entry.build).not.toHaveBeenCalled();
  });

  it.each(['stream', 'complete'] as const)('honors the exact safe-input boundary and leaves a rejected candidate usable in %s', async mode => {
    const calls: CompletionParams[] = [];
    const failures = vi.fn();
    const entry = candidate('small', 131072, 32768, success(calls));
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [entry], onRequestFailure: failures });
    const invoke = (params: CompletionParams) => mode === 'stream' ? collect(provider.stream(params)) : provider.complete(params);
    for (const tokens of [80608, 80609, 80610, 80609]) {
      const params: CompletionParams = { model: 'small', maxTokens: 32768, systemPrompt: 'Keep the complete task.',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Continue' }] }] };
      params.requestTokenEstimate = { model: 'small', systemPrompt: params.systemPrompt, messages: params.messages,
        tools: params.tools, source: 'anchored', tokens };
      const before = JSON.stringify(params);
      if (tokens === 80610) await expect(invoke(params)).rejects.toMatchObject({ admissionChecked: true });
      else await invoke(params);
      expect(JSON.stringify(params)).toBe(before);
    }
    expect(calls).toHaveLength(3);
    expect(entry.build).toHaveBeenCalledTimes(3);
    expect(failures).toHaveBeenCalledTimes(1);
    expect(failures.mock.calls[0][0]).toMatchObject({ code: 'context_capacity_insufficient', elapsedMs: 0,
      phase: 'before_request', source: 'payload', contextBudget: { input_ceiling_tokens: 80609, estimated_input_tokens: 80610 } });
  });

  it.each(['stream', 'complete'] as const)('rejects invalid output reservations before invoking a candidate in %s', async mode => {
    const calls: CompletionParams[] = [];
    const entry = candidate('small', 32000, 1024, success(calls));
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [entry] });
    for (const maxTokens of [0, -1, 0.5, NaN, Infinity, 32000, 32001]) {
      const params: CompletionParams = { model: 'small', maxTokens, messages: [] };
      await expect(mode === 'stream' ? collect(provider.stream(params)) : provider.complete(params))
        .rejects.toMatchObject({ admissionChecked: true });
    }
    expect(entry.build).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each(['stream', 'complete'] as const)('rejects invalid known windows but preserves unknown-window compatibility in %s', async mode => {
    const calls: CompletionParams[] = [];
    const params: CompletionParams = { model: 'small', maxTokens: 1024, messages: [] };
    for (const window of [0, -1, 31999, NaN, Infinity, 32000.5, Number.MAX_SAFE_INTEGER + 1]) {
      const entry = candidate('small', window, 1024, success(calls));
      const provider = createRotatingProvider({ providerId: 'fixture', candidates: [entry] });
      await expect(mode === 'stream' ? collect(provider.stream(params)) : provider.complete(params))
        .rejects.toMatchObject({ admissionChecked: true });
      expect(entry.build).not.toHaveBeenCalled();
    }
    expect(calls).toEqual([]);
    const unknown = { ...candidate('small', 32000, 1024, success(calls)), contextWindow: undefined };
    const compatible = createRotatingProvider({ providerId: 'fixture', candidates: [unknown] });
    await (mode === 'stream' ? collect(compatible.stream(params)) : compatible.complete(params));
    expect(calls).toHaveLength(1);
    expect(calls[0].requestMetadata?.contextBudgetDiagnostics).toBeUndefined();
  });

  it.each(['stream', 'complete'] as const)('preserves the full request through a larger fallback and reuses the smaller candidate on the next request in %s', async mode => {
    const smallCalls: CompletionParams[] = [], largeCalls: CompletionParams[] = [];
    const otherSmallCalls: CompletionParams[] = [];
    const failures = vi.fn();
    const settled = vi.fn();
    const tracked = (id: string, window: number, calls: CompletionParams[]): RotatingCandidate => ({
      ...candidate(id, window, 1024, success(calls)),
      build: async (observe?: Parameters<typeof withTaskBudget>[2]) => withTaskBudget(success(calls), undefined, observe),
    });
    const provider = createRotatingProvider({ providerId: 'fixture',
      onRequestUsage: settled,
      onRequestFailure: failures,
      candidates: [tracked('small', 32000, smallCalls), tracked('other-small', 32000, otherSmallCalls),
        tracked('large', 131072, largeCalls)] });
    const params: CompletionParams = { model: 'small', maxTokens: 1024,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(160000) }] }] };
    const invoke = (request: CompletionParams) => mode === 'stream' ? collect(provider.stream(request)) : provider.complete(request);
    await invoke(params);
    expect(smallCalls).toEqual([]);
    expect(largeCalls).toHaveLength(1);
    expect(largeCalls[0].messages).toEqual(params.messages);
    expect(largeCalls[0].maxTokens).toBe(1024);
    await invoke({ ...params, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
    expect(smallCalls).toHaveLength(1);
    expect(largeCalls).toHaveLength(1);
    expect(otherSmallCalls).toEqual([]);
    expect(failures.mock.calls).toEqual([1, 2].map(candidateIndex => [expect.objectContaining({
      phase: 'before_request', source: 'payload', code: 'context_capacity_insufficient', requestRound: 1,
      contextBudget: expect.objectContaining({ candidate_index: candidateIndex }),
    })]));
    expect(settled.mock.calls).toEqual([
      [expect.objectContaining(usage), { requestRound: 1, candidateIndex: 3, attempt: 1 }],
      [expect.objectContaining(usage), { requestRound: 2, candidateIndex: 1, attempt: 1 }],
    ]);
  });

  it.each(['stream', 'complete'] as const)('stops candidate admission when cancellation arrives during a local skip in %s', async mode => {
    const controller = new AbortController();
    const small = candidate('small', 31999, 1024, success([]));
    const large = candidate('large', 64000, 1024, success([]));
    const failure = vi.fn(() => controller.abort());
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [small, large], onRequestFailure: failure });
    const params: CompletionParams = { model: 'small', signal: controller.signal, messages: [] };
    await expect(mode === 'stream' ? collect(provider.stream(params)) : provider.complete(params))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(failure).toHaveBeenCalledTimes(1);
    expect(small.build).not.toHaveBeenCalled();
    expect(large.build).not.toHaveBeenCalled();
  });

  it('skips an undersized fallback and sends the complete task through the next real SDK candidate', async () => {
    const wire: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      if (!String(url).startsWith('https://capacity-fixture.invalid/')) throw Error('Unexpected network target');
      wire.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0,
        delta: { role: 'assistant', content: 'done' }, finish_reason: null }] }) + '\n\n'
        + 'data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const sdk = (id: string, window: number) => createPiProvider({ provider: 'fixture', apiKey: 'synthetic', customModel: {
      id, name: id, provider: 'fixture', api: 'openai-completions', baseUrl: `https://capacity-fixture.invalid/${id}/v1`,
      reasoning: false, input: ['text'], contextWindow: window, maxTokens: 32768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } });
    const captured: CompletionParams[] = [];
    const large = sdk('large', 1_000_000);
    const primary: LLMProvider = { ...success([]), async *stream() {
      throw Object.assign(new Error('Synthetic connection fault'), { code: 'ECONNRESET' });
    } };
    const small = candidate('small', 131072, 32768, sdk('small', 131072));
    const failures = vi.fn();
    const rotating = createRotatingProvider({ providerId: 'fixture', networkRetryAttempts: 0, onRequestFailure: failures,
      candidates: [candidate('primary', 1_000_000, 128000, primary), small,
        candidate('large', 1_000_000, 32768, { ...large, async *stream(params) {
          captured.push(params); yield* large.stream(params);
        } })] });
    const providers = new ProviderRegistry(); providers.registerFactory('fixture', () => rotating);
    const runner = new AgentRunner({ providers, tools: [], config: createConfig({
      agent: { defaultProvider: 'fixture', defaultModel: 'primary', maxRetries: 0 }, evolution: { enabled: false },
      models: { catalog: { primary: { provider: 'fixture', model: 'primary', contextWindow: 1_000_000, maxOutputTokens: 128000 } } },
    }) });
    const message = 'Review all supplied records.\n' + 'record '.repeat(120000);
    const events = await collect(runner.runStream({ message }));
    expect(wire).toHaveLength(1);
    expect(wire[0].url).toContain('/large/');
    expect(JSON.stringify(wire[0].body.messages).match(/record /g)).toHaveLength(120000);
    expect(wire[0].body.max_tokens ?? wire[0].body.max_completion_tokens).toBe(32768);
    expect(small.build).not.toHaveBeenCalled();
    expect(captured[0].requestMetadata?.contextBudgetDiagnostics).toMatchObject({
      budget_context_window: 1_000_000, output_reservation: 32768,
    });
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    const failure = failures.mock.calls.find(([item]) => item.code === 'context_capacity_insufficient')?.[0];
    expect(failure).toMatchObject({ phase: 'before_request', source: 'payload', contextWindow: 131072, outputLimit: 32768 });
    expect(failure.contextBudget).toMatchObject({ preparation_context_window: 1_000_000, compaction_attempts: 0 });
  });

  it.each(['stream', 'complete'] as const)('derives %s admission from the actual prompt instead of a fixed model floor', async mode => {
    const calls: CompletionParams[] = [];
    const tiny = candidate('tiny', 32000, 1024, success(calls));
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [tiny] });
    const invoke = (params: CompletionParams) => mode === 'stream' ? collect(provider.stream(params)) : provider.complete(params);
    const request: CompletionParams = { model: 'tiny', maxTokens: 1024,
      systemPrompt: 'Help with the task.', messages: [{ role: 'user', content: [{ type: 'text', text: 'u'.repeat(80000) }] }] };
    await invoke(request);
    expect(calls).toHaveLength(1);
    await expect(invoke({ ...request, systemPrompt: '汉'.repeat(4000) })).rejects.toMatchObject({ code: 'CONTEXT_OVERFLOW' });
    expect(calls).toHaveLength(1);
    // Capacity is request-local: a rejected prompt must not poison the profile.
    await invoke(request);
    expect(calls).toHaveLength(2);
  });

  it.each(['tools', 'images', 'scoped_control'] as const)('accounts for %s before a small candidate can send', async kind => {
    const calls: CompletionParams[] = [];
    const entry = candidate('small', 32000, 1024, success(calls));
    const params: CompletionParams = { model: 'small', maxTokens: 1024,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Continue' }] }] };
    if (kind === 'tools') params.tools = [{ name: 'fixture', description: '汉'.repeat(20000), inputSchema: { type: 'object' } }];
    if (kind === 'images') params.messages[0].content.push(...Array.from({ length: 16 }, () =>
      ({ type: 'image' as const, data: 'synthetic', mediaType: 'image/png' })));
    if (kind === 'scoped_control') params.messages.push({ role: 'developer', content: [{ type: 'text', text: '汉'.repeat(20000) }] });
    const before = JSON.stringify(params);
    await expect(collect(createRotatingProvider({ providerId: 'fixture', candidates: [entry] }).stream(params)))
      .rejects.toMatchObject({ code: 'CONTEXT_OVERFLOW' });
    expect(entry.build).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(params)).toBe(before);
  });

  it('keeps explicit output limits and skips an incompatible candidate without reducing the requested output', async () => {
    const calls: CompletionParams[] = [];
    const small = candidate('small', 32000, 512, success([]));
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [small,
      candidate('large', 64000, 2048, success(calls))] });
    await provider.complete({ model: 'small', maxTokens: 31000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Provide the complete report.\n' + 'report '.repeat(1000) }] }] });
    expect(small.build).not.toHaveBeenCalled();
    expect(calls[0].maxTokens).toBe(31000);
  });

  it.each(['model_default', 'provider_default'] as const)('prices %s against the candidate without creating an explicit auxiliary cap', async source => {
    const calls: CompletionParams[] = [];
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [candidate('small', 32000, 512, success(calls))] });
    await provider.complete({ model: 'small', ...(source === 'model_default' ? { maxTokens: 32768 } : {}),
      requestMetadata: { outputLimitSource: source },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read this'.repeat(100) }] }] });
    expect(calls[0].maxTokens).toBe(source === 'model_default' ? 512 : undefined);
    expect(calls[0].requestMetadata?.contextBudgetDiagnostics).toMatchObject({ output_reservation: 512 });
  });

  it.each([false, true])('preserves the complete unread parallel round when every candidate is too small (persistent: %s)', async persistent => {
    const directory = persistent ? fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-session-')) : undefined;
    const sessionFile = directory ? path.join(directory, 'task.jsonl') : undefined;
    const session = sessionFile ? new PersistentSession({ sessionFile }) : new Session();
    try {
      session.beginUserTurn([{ type: 'text', text: 'Continue the review' }]);
      // Both siblings are unread. Older separate rounds are eligible for
      // normal preparation now that actual candidate limits are authoritative.
      session.addAssistantMessage([0, 1].map(round => ({
        type: 'tool_use' as const, id: `read-${round}`, name: 'read', input: {},
      })));
      session.addMessage('user', [0, 1].map(round => ({
        type: 'tool_result' as const, toolUseId: `read-${round}`,
        content: `${round}:` + 'record '.repeat(20000),
      })));
      const calls: CompletionParams[] = [];
      const observations: unknown[] = [];
      const entry = candidate('small', 32000, 256, success(calls));
      const other = candidate('other', 64000, 256, success(calls));
      const provider = createRotatingProvider({ providerId: 'fixture', candidates: [entry, other],
        onRequestFailure: failure => observations.push(failure) });
      const providers = new ProviderRegistry(); providers.registerFactory('fixture', () => provider);
      const runner = new AgentRunner({ session, providers, tools: [], config: createConfig({
        agent: { defaultProvider: 'fixture', defaultModel: 'small' }, evolution: { enabled: false },
        models: { catalog: { small: { provider: 'fixture', model: 'small', contextWindow: 1_000_000, maxOutputTokens: 256 } } },
      }) });
      const before = JSON.stringify(session.getMessages());
      const events = await collect(runner.runStream({ message: 'Continue the review', resumeActiveTurn: true }));
      const done = events.filter(event => event.type === 'done');
      expect(done).toHaveLength(1);
      expect(done[0].result.meta.error).toMatchObject({ kind: 'context_overflow', code: 'CONTEXT_CAPACITY_INSUFFICIENT' });
      const visible = await collect(mapCoreAgentEvents((async function* () { yield* events; })(), { failureTrackingScope: {} }));
      expect(visible.filter(event => event.type === 'error')).toEqual([expect.objectContaining({
        failureKind: 'model', failureCode: 'context_capacity_insufficient', failurePhase: 'preflight',
      })]);
      expect(visible.some(event => event.type === 'final')).toBe(false);
      expect(events.some(event => event.type === 'retry' || event.type === 'compaction')).toBe(false);
      expect(calls).toHaveLength(0);
      expect(entry.build).not.toHaveBeenCalled();
      expect(other.build).not.toHaveBeenCalled();
      expect(JSON.stringify(session.getMessages())).toBe(before);
      expect(session.getSerializedContextState()?.activeTurn).toBeDefined();
      if (sessionFile) {
        const restored = new PersistentSession({ sessionFile });
        expect(JSON.stringify(restored.getMessages())).toBe(before);
        expect(restored.getSerializedContextState()?.activeTurn).toBeDefined();
      }
      // Explicit retry with a larger model resumes the saved turn; existing
      // tool receipts are input, never an instruction to replay those tools.
      const recoveryProviders = new ProviderRegistry();
      recoveryProviders.registerFactory('fixture', () => createRotatingProvider({ providerId: 'fixture',
        candidates: [candidate('large', 1_000_000, 256, success(calls))] }));
      const recoverySession = sessionFile ? new PersistentSession({ sessionFile }) : session;
      const recovered = await collect(new AgentRunner({ session: recoverySession, providers: recoveryProviders, tools: [],
        config: createConfig({ agent: { defaultProvider: 'fixture', defaultModel: 'large' }, evolution: { enabled: false },
          models: { catalog: { large: { provider: 'fixture', model: 'large', contextWindow: 1_000_000, maxOutputTokens: 256 } } } }),
      }).runStream({ message: 'Continue the review', resumeActiveTurn: true }));
      expect(recovered.find(event => event.type === 'done')?.result.meta.error).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(recovered.some(event => event.type === 'tool_start')).toBe(false);
      expect(recoverySession.getMessages().filter(message => message.role === 'user'
        && message.content.some(block => block.type === 'text' && block.text === 'Continue the review'))).toHaveLength(1);
      expect(JSON.stringify(calls[0].messages)).toContain('read-0');
      expect(JSON.stringify(calls[0].messages)).toContain('read-1');
    } finally { if (directory) fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it.each(['recovered', 'all-skipped', 'summary-too-large', 'actual-too-large', 'incomplete', 'empty-summary',
    'revised', 'unfinished-revision', 'cancelled', 'wait-before-text', 'wait-event', 'wait-throw'] as const)(
    'resumes a long turn across candidate windows without replay or extra summaries (%s)', async outcome => {
      const retryAfterSummary = outcome === 'recovered';
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-checkpoint-'));
      const sessionFile = path.join(directory, 'task.jsonl');
      const session = new PersistentSession({ sessionFile });
      const selectCheckpoint = vi.spyOn(session, 'selectPendingActiveCheckpoint');
      const cancel = new AbortController();
      const waitId = modelCooldownId('compact', 'fixture', 'compact');
      try {
        const instruction = 'Finish comparing the files. ' + 'constraint '.repeat(outcome === 'summary-too-large' ? 4000 : 8000);
        const oldReceipt = 'OLD_EVIDENCE ' + 'record '.repeat(15000);
        const latestReceipt = 'LATEST_UNREAD_EVIDENCE';
        session.beginUserTurn([{ type: 'text', text: instruction }]);
        session.addAssistantMessage([{ type: 'tool_use', id: 'older', name: 'read', input: {} }]);
        session.addToolResult('older', oldReceipt);
        session.addAssistantMessage([{ type: 'tool_use', id: 'latest', name: 'read', input: {} }]);
        session.addToolResult('latest', latestReceipt);
        const primaryCalls: CompletionParams[] = [];
        const primary = success(primaryCalls);
        primary.stream = async function* (params): AsyncIterable<StreamEvent> {
          primaryCalls.push(params);
          throw Object.assign(new Error('Service unavailable'), { status: 503 });
        };
        const calls: CompletionParams[] = [];
        const fallback = success(calls);
        const revision = [
          'Important observations and decisions:', '- Reviewed file',
          'Exact facts and identifiers required for continuation/final output (cumulative):', '- file.id=final',
          'External source/result takeaways still needed:', '- none',
          'Open issues and next actions:', '- compare',
          'Exact data that must be re-read before editing/quoting:', '- none',
        ].join('\n');
        const summaryText = outcome === 'revised' ? revision : 'Earlier file evidence reviewed. Continue from the latest receipt.';
        fallback.stream = async function* (params) {
          calls.push(params);
          if (params.requestMetadata?.outputLimitSource === 'provider_default') {
            if (outcome.startsWith('wait-')) {
              const error = Object.assign(new Error('Throttled'), { status: 429, headers: { 'retry-after': '60' } });
              if (outcome === 'wait-before-text') throw error;
              yield { type: 'text_delta', text: 'Incomplete checkpoint' };
              if (outcome === 'wait-throw') throw error;
              yield { type: 'error', error };
              return;
            }
            if (outcome === 'cancelled') {
              cancel.abort();
              return;
            }
            if (outcome === 'empty-summary') {
              yield { type: 'message_end', ...result, content: [] };
              return;
            }
            let text = outcome === 'actual-too-large' ? summaryText + ' details'.repeat(6000) : summaryText;
            if (outcome === 'revised' || outcome === 'unfinished-revision') {
              text = revision.replace('file.id=final', 'file.id=stale') + '\n'
                + (outcome === 'revised' ? revision : revision.split('Open issues')[0]);
            }
            yield { type: 'message_end', ...result, content: [{ type: 'text', text }],
              stopReason: outcome === 'incomplete' ? 'max_tokens' : 'end_turn' };
          } else if (params.model === 'compact' && retryAfterSummary) {
            throw Object.assign(new Error('Service unavailable'), { status: 503 });
          } else {
            yield { type: 'message_end', ...result };
          }
        };
        const wide = candidate('wide', 1_000_000, 1024, primary);
        const belowMinimum = candidate('below', 31999, 1024, fallback);
        const necessaryTooLarge = candidate('too-small', 32000, 28000, fallback);
        const summaryTooLarge = candidate('no-summary-room', 32000, outcome === 'summary-too-large' ? 4000 : 12000, fallback);
        const compact = candidate('compact', outcome === 'actual-too-large' ? 39000 : 42000, 1024, fallback);
        const next = candidate('next', outcome === 'summary-too-large' ? 100000 : 44000, 1024, fallback);
        const providers = new ProviderRegistry();
        providers.registerFactory('fixture', () => {
          const rotating = createRotatingProvider({ providerId: 'fixture', networkRetryAttempts: 0,
            candidates: [...(outcome === 'all-skipped' ? [] : [wide]), belowMinimum, necessaryTooLarge, summaryTooLarge,
              ...(outcome === 'summary-too-large' ? [] : [compact]), next] });
          if (outcome !== 'all-skipped') return rotating;
          // A different window was used while building the original request.
          // Both actual candidates must decline it before any transport starts.
          return { ...rotating, contextBudget: phase => phase === 'served' ? rotating.contextBudget?.(phase)
            : { key: 'preparation', model: 'wide', contextWindow: 1_000_000, maxOutputTokens: 1024 } };
        });
        const runner = new AgentRunner({ session, providers, tools: [], config: createConfig({
          agent: { defaultProvider: 'fixture', defaultModel: 'wide', maxRetries: 0 }, evolution: { enabled: false },
          models: { catalog: { wide: { provider: 'fixture', model: 'wide', contextWindow: 1_000_000, maxOutputTokens: 1024 } } },
        }) });
        const started = Date.now();
        const events = await collect(runner.runStream({ message: instruction, resumeActiveTurn: true, signal: cancel.signal }));
        expect(primaryCalls).toHaveLength(outcome === 'all-skipped' ? 0 : 1);
        expect(selectCheckpoint.mock.calls.filter(([, , , allowClippedGroup]) => allowClippedGroup === false)).toHaveLength(1);
        expect(belowMinimum.build).not.toHaveBeenCalled();
        expect(necessaryTooLarge.build).not.toHaveBeenCalled();
        expect(summaryTooLarge.build).not.toHaveBeenCalled();
        expect(events.some(event => event.type === 'tool_start')).toBe(false);
        expect(calls.every(params => !params.recoverCandidateContext)).toBe(true);
        const summaries = calls.filter(params => params.requestMetadata?.outputLimitSource === 'provider_default');
        const main = calls.filter(params => params.requestMetadata?.outputLimitSource !== 'provider_default');
        const terminal = events.find(event => event.type === 'done')?.result;
        if (outcome === 'summary-too-large') {
          expect(summaries).toEqual([]);
          expect(main.map(params => params.model)).toEqual(['next']);
          expect(JSON.stringify(main[0].messages)).toContain(oldReceipt);
          expect(terminal?.meta.error).toBeUndefined();
        } else {
          const checkpoints = events.filter(event => event.type === 'context_status');
          expect(summaries.map(params => params.model), JSON.stringify(checkpoints)).toEqual(['compact']);
          expect(JSON.stringify(summaries[0].messages)).toContain(oldReceipt);
          expect(JSON.stringify(summaries[0].messages)).not.toContain(latestReceipt);
          if (retryAfterSummary || outcome === 'actual-too-large' || outcome === 'all-skipped' || outcome === 'revised') {
            const models = retryAfterSummary ? ['compact', 'next']
              : outcome === 'actual-too-large' ? ['next'] : ['compact'];
            expect(main.map(params => params.model)).toEqual(models);
            for (const params of main) {
              const messages = JSON.stringify(params.messages);
              expect(messages).toContain(JSON.stringify(summaryText).slice(1, -1));
              expect(messages).not.toContain('file.id=stale');
              expect(messages).toContain(latestReceipt);
              expect(messages).toContain(instruction);
              expect(messages).not.toContain(oldReceipt);
            }
            expect(events.filter(event => event.type === 'compaction')).toHaveLength(1);
            if (outcome === 'revised') expect(events.find(event => event.type === 'compaction')?.summary).toBe(revision);
            const visible = await collect(mapCoreAgentEvents((async function* () { yield* events; })(), { failureTrackingScope: {} }));
            const phases = visible.flatMap(event => event.type === 'event' && event.event.stream === 'context' ? [event.event.data.phase] : []);
            expect(phases).toEqual(['active_process_compaction_start', 'active_process_compaction_done']);
            expect(terminal?.meta.error).toBeUndefined();
            expect(terminal?.meta.usage?.totalTokens).toBe(2 * usage.totalTokens);
            expect(JSON.stringify(new PersistentSession({ sessionFile }).getMessages())).toContain(oldReceipt);
          } else {
            expect(main).toEqual([]);
            expect(events.some(event => event.type === 'compaction')).toBe(false);
            expect(terminal?.meta.error?.code).toBe(outcome === 'cancelled' ? 'ABORT_ERR' : 'PROVIDER_NETWORK_EXHAUSTED');
            if (outcome === 'empty-summary' || outcome === 'unfinished-revision') {
              expect(terminal?.meta.usage?.totalTokens).toBe(usage.totalTokens);
            }
            const reopened = new PersistentSession({ sessionFile });
            expect(JSON.stringify(reopened.getMessagesForModel())).toContain(oldReceipt);
            expect(JSON.stringify(reopened.getMessagesForModel())).toContain(latestReceipt);
            if (outcome.startsWith('wait-')) {
              const wait = getCooldown(waitId);
              expect(wait).toMatchObject({ providerWait: true, httpStatus: 429 });
              expect(wait!.cooledUntil).toBeGreaterThanOrEqual(started + 60_000);
              expect(wait!.cooledUntil).toBeLessThanOrEqual(Date.now() + 60_000);
              expect(getCooldown('compact')).toBeUndefined();
            } else expect(getCooldown(waitId)).toBeUndefined();
          }
        }
      } finally {
        clearCooldownEntry(waitId);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });

  it.each([
    { scenario: 'reasoning stops', firstText: false, complete: false, cancel: false, endAt: 100_000 },
    { scenario: 'reasoning continues after text', firstText: true, complete: false, cancel: false, endAt: 85_000 },
    { scenario: 'summary completes', firstText: false, complete: true, cancel: false, endAt: 80_000 },
    { scenario: 'user cancels', firstText: false, complete: false, cancel: true, endAt: 30_000 },
  ])('keeps the main task and its receipts consistent when a checkpoint $scenario', async (
    { firstText, complete, cancel, endAt },
  ) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-idle-'));
    const sessionFile = path.join(directory, 'task.jsonl');
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      const session = new PersistentSession({ sessionFile });
      const instruction = 'Continue reviewing the evidence.';
      const summary = 'The first four evidence groups have been reviewed.';
      const receipts = Array.from({ length: 5 }, (_, index) => `Evidence group ${index}: ` + 'evidence '.repeat(12_000));
      session.beginUserTurn([{ type: 'text', text: instruction }]);
      for (const [index, receipt] of receipts.entries()) {
        const id = `read-${index}`;
        session.addAssistantMessage([{ type: 'tool_use', name: 'read', id, input: {} }]);
        session.addToolResult(id, receipt);
      }
      const mainCalls: CompletionParams[] = [];
      const upstream = success(mainCalls);
      const mainStream = upstream.stream;
      let summarySignal: AbortSignal | undefined;
      upstream.stream = async function* (params) {
        if (params.requestMetadata?.outputLimitSource !== 'provider_default') {
          yield* mainStream(params);
          return;
        }
        summarySignal = params.signal!;
        yield { type: 'message_start' };
        yield { type: 'thinking_delta', chars: 8, text: 'Checking' };
        if (!cancel) {
          await new Promise<void>(resolve => setTimeout(resolve, 25_000));
          if (firstText) yield { type: 'text_delta', text: 'Partial checkpoint.' };
          await new Promise<void>(resolve => setTimeout(resolve, 15_000));
          yield { type: 'thinking_delta', chars: 7 };
          await new Promise<void>(resolve => setTimeout(resolve, 30_000));
          yield { type: 'thinking_delta', chars: 0 };
          yield { type: 'thinking_delta', chars: 3, text: '   ' };
          yield { type: 'text_delta', text: '   ' };
          if (complete) {
            await new Promise<void>(resolve => setTimeout(resolve, 10_000));
            yield { type: 'text_delta', text: summary };
            yield { type: 'message_end', ...result, content: [{ type: 'text', text: summary }] };
            return;
          }
        }
        await new Promise<void>(resolve => {
          if (params.signal!.aborted) resolve();
          else params.signal!.addEventListener('abort', () => resolve(), { once: true });
        });
      };
      const providers = new ProviderRegistry();
      providers.registerFactory('fixture', () => createRotatingProvider({ providerId: 'fixture', networkRetryAttempts: 0,
        candidates: [candidate('review', 200_000, 4096, upstream)] }));
      const runner = new AgentRunner({ session, providers, tools: [], idleNow: Date.now, config: createConfig({
        agent: { defaultProvider: 'fixture', defaultModel: 'review', maxRetries: 0 }, evolution: { enabled: false },
        models: { catalog: { review: { provider: 'fixture', model: 'review', contextWindow: 200_000, maxOutputTokens: 4096 } } },
      }) });
      const running = collect(runner.runStream({ message: instruction, resumeActiveTurn: true, signal: controller.signal }));
      await vi.advanceTimersByTimeAsync(0);
      expect(summarySignal).toBeDefined();
      await vi.advanceTimersByTimeAsync(endAt - 1);
      expect(summarySignal?.aborted).toBe(false);
      expect(mainCalls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      if (cancel) controller.abort();
      if (!complete) {
        expect(summarySignal?.aborted).toBe(true);
        if (!cancel) expect(summarySignal?.reason).toMatchObject({ code: 'CONTEXT_COMPACTION_IDLE_TIMEOUT' });
      }
      const events = await running;
      const terminal = events.filter(event => event.type === 'done');
      expect(terminal).toHaveLength(1);
      expect(events.some(event => event.type === 'tool_start')).toBe(false);
      expect(events.filter(event => event.type === 'compaction')).toHaveLength(complete ? 1 : 0);
      if (cancel) {
        expect(terminal[0].result.meta.error?.code).toBe('ABORT_ERR');
        expect(mainCalls).toHaveLength(0);
      } else {
        expect(terminal[0].result).toMatchObject({ text: 'done' });
        expect(terminal[0].result.meta.error).toBeUndefined();
        expect(mainCalls).toHaveLength(1);
        const input = JSON.stringify(mainCalls[0].messages);
        expect(input.includes(receipts[4]), 'latest tool receipt reaches the main request').toBe(true);
        if (complete) expect(input).toContain(summary);
        else expect(receipts.every(receipt => input.includes(receipt)), 'every original receipt reaches the main request').toBe(true);
      }
      const rawHistory = JSON.stringify(new PersistentSession({ sessionFile }).getMessages());
      expect(receipts.every(receipt => rawHistory.includes(receipt)), 'all receipts survive reopening').toBe(true);
    } finally {
      controller.abort();
      vi.useRealTimers();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not underprice an unchanged request whose completed provider usage exceeds the local estimate', async () => {
    const calls: CompletionParams[] = [];
    const small = candidate('small', 32000, 1024, success([]));
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [small, candidate('large', 64000, 1024, success(calls))] });
    await provider.complete({ model: 'small', maxTokens: 1024, messages: [{ role: 'user', content: [{ type: 'text', text: 'Continue' }] }],
      requestMetadata: { contextBudgetDiagnostics: { estimate_source: 'anchored', estimated_input_tokens: 30000 } } });
    expect(small.build).not.toHaveBeenCalled();
    expect(calls[0].requestMetadata?.contextBudgetDiagnostics).toMatchObject({ estimated_input_tokens: 30000, estimate_source: 'anchored' });
  });

  it.each(['stream', 'complete'] as const)('skips below 32000 even for a greeting, and admits the exact minimum in %s', async mode => {
    const calls: CompletionParams[] = [];
    const small = candidate('small', 31999, 8192, success([]));
    const exact = candidate('exact', 32000, 8192, success(calls));
    const provider = createRotatingProvider({ providerId: 'fixture', candidates: [small, exact] });
    const params: CompletionParams = { model: 'small', maxTokens: 8192,
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] };
    if (mode === 'stream') await collect(provider.stream(params)); else await provider.complete(params);
    expect(small.build).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('exact');
    expect(calls[0].messages).toEqual(params.messages);
  });

  it('honors cancellation before building any candidate, including capacity skips', async () => {
    const entry = candidate('small', 1024, 256, success([]));
    const controller = new AbortController(); controller.abort();
    await expect(collect(createRotatingProvider({ providerId: 'fixture', candidates: [entry] }).stream({
      model: 'small', signal: controller.signal, messages: [],
    }))).rejects.toMatchObject({ name: 'AbortError' });
    expect(entry.build).not.toHaveBeenCalled();
  });
});

// Public terminal overflow uses the recovery copy even for configured endpoints.
describe('terminal context overflow copy', () => {
  async function visibleText(error: Record<string, unknown>, provider = 'custom') {
    const { t } = await import('../../../../src/main/i18n');
    async function* events(): AsyncGenerator<any> {
      yield { type: 'done', result: { text: '', meta: { provider, error } } };
    }
    const mapped: any[] = [];
    for await (const event of mapCoreAgentEvents(events(), { nowMs: () => 0, failureTrackingScope: {} })) mapped.push(event);
    const failure = mapped.find((event) => event.type === 'error');
    return { failure, t };
  }

  it('shows recovery guidance without the custom endpoint body after a recovery fold', async () => {
    const detail = 'Prompt is too long: 32916 tokens > 32768 maximum context length';
    const { failure, t } = await visibleText({ kind: 'context_overflow', code: 'CONTEXT_OVERFLOW',
      statusCode: 400, message: `custom context overflow: 400: ${JSON.stringify({ message: detail })} (a recovery pass already folded this request's droppable context)` });
    expect(failure).toMatchObject({ text: t('errors.model_context_window_too_small'),
      failureKind: 'model', failureCode: 'context_overflow' });
    expect(failure).not.toHaveProperty('detail');
    expect(failure).not.toHaveProperty('providerResponse');
    expect(JSON.stringify(failure)).not.toContain(detail);
  });

  it.each(['custom', 'openai'])('names the model window when %s has no upstream HTTP status', async provider => {
    const { failure, t } = await visibleText({ kind: 'context_overflow', code: 'CONTEXT_OVERFLOW',
      message: "This model's maximum context length is 16384 tokens." }, provider);
    expect(failure.text).toBe(t('errors.model_context_window_too_small'));
    expect(failure.text).not.toContain('maximum context length');
    expect(failure).toMatchObject({ failureKind: 'model', failureCode: 'context_overflow' });
  });

  it('keeps the host admission copy and leaves other failures alone', async () => {
    const admission = await visibleText({ kind: 'context_overflow', code: 'CONTEXT_CAPACITY_INSUFFICIENT', message: 'admission' }, 'custom');
    expect(admission.failure.text).toBe(admission.t('errors.model_context_capacity_insufficient'));
    const rejected = await visibleText({ kind: 'provider_error', message: '400 bad request', statusCode: 400 });
    expect(rejected.failure.text).not.toBe(rejected.t('errors.model_context_window_too_small'));
  });
});
