import { afterEach, expect, it, vi } from 'vitest';
import { AgentRunner, createConfig, createPiProvider, ProviderRegistry } from '#core-agent';
import { expectTestLog } from '../../../helpers/test-log-analysis';
import { createRotatingProvider } from '../../../../src/main/model/core-agent/rotating-provider';
import { mapCoreAgentEvents } from '../../../../src/main/model/core-agent/event-mapper';
import { retryProcessToolEvidence } from '../../../../src/main/features/group_chat/recovery-evidence';
import { _clearAll } from '../../../../src/main/model/core-agent/profile-cooldown';
import { createProviderErrorCapture } from '../../../../src/core-agent/src/providers/provider-error-capture';

afterEach(() => { vi.restoreAllMocks(); _clearAll(); });

function adapter() {
  return createPiProvider({ provider: 'custom', apiKey: 'fixture', customModel: {
    id: 'fixture', name: 'fixture', api: 'openai-completions', provider: 'custom',
    baseUrl: 'https://fixture.invalid/v1', reasoning: false, input: ['text'],
    contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } });
}

const headers = { 'content-type': 'text/event-stream; charset=utf-8' };

it('keeps rejected tool proposals out of the uncertain operations on manual retry', async () => {
  expectTestLog({ level: 'warn', source: 'console', message: /^\[pi-provider\] provider stream failed \{/ });
  const calls = ['first', 'second'].map((id, index) => ({
    index, id, type: 'function', function: { name: 'save_record', arguments: '{}' },
  }));
  const frame = { id: 'fixture', model: 'fixture', choices: [{ index: 0,
    delta: { role: 'assistant', tool_calls: calls }, finish_reason: 'stop',
  }] };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers }));
  const providers = new ProviderRegistry();
  providers.registerFactory('custom', adapter);
  const execute = vi.fn(async () => ({ content: 'saved' }));
  const runner = new AgentRunner({
    config: createConfig({ agent: { defaultProvider: 'custom', defaultModel: 'fixture' }, evolution: { enabled: false } }),
    providers, tools: [{ name: 'save_record', description: 'Save a record', inputSchema: { type: 'object', properties: {} }, execute }],
  });
  const trail = [];
  const errors = [];
  for await (const e of mapCoreAgentEvents(runner.runStream({ message: 'Save both records' }), { failureTrackingScope: {} })) {
    if (e.type === 'event' && e.event?.stream === 'tool') {
      trail.push({ type: 'event' as const, event: { stream: 'tool', data: e.event.data } });
    }
    if (e.type === 'error') errors.push(e.failureCode);
  }
  expect(errors).toEqual(['provider_error']);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(execute).not.toHaveBeenCalled();
  const evidence = retryProcessToolEvidence([{ id: 'failed', ts: '', from: 'agent', to: [], text: '', process: trail }]);
  expect(evidence).toMatchObject({ nativeCallIds: ['first', 'second'], uncertainOperations: [], completedOperations: [] });
  expect(trail.map(item => item.event.data)).toMatchObject([
    { id: 'first', execution_state: 'proposed' }, { id: 'second', execution_state: 'proposed' },
    { id: 'first', phase: 'end', execution_state: 'skipped' }, { id: 'second', phase: 'end', execution_state: 'skipped' },
  ]);
});

it('keeps a broken frame visible despite a trailing DONE and resets evidence between requests', async () => {
  const capture = createProviderErrorCapture('openai-completions');
  const read = async (body: string) => {
    const response = await capture.wrapFetch(async () => new Response(body, { headers }))('https://fixture.invalid');
    expect(await response.text()).toBe(body);
    expect(capture.cause()).toBeUndefined();
    return capture.streamState;
  };
  expect(await read('data: {broken\n\ndata: [DONE]\n\n')).toBe('invalid_json');
  expect(await read('data: {}\n\ndata: [DONE]\n\n')).toBe('done');
  expect(await read('data: ' + 'a'.repeat(17000) + '\n\n')).toBe('oversized');
  expect(await read('data: {}\n\ndata: {')).toBe('incomplete');
});

it.each([
  ['invalid_request_error', 1, 'provider_request'],
  ['opaque', 4, 'provider_retries_exhausted'],
] as const)('keeps retry ownership separate from the final in-band failure (%s)', async (code, attempts, failureCode) => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    'data: ' + JSON.stringify({ error: { code, type: code, message: 'fixture reason' } }) + '\n\n', { headers }));
  const failures: unknown[] = [];
  const rotating = createRotatingProvider({ providerId: 'custom', networkRetryDelayMs: () => 0,
    onRequestFailure: f => failures.push(f),
    candidates: [{ profileId: 'p', providerId: 'custom', modelId: 'fixture', build: async () => adapter() }],
  });
  const providers = new ProviderRegistry();
  providers.registerFactory('custom', () => rotating);
  const runner = new AgentRunner({
    config: createConfig({ agent: { defaultProvider: 'custom', defaultModel: 'fixture' }, evolution: { enabled: false } }),
    providers, tools: [],
  });
  const scope = {};
  for (let run = 1; run <= 2; run++) {
    const errors = [];
    for await (const e of mapCoreAgentEvents(runner.runStream({ message: 'test' }), { failureTrackingScope: scope })) {
      if (e.type === 'error') errors.push(e);
    }
    expect(fetch).toHaveBeenCalledTimes(attempts * run);
    expect(errors).toMatchObject([{ failureCode, retryExhausted: true, text: 'fixture reason' }]);
    expect(failures).toHaveLength(attempts * run);
    expect(failures.at(-1)).toMatchObject({ httpStatus: 200, responseKind: 'sse', streamState: 'error_frame', lastEvent: 'start' });
  }
});

it.each([
  ['empty', '', 'sse', 'no_data'],
  ['malformed', 'data: {broken\n\n', 'sse', 'invalid_json'],
  ['gateway', '<html>private</html>', 'html', undefined],
  ['interrupted', null, 'sse', 'read_error'],
] as const)('keeps distinct, content-free HTTP 200 evidence for %s', async (name, body, responseKind, streamState) => {
  if (name === 'malformed') {
    expectTestLog({ level: 'error', source: 'console', message: /Could not parse message into JSON/ });
    expectTestLog({ level: 'error', source: 'console', message: /From chunk:/ });
  }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    body ?? new ReadableStream({ pull(c) { c.error(new TypeError('private')); } }, { highWaterMark: 0 }),
    { headers: name === 'gateway' ? { 'content-type': 'text/html; private' } : headers }));
  const failures: unknown[] = [];
  const events = [];
  for await (const ev of adapter().stream({ model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
    onRequestFailure: f => failures.push(f) })) events.push(ev.type);
  expect(events).toContain('error');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(failures).toMatchObject([{ phase: 'after_response', httpStatus: 200, responseKind, lastEvent: 'start' }]);
  expect((failures[0] as { streamState?: string }).streamState).toBe(streamState);
  expect(JSON.stringify(failures)).not.toMatch(/private|broken/);
});
