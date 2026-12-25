import { afterEach, expect, it, vi } from 'vitest';
import { createPiProvider } from '../src/providers/pi-provider.js';
import { createStreamProgressDiagnostics } from '../src/providers/stream-progress-diagnostics.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const model = { provider: 'openai', id: 'fixture', name: 'fixture',
  baseUrl: 'https://fixture.invalid/v1', reasoning: true, input: ['text' as const], contextWindow: 10000,
  maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const reasoning = { type: 'reasoning', id: 'PRIVATE_ITEM', status: 'completed', summary: [],
  encrypted_content: 'PRIVATE_CIPHER' };
const message = { type: 'message', id: 'PRIVATE_MESSAGE', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'PRIVATE_ANSWER', annotations: [] }] };
const wire = (event: object) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);

// A slow opaque-reasoning request must be diagnosable before visible output,
// while the SDK's result and number of sends remain unchanged.
it.each((['openai-responses', 'azure-openai-responses', 'openai-codex-responses'] as const)
  .flatMap(api => (['complete', 'stream'] as const).map(mode => ({ api, mode }))))
('observes early provider processing and opaque progress through the real SDK: $api / $mode', async ({ api, mode }) => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', fetch);
  const token = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url');
  const provider = createPiProvider({ provider: 'openai', apiKey: `fixture.${token}.fixture`, customModel: { ...model, api } });
  const records = () => info.mock.calls.filter(call => call[1] === 'provider request progress').map(call => call[2] as any);
  let settled = false;
  const params = { model: 'fixture', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'PRIVATE_PROMPT' }] }],
    onRequestFailure() {} };
  let result: any;
  const running = (async () => {
    if (mode === 'complete') result = await provider.complete(params);
    else for await (const event of provider.stream(params)) {
      expect(event.type).not.toBe('error');
      if (event.type === 'message_end') result = event;
    }
    settled = true;
  })();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  controller.enqueue(wire({ type: 'response.created', response: { id: 'PRIVATE_RESPONSE', status: 'in_progress' } }));
  controller.enqueue(wire({ type: 'response.in_progress', response: { status: 'in_progress' } }));
  controller.enqueue(wire({ type: 'response.output_item.added', output_index: 0,
    item: { ...reasoning, status: 'in_progress', encrypted_content: undefined } }));
  // Inspect diagnostics while the request is still waiting, not only at end.
  await vi.waitFor(() => expect(records().some(row => row.stage === 'reasoning_start')).toBe(true));
  expect(settled).toBe(false);
  controller.enqueue(wire({ type: 'response.output_item.done', output_index: 0, item: reasoning }));
  await vi.waitFor(() => expect(records().some(row => row.stage === 'reasoning_block')).toBe(true));
  expect(settled).toBe(false);
  controller.enqueue(wire({ type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } }));
  controller.enqueue(wire({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'PRIVATE_ANSWER' }));
  controller.enqueue(wire({ type: 'response.output_item.done', output_index: 1, item: message }));
  controller.enqueue(wire({ type: 'response.completed', response: { id: 'PRIVATE_RESPONSE', status: 'completed',
    output: [reasoning, message], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } }));
  controller.close();
  await running;
  expect(result.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'PRIVATE_ANSWER' }));
  const end = records().find(row => row.stage === 'finish');
  expect(end).toMatchObject({ result: 'completed', response_status: 'completed', reasoning_blocks: 1,
    attempt: { request_sequence: 1 }, http_status: 200 });
  expect(end.first_in_progress_ms).toBeLessThanOrEqual(end.first_reasoning_block_ms);
  expect(end.first_reasoning_block_ms).toBeLessThanOrEqual(end.first_text_ms);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(records())).not.toContain('PRIVATE');
});

function diagnosticFixture(api = 'openai-responses', signal?: AbortSignal) {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const diag = createStreamProgressDiagnostics({ api, model: 'PRIVATE_MODEL', signal,
    agentAttempt: 1, candidateIndex: 2 });
  const rows = () => info.mock.calls.filter(c => c[1] === 'provider request progress').map(c => c[2] as any);
  return { diag, rows, at: (time: number) => { now = time; } };
}

it('keeps processing/empty/duplicate signals separate from progress and bounds idle logs', () => {
  const { diag, at, rows } = diagnosticFixture();
  diag.dispatch(); at(100); diag.headers(200);
  at(200); diag.provider({ type: 'response.in_progress' });
  at(300); diag.provider({ type: 'response.output_item.added', item: { type: 'reasoning' } });
  const block = { type: 'response.output_item.done', output_index: 0, item: reasoning };
  at(1000); diag.provider(block);
  at(2500); diag.provider({ type: 'response.output_text.delta', delta: 'PRIVATE_OUTPUT' });
  at(5000);
  for (let i = 0; i < 10000; i++) {
    diag.provider({ type: 'response.in_progress' });
    diag.provider({ type: 'response.output_text.delta', delta: '' });
    diag.provider(block);
    diag.provider({ type: 'ping' });
  }
  at(90000); vi.advanceTimersByTime(180000);
  expect(rows().filter(r => r.stage === 'waiting')).toHaveLength(3);
  expect(rows().filter(r => r.stage === 'waiting').every(r => r.last_progress_ms === 2500)).toBe(true);
  diag.finish('completed'); diag.finish('failed');
  const end = rows().find(r => r.stage === 'finish');
  expect(end).toMatchObject({ first_in_progress_ms: 200, first_reasoning_start_ms: 300,
    first_reasoning_block_ms: 1000, first_text_ms: 2500, reasoning_blocks: 1, progress_events: 2,
    last_progress_ms: 2500, progress_idle_ms: 87500, max_progress_gap_ms: 87500,
    attempt: { agent_attempt: 1, candidate_index: 2 } });
  expect(rows().filter(r => r.stage === 'finish')).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(JSON.stringify(rows())).not.toContain('PRIVATE');
});

