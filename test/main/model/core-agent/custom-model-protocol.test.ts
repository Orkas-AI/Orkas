import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCustomOutputLimitCompatibility } from '../../../../src/main/model/core-agent/custom-output-limit';
import { normalizeAnthropicBaseUrl } from '../../../../src/main/model/custom-model-url';
import { createCustomOpenAICompatibleProvider, createDeepSeekProvider, createMoonshotProvider } from '../../../../src/main/model/core-agent/external-providers';
const config = { apiKey: 'synthetic-custom-protocol', baseUrl: 'https://gateway.example.test', modelId: 'claude-gateway-alias', contextWindow: 131072, maxTokens: 32768 };
const params = { model: config.modelId, maxTokens: 512, messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }] };
function anthropicSuccess() {
 const events = [
  { type: 'message_start', message: { id: 'msg-fixture', type: 'message', role: 'assistant', model: config.modelId, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
 ];
 return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
function chatSuccess(model: string) {
 const chunk = { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model,
  choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] };
 return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

function responsesSuccess(model: string) {
 const message = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'hello', annotations: [] }] };
 const response = { id: 'resp_fixture', object: 'response', status: 'completed', model, output: [message],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
 const events = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
  { type: 'response.output_item.done', output_index: 0, item: message }, { type: 'response.completed', response }];
 return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } });
}

