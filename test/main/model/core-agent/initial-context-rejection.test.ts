import { afterEach, expect, it, vi } from 'vitest';
import { AgentRunner, ContextOverflowError, createConfig, createPiProvider, defineTool, ProviderRegistry, type CompletionParams } from '#core-agent';
import { expectTestLog } from '../../../helpers/test-log-analysis';
import { createRotatingProvider } from '../../../../src/main/model/core-agent/rotating-provider';
import { _clearAll, getCooldown } from '../../../../src/main/model/core-agent/profile-cooldown';

const rejection = 'The number of tokens to keep from the initial prompt is greater than the context length.';
const guidance = ' Try to load the model with a larger context length, or provide a shorter input';
const params: CompletionParams = { model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] };
const frame = (body: object) => 'data: ' + JSON.stringify(body) + '\n\n';

function endpoint(api: 'openai-completions' | 'openai-responses', provider = 'custom') {
  return createPiProvider({ provider, apiKey: 'fixture', customModel: {
    id: 'fixture', name: 'fixture', api, provider, baseUrl: 'https://fixture.invalid/v1',
    reasoning: false, input: ['text'], contextWindow: 131072, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } });
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); _clearAll(); });

it.each([
  ['openai-completions', 'complete'], ['openai-completions', 'stream'],
  ['openai-responses', 'complete'], ['openai-responses', 'stream'],
] as const)('hands an initial prompt rejection without counts to recovery once (%s, %s)', async (api, mode) => {
  const message = mode === 'complete' ? rejection : rejection + guidance;
  const body = frame(api === 'openai-completions' ? { error: { message } } : { type: 'error', message });
  const request = vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', request);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const onContextOverflow = vi.fn();
  const fallback = vi.fn(async () => { throw new Error('unexpected fallback'); });
  const provider = createRotatingProvider({ providerId: 'custom', networkRetryDelayMs: () => 0, candidates: [
    { profileId: 'primary', providerId: 'custom', modelId: 'fixture', onContextOverflow, build: async () => endpoint(api) },
    { profileId: 'other', providerId: 'custom', modelId: 'other', build: fallback },
  ] });
  const run = async () => {
    if (mode === 'complete') return provider.complete(params);
    for await (const event of provider.stream(params)) {
      if (event.type === 'error') throw event.error;
    }
  };
  const failure = await run().catch(error => error);
  expect(request).toHaveBeenCalledTimes(1);
  expect(failure).toBeInstanceOf(ContextOverflowError);
  expect(onContextOverflow).toHaveBeenCalledTimes(1);
  expect(fallback).not.toHaveBeenCalled();
  expect(getCooldown('primary')).toBeUndefined();
  expect(JSON.stringify(warning.mock.calls)).not.toContain(rejection);
});

it('does not fold on quoted text, output, competing errors, waits or built-in routes', async () => {
  const error = { message: rejection };
  const first = frame({ error });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const [body, provider, wait] of [
    [frame({ error: { message: 'Example: ' + rejection } })],
    [frame({ error: { message: rejection + ' Retry later.' } })],
    [frame({ error: { ...error, code: 'rate_limit_exceeded' } })],
    [frame({ error: { ...error, status: 503 } })],
    [frame({ error, status: 429 })],
    [frame({ error, type: 'rate_limit_error' })],
    [frame({ error, retry_after_ms: 500 })],
    [frame({ error, choices: [{ index: 0, delta: { content: 'accepted' } }] })],
    [frame({ choices: [{ index: 0, delta: { content: 'accepted' } }] }) + first],
    [first, 'custom', '7'],
    [first, 'openai'],
  ] as const) {
    const headers = new Headers({ 'content-type': 'text/event-stream' });
    if (wait) headers.set('retry-after', wait);
    vi.stubGlobal('fetch', async () => new Response(body, { headers }));
    const failure = await endpoint('openai-completions', provider).complete(params).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ContextOverflowError);
  }
  expect(JSON.stringify(warning.mock.calls)).not.toContain(rejection);
});

it('keeps the same wording as an ordinary answer when it is in model output', async () => {
  const body = frame({ choices: [{ index: 0, delta: { role: 'assistant', content: rejection }, finish_reason: 'stop' }] });
  vi.stubGlobal('fetch', async () => new Response(body + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const result = await endpoint('openai-completions').complete(params);
  expect(result.content).toContainEqual(expect.objectContaining({ type: 'text', text: rejection }));
});

it.each(['recovered', 'still too large', 'nothing to fold'] as const)(
  'handles an initial rejection without a summary call or tool replay (%s)', async outcome => {
    const canFold = outcome !== 'nothing to fold';
    if (outcome !== 'recovered') {
      expectTestLog({ level: 'error', source: 'console', message: canFold
        ? /^\[agent-runner\] context overflow after recovery \{/
        : /^\[agent-runner\] context overflow with nothing to recover \{/ });
    }

    const instruction = 'Compare the two readings.';
    const readings = ['a'.repeat(8000), 'b'.repeat(8000)];
    const execute = vi.fn(async ({ index }: Record<string, unknown>) => ({ content: readings[Number(index)] }));
    const tool = defineTool({ name: 'read_sensor', description: 'Read a sensor',
      inputSchema: { type: 'object', properties: { index: { type: 'number' } } }, execute });
    const sent: string[] = [];
    const stream = (data: object) => new Response(frame(data) + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const index = sent.length;
      sent.push(await new Request(input, init).text());
      if (canFold && index < 2) {
        const call = { index: 0, type: 'function', id: 'sensor-' + index,
          function: { name: 'read_sensor', arguments: JSON.stringify({ index }) } };
        return stream({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] });
      }
      if (index === 3 && outcome === 'recovered') {
        return stream({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Compared.' }, finish_reason: 'stop' }] });
      }
      return stream({ error: { message: rejection } });
    });

    const provider = createRotatingProvider({ providerId: 'custom', networkRetryDelayMs: () => 0, candidates: [
      { profileId: 'primary', providerId: 'custom', modelId: 'fixture', build: async () => endpoint('openai-completions') },
    ] });
    const providers = new ProviderRegistry();
    providers.registerFactory('custom', () => provider);
    const runner = new AgentRunner({ providers, tools: [tool], evolution: { enabled: false },
      config: createConfig({ agent: { defaultProvider: 'custom', defaultModel: 'fixture' } }) });
    const result = await runner.run({ message: instruction });

    // Two tool rounds, a refusal and exactly one smaller main request, or just the refusal.
    expect(sent).toHaveLength(canFold ? 4 : 1);
    expect(execute.mock.calls.map(([args]) => args.index)).toEqual(canFold ? [0, 1] : []);
    expect(result.meta.compactionCount).toBe(canFold ? 1 : 0);
    if (canFold) {
      expect(sent[2]).toContain(readings[0]);
      expect(sent[2]).toContain(readings[1]);
      expect(sent[3].length).toBeLessThan(sent[2].length);
      expect(sent[3]).not.toContain(readings[0]);
      expect(sent[3]).toContain(readings[1]);
      expect(sent[3]).toContain(instruction);
    }
    if (outcome === 'recovered') {
      expect(result.meta.error).toBeUndefined();
      expect(result.text).toBe('Compared.');
    } else {
      expect(result.meta.error?.kind).toBe('context_overflow');
    }
  },
);