it('does not label headers or empty/unfinished reasoning as actual model progress', () => {
  const { diag, rows } = diagnosticFixture();
  diag.dispatch(); diag.headers(200);
  diag.provider({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [], encrypted_content: '' } });
  diag.provider({ type: 'response.output_item.done', output_index: 1, item: { ...reasoning, status: 'in_progress' } });
  diag.finish('closed');
  expect(rows().at(-1)).toMatchObject({ first_event_ms: 0, first_in_progress_ms: null, first_reasoning_block_ms: null,
    first_text_ms: null, last_progress_ms: null, progress_events: 0, wait_phase: 'after_event', result: 'closed' });
});

it('bounds completed reasoning bookkeeping during a provider event flood', () => {
  const { diag, rows } = diagnosticFixture();
  diag.dispatch();
  for (let i = 0; i < 10000; i++) diag.provider({ type: 'response.output_item.done', output_index: i, item: reasoning });
  diag.finish('completed');
  expect(rows().at(-1)).toMatchObject({ reasoning_blocks: 256, completed_items_capped: true, progress_events: 256 });
  expect(rows()).toHaveLength(3); // first event, first block, terminal; no per-block logging.
});

it.each(['completed', 'incomplete', 'failed'] as const)('preserves the provider terminal distinction: %s', status => {
  const { diag, rows } = diagnosticFixture();
  diag.provider({ type: `response.${status}` });
  diag.finish(status);
  expect(rows().at(-1)).toMatchObject({ result: status, response_status: status });
});

it('captures processing status carried by response.created and keeps budget exhaustion distinct from failure', () => {
  const { diag, rows, at } = diagnosticFixture();
  at(50); diag.provider({ type: 'response.created', response: { status: 'in_progress' } });
  at(150); diag.provider({ type: 'response.in_progress' });
  at(200); diag.provider({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } });
  diag.finish('incomplete');
  expect(rows().at(-1)).toMatchObject({ first_in_progress_ms: 50, terminal_signal_ms: 200,
    result: 'incomplete', response_status: 'incomplete', incomplete_reason: 'max_output_tokens', progress_events: 0 });
  expect(rows().filter(r => r.stage === 'in_progress')).toHaveLength(1);
});

it('keeps sanitized timeout cause and the last observed wait stage in the final record', () => {
  const { diag, rows, at } = diagnosticFixture();
  diag.dispatch(); at(90000);
  diag.failure({ code: 'UND_ERR_HEADERS_TIMEOUT', phase: 'before_response' });
  diag.finish('failed');
  expect(rows().at(-1)).toMatchObject({ result: 'failed', wait_phase: 'before_headers',
    headers_ms: null, first_event_ms: null, first_in_progress_ms: null, error_code: 'UND_ERR_HEADERS_TIMEOUT', failure_phase: 'before_response' });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['before_headers', 'processing_reported', 'after_progress'] as const)('records cancellation in %s and releases the wait timer', phase => {
  const controller = new AbortController();
  const { diag, rows } = diagnosticFixture('openai-responses', controller.signal);
  diag.dispatch();
  if (phase !== 'before_headers') diag.provider({ type: 'response.in_progress' });
  if (phase === 'after_progress') diag.provider({ type: 'response.function_call_arguments.delta', delta: '{' });
  controller.abort();
  diag.provider({ type: 'response.output_text.delta', delta: 'PRIVATE_LATE' });
  vi.advanceTimersByTime(180000); diag.finish('completed');
  expect(rows().at(-1)).toMatchObject({ result: 'cancelled', wait_phase: phase });
  expect(rows().filter(r => r.stage === 'finish')).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('observes non-Responses SDK progress without inventing an in_progress signal', () => {
  const { diag, rows, at } = diagnosticFixture('anthropic-messages');
  diag.sdk({ type: 'start' });
  at(100); diag.sdk({ type: 'thinking_start' });
  at(200); diag.sdk({ type: 'thinking_delta', delta: 'PRIVATE_REASONING' });
  at(300); diag.sdk({ type: 'text_delta', delta: 'PRIVATE_ANSWER' });
  at(400); diag.sdk({ type: 'toolcall_delta', delta: '{}' });
  diag.finish('completed');
  expect(rows().at(-1)).toMatchObject({ first_reasoning_start_ms: 100, first_reasoning_delta_ms: 200,
    first_text_ms: 300, first_tool_delta_ms: 400, first_in_progress_ms: null, progress_events: 3 });
  expect(JSON.stringify(rows())).not.toContain('PRIVATE');
});

it('isolates logging failures from model work and still cleans up diagnostics', () => {
  const { diag } = diagnosticFixture();
  vi.spyOn(console, 'info').mockImplementation(() => { throw new Error('logger unavailable'); });
  expect(() => { diag.dispatch(); diag.headers(200); diag.provider({ type: 'response.in_progress' }); diag.finish('completed'); }).not.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps each desktop milestone', () => {
  const { diag, rows } = diagnosticFixture();
  diag.dispatch(); diag.headers(200); diag.provider({ type: 'response.in_progress' });
  diag.finish('completed');
  expect(rows().map(r => r.stage)).toEqual(['headers', 'first_event', 'in_progress', 'finish']);
});