afterEach(() => vi.restoreAllMocks());
describe('custom model protocol wire contract', () => {
 const preference = { ...params, reasoning: 'high' as const, requestMetadata: { modelThinkingPreference: true } };
 it.each([
  { protocol: 'openai', field: 'reasoning_effort', response: () => chatSuccess(config.modelId) },
  { protocol: 'responses', field: 'reasoning.effort', response: () => responsesSuccess(config.modelId) },
  { protocol: 'anthropic', field: 'thinking.type', response: anthropicSuccess },
 ] as const)('keeps the same model usable when $protocol rejects the selected effort', async ({ protocol, field, response }) => {
  const custom = { ...config, protocol, apiKey: `synthetic-unsupported-${protocol}` };
  let baseline: any;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   baseline = JSON.parse(String(init?.body));
   return response();
  });
  await (await createCustomOpenAICompatibleProvider(custom)).complete(params);
  const wires: any[] = [];
  fetch.mockImplementation(async (_url, init) => {
   const wire = JSON.parse(String(init?.body));
   wires.push(wire);
   const choice = protocol === 'openai' ? wire.reasoning_effort
    : protocol === 'responses' ? wire.reasoning?.effort : wire.thinking?.type;
   return choice ? Response.json({ error: { code: 'unsupported_value', param: field } }, { status: 400 }) : response();
  });
  const provider = await createCustomOpenAICompatibleProvider({ ...custom, thinkingLevel: 'high' });
  const events = [];
  for await (const event of provider.stream(preference)) events.push(event);
  expect(events.filter(event => event.type === 'message_end')).toHaveLength(1);
  expect(events.some(event => event.type === 'error')).toBe(false);
  expect(wires).toHaveLength(2);
  expect(wires[1]).toEqual(baseline);
  const rebuilt = await createCustomOpenAICompatibleProvider({ ...custom, thinkingLevel: 'high' });
  expect((await rebuilt.complete(preference)).content).toContainEqual(expect.objectContaining({ type: 'text', text: 'hello' }));
  expect(wires).toHaveLength(3);
  expect(wires[2]).toEqual(baseline);
 });
 it.each([
  { status: 401, code: 'unsupported_parameter', param: 'reasoning_effort', usePreference: true },
  { status: 429, code: 'unsupported_value', param: 'reasoning_effort', usePreference: true },
  { status: 400, code: 'content_filter', param: 'reasoning_effort', usePreference: true },
  { status: 400, code: 'invalid_request_error', param: null, usePreference: true },
  { status: 400, code: 'unsupported_parameter', param: 'tools', usePreference: true },
  { status: 400, code: 'unsupported_parameter', param: 'reasoning_effort', usePreference: false },
 ])('preserves HTTP $status error $code on $param or caller-selected effort', async ({ status, code, param, usePreference }) => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: { code, param,
   message: 'Synthetic rejection naming reasoning_effort' } }, { status }));
  const provider = await createCustomOpenAICompatibleProvider({ ...config, thinkingLevel: 'high' });
  await expect(provider.complete(usePreference ? preference : { ...preference, requestMetadata: undefined })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
 });
 it('does not retry a rejection after cancellation', async () => {
  const controller = new AbortController();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
   controller.abort();
   return Response.json({ error: { code: 'unsupported_parameter', param: 'reasoning_effort' } }, { status: 400 });
  });
  const provider = await createCustomOpenAICompatibleProvider({ ...config, thinkingLevel: 'high' });
  await expect(provider.complete({ ...preference, signal: controller.signal })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
 });
 it('does not replay an accepted stream after it has emitted output', async () => {
  const chunk = { id: 'partial', model: config.modelId, choices: [{ index: 0,
   delta: { role: 'assistant', content: 'first part' }, finish_reason: null }] };
  const error = { error: { code: 'unsupported_value', param: 'reasoning_effort', message: 'Synthetic stream failure' } };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
   [chunk, error].map(value => `data: ${JSON.stringify(value)}\n\n`).join(''),
   { headers: { 'content-type': 'text/event-stream' } },
  ));
  const provider = await createCustomOpenAICompatibleProvider({ ...config, thinkingLevel: 'high' });
  const events = [];
  for await (const event of provider.stream(preference)) events.push(event);
  expect(events).toContainEqual({ type: 'text_delta', text: 'first part' });
  expect(events.filter(event => event.type === 'error')).toHaveLength(1);
  expect(fetch).toHaveBeenCalledTimes(1);
 });
 it('stops after the default request also fails', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   const wire = JSON.parse(String(init?.body));
   return wire.reasoning_effort
    ? Response.json({ error: { code: 'unsupported_parameter', param: 'reasoning_effort' } }, { status: 400 })
    : Response.json({ error: { code: 'model_not_found' } }, { status: 404 });
  });
  const provider = await createCustomOpenAICompatibleProvider({ ...config, apiKey: 'synthetic-two-failures', thinkingLevel: 'high' });
  await expect(provider.complete(preference)).rejects.toMatchObject({ statusCode: 404 });
  expect(fetch).toHaveBeenCalledTimes(2);
 });
 it.each(['catalog', 'custom'] as const)('sends every DeepSeek Chat level through the %s path', async route => {
  const bodies: any[] = [];
  const modelId = 'deepseek-v4-pro';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   bodies.push(JSON.parse(String(init?.body)));
   return chatSuccess(modelId);
  });
  const direct = { ...config, modelId, baseUrl: 'https://api.deepseek.com/v1' };
  for (const level of [undefined, 'off', 'low', 'high', 'max'] as const) {
   const provider = route === 'catalog' ? await createDeepSeekProvider({ ...direct, thinkingLevel: level })
    : await createCustomOpenAICompatibleProvider({ ...direct, thinkingLevel: level });
   const events = [];
   for await (const event of provider.stream({ ...params, model: modelId, reasoning: level })) events.push(event);
   expect(events).toContainEqual({ type: 'text_delta', text: 'hello' });
   expect(events.some(event => event.type === 'error')).toBe(false);
  }
  expect(bodies.map(body => [body.thinking?.type, body.reasoning_effort])).toEqual([
   [undefined, undefined], ['disabled', undefined], ['enabled', 'low'], ['enabled', 'high'], ['enabled', 'max'],
  ]);
 });
 it('keeps every generic Chat level distinct on a gateway without model metadata', async () => {
  const bodies: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   bodies.push(JSON.parse(String(init?.body)));
   return chatSuccess(config.modelId);
  });
  for (const level of [undefined, 'low', 'medium', 'high'] as const) {
   await (await createCustomOpenAICompatibleProvider({ ...config, thinkingLevel: level })).complete({ ...params, reasoning: level });
  }
  expect(bodies.map(body => body.reasoning_effort)).toEqual([undefined, 'low', 'medium', 'high']);
 });
 it('uses official model-specific efforts in OpenAI Chat Completions', async () => {
  const modelId = 'gpt-5.2';
  const bodies: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   bodies.push(JSON.parse(String(init?.body)));
   return chatSuccess(modelId);
  });
  for (const level of [undefined, 'off', 'low', 'medium', 'high', 'xhigh'] as const) {
   const provider = await createCustomOpenAICompatibleProvider({ ...config, modelId, baseUrl: 'https://api.openai.com/v1', thinkingLevel: level });
   expect((await provider.complete({ ...params, model: modelId, reasoning: level })).content)
    .toContainEqual({ type: 'text', text: 'hello' });
  }
  expect(bodies.map(body => body.reasoning_effort)).toEqual([undefined, 'none', 'low', 'medium', 'high', 'xhigh']);
 });
 const responsesEfforts = [
  { modelId: 'gpt-5', baseUrl: 'https://api.openai.com/v1', levels: ['minimal', 'low', 'medium', 'high'] },
  { modelId: 'gpt-5.2', baseUrl: 'https://api.openai.com/v1', levels: ['off', 'low', 'medium', 'high', 'xhigh'] },
  { modelId: 'deepseek-v4-pro', baseUrl: 'https://api.deepseek.com', levels: ['off', 'low', 'high', 'max'] },
 ] as const;
 it.each(responsesEfforts)('sends and completes each declared Responses effort for $modelId', async ({ modelId, baseUrl, levels }) => {
  const bodies: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   bodies.push(JSON.parse(String(init?.body)));
   return responsesSuccess(modelId);
  });
  for (const level of [undefined, ...levels]) {
   const provider = await createCustomOpenAICompatibleProvider({ ...config, modelId, baseUrl, protocol: 'responses', thinkingLevel: level });
   const result = await provider.complete({ ...params, model: modelId, reasoning: level });
   expect(result.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'hello' }));
  }
  expect(bodies.map(body => body.reasoning?.effort)).toEqual([undefined, ...levels.map(level => level === 'off' ? 'none' : level)]);
 });
 it('uses DeepSeek Messages thinking and effort fields for every supported level', async () => {
  const bodies: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   bodies.push(JSON.parse(String(init?.body)));
   return anthropicSuccess();
  });
  const modelId = 'deepseek-v4-pro';
  for (const level of [undefined, 'off', 'low', 'high', 'max'] as const) {
   const provider = await createCustomOpenAICompatibleProvider({ ...config, modelId, protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic', thinkingLevel: level });
   expect((await provider.complete({ ...params, model: modelId, reasoning: level })).content)
    .toContainEqual({ type: 'text', text: 'hello' });
  }
  expect(bodies.map(body => [body.thinking?.type, body.output_config?.effort])).toEqual([
   [undefined, undefined], ['disabled', undefined], ['adaptive', 'low'], ['adaptive', 'high'], ['adaptive', 'max'],
  ]);
 });
 it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)('sends adaptive Messages effort %s for Claude Opus', async level => {
  let body: any;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   body = JSON.parse(String(init?.body));
   return anthropicSuccess();
  });
  const modelId = 'claude-opus-5-5';
  const provider = await createCustomOpenAICompatibleProvider({ ...config, modelId, protocol: 'anthropic',
   baseUrl: 'https://api.anthropic.com', thinkingLevel: level });
  expect((await provider.complete({ ...params, model: modelId, reasoning: level })).content)
   .toContainEqual({ type: 'text', text: 'hello' });
  expect(body).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: level } });
 });
 it('sends the Kimi K3 levels as distinct efforts', async () => {
  const modelId = 'kimi-k3';
  const bodies: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   bodies.push(JSON.parse(String(init?.body)));
   return chatSuccess(modelId);
  });
  const provider = await createMoonshotProvider({ apiKey: config.apiKey, modelId });
  for (const level of ['low', 'high', 'max'] as const) await provider.complete({ ...params, model: modelId, reasoning: level });
  expect(bodies.map(body => body.reasoning_effort)).toEqual(['low', 'high', 'max']);
 });
 it('round-trips custom Responses tools and images through the real SDK', async () => {
  const wires: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   wires.push(JSON.parse(String(init?.body)));
   const first = wires.length === 1;
   const item = first ? { type: 'function_call', id: 'fc_lookup', call_id: 'call_lookup', name: 'lookup', arguments: '{"key":"42"}', status: 'completed' }
    : { type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Ready: 5827', annotations: [] }] };
   const response = { id: 'resp_fixture', status: 'completed', model: config.modelId, output: [item], usage: { input_tokens: 3, output_tokens: 2 } };
   const events = [{ type: 'response.created', response: { ...response, output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: first ? { ...item, arguments: '' } : { ...item, content: [] } },
    ...(first ? [{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"key":"42"}' }]
      : [{ type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
         { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Ready: 5827' }]),
    { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }];
   return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  const provider = await createCustomOpenAICompatibleProvider({ ...config, protocol: 'responses', supportsVision: true });
  const schema = { type: 'object', properties: { key: { type: 'string' }, limit: { type: 'integer' } }, required: ['key'] };
  const input: any = { model: config.modelId, maxTokens: 512,
   tools: [{ name: 'lookup', description: 'Read status', inputSchema: schema }],
   messages: [{ role: 'user', content: [{ type: 'text', text: 'Read status' }, { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }] }] };
  const first = await provider.complete(input);
  const call: any = first.content.find(b => b.type === 'tool_use');
  expect(call).toMatchObject({ name: 'lookup', input: { key: '42' } });
  input.messages.push({ role: 'assistant', content: first.content }, { role: 'user', content: [{ type: 'tool_result', toolUseId: call.id, content: 'Ready: 5827' }] });
  expect((await provider.complete(input)).content).toContainEqual(expect.objectContaining({ type: 'text', text: 'Ready: 5827' }));
  expect(wires).toHaveLength(2);
  expect(wires[0].tools[0]).toMatchObject({ type: 'function', name: 'lookup', strict: false, parameters: schema });
  expect(wires[0].input[0].content).toContainEqual(expect.objectContaining({ type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' }));
  const output = wires[1].input.find((x: any) => x.type === 'function_call_output');
  expect(output).toMatchObject({ call_id: 'call_lookup', output: expect.stringContaining('5827') });
 });
 it.each(['complete', 'stream', 'validateAuth'] as const)('uses Responses for a custom %s without Chat compatibility rewriting', async mode => {
  const calls: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
   calls.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
   const response = { id: 'resp_fixture', object: 'response', status: 'completed', model: config.modelId,
    output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
   const events = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...response.output[0], content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'hello' },
    { type: 'response.output_item.done', output_index: 0, item: response.output[0] },
    { type: 'response.completed', response }];
   return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  const provider = await createCustomOpenAICompatibleProvider({ ...config, protocol: 'responses', supportsReasoning: true, reasoningEffort: 'medium' });
  if (mode === 'complete') expect((await provider.complete(params)).content).toContainEqual(expect.objectContaining({ type: 'text', text: 'hello' }));
  else if (mode === 'validateAuth') expect(await provider.validateAuth()).toBe(true);
  else { const events = []; for await (const e of provider.stream(params)) events.push(e); expect(events).toContainEqual({ type: 'text_delta', text: 'hello' }); }
  expect(calls).toHaveLength(1);
  expect(new URL(calls[0].url).pathname).toBe('/responses');
  expect(calls[0].headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
  expect(calls[0].body.input).toBeInstanceOf(Array);
  expect(calls[0].body.messages).toBeUndefined();
  expect(calls[0].body.max_tokens).toBeUndefined();
  expect(calls[0].body.max_completion_tokens).toBeUndefined();
  expect(calls[0].body.max_output_tokens).toBe(mode === 'validateAuth' ? 16 : 512);
  expect(calls[0].body.reasoning?.effort).toBe(mode === 'validateAuth' ? 'none' : 'medium');
 });
 it.each(['complete', 'stream', 'validateAuth'] as const)('dispatches a clean Anthropic %s request through the real SDK', async mode => {
  const calls: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
   calls.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
   return anthropicSuccess();
  });
  const provider = await createCustomOpenAICompatibleProvider({ ...config, apiKey: `synthetic-${mode}`, protocol: 'anthropic' });
  if (mode === 'complete') expect((await provider.complete(params)).content).toContainEqual({ type: 'text', text: 'hello' });
  else if (mode === 'validateAuth') expect(await provider.validateAuth()).toBe(true);
  else { const events = []; for await (const e of provider.stream(params)) events.push(e); expect(events).toContainEqual({ type: 'text_delta', text: 'hello' }); expect(events.some(e => e.type === 'error')).toBe(false); }
  expect(calls).toHaveLength(1);
  expect(new URL(calls[0].url).pathname).toBe('/v1/messages');
  expect(calls[0].headers.get('x-api-key')).toBe(`synthetic-${mode}`);
  expect(calls[0].body.max_tokens).toBe(mode === 'validateAuth' ? 1 : 512);
  expect(calls[0].body.max_completion_tokens).toBeUndefined();
 });
 it.each(['/v1', '/v1/messages'])('normalizes the common Anthropic endpoint suffix %s instead of duplicating it', async suffix => {
  const urls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => { urls.push(String(url)); return anthropicSuccess(); });
  await (await createCustomOpenAICompatibleProvider({ ...config, baseUrl: normalizeAnthropicBaseUrl(config.baseUrl + suffix), protocol: 'anthropic' })).complete(params);
  expect(new URL(urls[0]).pathname).toBe('/v1/messages');
 });
 it('does not reuse a learned OpenAI output field in an Anthropic request with otherwise identical configuration', async () => {
  const compat = createCustomOutputLimitCompatibility(config); let count = 0;
  await compat.wrapFetch(async () => ++count === 1
   ? Response.json({ error: { code: 'unsupported_parameter', param: 'max_tokens' } }, { status: 400 })
   : new Response('{}', { headers: { 'content-type': 'application/json' } }))(
    config.baseUrl + '/chat/completions', { method: 'POST', body: JSON.stringify({ model: config.modelId, max_tokens: 512 }) });
  const wires: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => { wires.push(JSON.parse(String(init?.body))); return anthropicSuccess(); });
  await (await createCustomOpenAICompatibleProvider({ ...config, protocol: 'anthropic' })).complete(params);
  expect(wires).toHaveLength(1);
  expect(wires[0]).toHaveProperty('max_tokens', 512);
  expect(wires[0]).not.toHaveProperty('max_completion_tokens');
 });
 it('preserves native Messages system, image and tool-result blocks', async () => {
  let body: any;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
   body = JSON.parse(String(init?.body)); return anthropicSuccess();
  });
  const provider = await createCustomOpenAICompatibleProvider({ ...config, protocol: 'anthropic' });
  await provider.complete({ model: config.modelId, maxTokens: 512, systemPrompt: 'Fixture system',
   tools: [{ name: 'lookup', description: 'Fixture lookup', inputSchema: { type: 'object', properties: {} } }],
   messages: [
    { role: 'user', content: [{ type: 'text', text: 'Inspect image' },
     { type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseId: 'toolu_fixture', content: 'Found fixture' }] },
   ],
  });
  expect(body.system).toContainEqual(expect.objectContaining({ type: 'text', text: 'Fixture system' }));
  expect(body.tools).toContainEqual(expect.objectContaining({ name: 'lookup', input_schema: expect.objectContaining({ type: 'object', properties: {} }) }));
  expect(body.messages[0].content).toContainEqual(expect.objectContaining({
   type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
  }));
  expect(body.messages[1].content).toContainEqual(expect.objectContaining({ type: 'tool_use', id: 'toolu_fixture', name: 'lookup' }));
  expect(body.messages[2].content).toContainEqual(expect.objectContaining({ type: 'tool_result', tool_use_id: 'toolu_fixture' }));
  expect(body.messages.some((message: any) => message.role === 'tool' || message.role === 'system')).toBe(false);
 });

});
