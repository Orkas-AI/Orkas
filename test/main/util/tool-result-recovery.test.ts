import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentRunner, createConfig, ProviderRegistry, type CompletionParams, type LLMProvider } from '#core-agent';
import { createToolResultTools } from '../../../src/main/model/core-agent/tool-result-tools';
import { capToolResultWithRetry, ToolResultPersistenceError } from '../../../src/main/util/tool-result-cap';
import * as data from '../../../src/main/util/tool-result-data';
import * as estimate from '../../../src/main/util/token-estimate';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'result-recovery-')); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});
const options = () => ({ toolResultsDir: path.join(root, 'store'), maxInlineTokens: 100 });
const reader = () => createToolResultTools({ ...options(), materializeDir: path.join(root, 'copies'),
  isProgrammaticToolCallContext: () => false })[0];
const fault = () => { throw new TypeError('PRIVATE_TRANSFORM_FAULT'); };

it.each([false, true])('keeps the saved text readable when preview generation fails (stream=%s)', async stream => {
  const opts = options();
  fs.mkdirSync(opts.toolResultsDir);
  const spool = path.join(opts.toolResultsDir, 'spool');
  const content = 'PRIVATE_TEXT' + '字'.repeat(900) + 'tail-42';
  if (stream) fs.writeFileSync(spool, content);
  const preview = vi.spyOn(data, 'describeToolResultData').mockImplementation(fault);
  const adoption = { persisted: false };
  vi.useFakeTimers();
  const pending = capToolResultWithRetry('produce', { content, isError: true,
    ...(stream ? { streamedOutput: { path: spool, size: Buffer.byteLength(content), sourceTruncated: true, adoption } } : {}),
  }, { state: {} }, opts).catch(err => err);
  await vi.advanceTimersByTimeAsync(4200);
  const result = await pending;
  expect(result.persistedOutput?.ref).toMatch(/^produce\.[a-f0-9]{64}$/);
  expect(preview).toHaveBeenCalledTimes(1);
  expect(adoption.persisted).toBe(stream);
  expect(fs.readdirSync(opts.toolResultsDir)).toEqual([result.persistedOutput.ref + '.txt']);
  expect(result.isError).toBe(true);
  expect(result.content).toContain('status="error"');
  expect(result.content).toContain('source_truncated="' + stream + '"');
  expect(result.content).not.toMatch(/PRIVATE_|tail-42/);
  expect(result.content).not.toContain(root);
  const ref = /<persisted-output ref="([^"]+)"/.exec(result.content)?.[1];
  expect(ref).toBe(result.persistedOutput.ref);
  const read = await reader().execute({ action: 'read', requests: [{ ref, cursor: 0 }] }, { state: {} });
  expect(read.content).toContain(content);
});

it('recovers a short result through the model-visible ref after one file append', async () => {
  const file = path.join(root, 'effect');
  const output = 'receipt-5689';
  const providers = new ProviderRegistry();
  const requests: CompletionParams[] = [];
  const usage = { inputTokens: 10, outputTokens: 10, totalTokens: 20 };
  providers.registerFactory('fixture', () => ({
    id: 'fixture', name: 'fixture', validateAuth: async () => true,
    complete: async () => { throw new Error('unexpected complete'); },
    async *stream(params: CompletionParams) {
      requests.push(params);
      const ref = /<persisted-output ref="([^"]+)"/.exec(
        params.messages.flatMap(m => m.content).find(b => b.type === 'tool_result')?.content ?? '')?.[1];
      if (requests.length === 1 || (requests.length === 2 && ref)) {
        yield { type: 'message_end', model: 'fixture', usage, stopReason: 'tool_use', content: [
          { type: 'tool_use', id: ref ? 'fetch' : 'append', name: ref ? 'tool_result' : 'append',
            input: ref ? { action: 'read', requests: [{ ref, cursor: 0 }] } : {} },
        ] } as const;
      } else {
        yield { type: 'message_end', model: 'fixture', usage, stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] } as const;
      }
    },
  } as LLMProvider));
  const runner = new AgentRunner({ providers, config: createConfig({
    agent: { defaultProvider: 'fixture', defaultModel: 'fixture', maxRetries: 0 },
  }), tools: [reader(), { name: 'append', description: 'Append once', inputSchema: { type: 'object' },
    async execute() { fs.appendFileSync(file, 'one'); return { content: output }; } }],
    transformToolResult(name, result, ctx) {
      if (name === 'append') vi.spyOn(estimate, 'estimateBudgetTokenQuarters').mockImplementationOnce(fault);
      return capToolResultWithRetry(name, result, ctx, options());
    },
  });
  const final = await runner.run({ message: 'Append once and check the receipt' });
  expect(final.meta.error).toBeUndefined();
  expect(fs.readFileSync(file, 'utf8')).toBe('one');
  expect(JSON.stringify(requests[1].messages)).toContain('persisted-output');
  expect(JSON.stringify(requests[1].messages)).not.toMatch(/receipt-5689|PRIVATE_TRANSFORM_FAULT/);
  expect(requests).toHaveLength(3);
  expect(JSON.stringify(requests[2].messages)).toContain(output);
  expect(fs.readdirSync(options().toolResultsDir)).toHaveLength(1);
});

it('defers images when admission throws and retains the text and original image without another budget charge', async () => {
  const images = [{ data: 'YQ==', mediaType: 'image/png' }];
  const ledger = { remainingTokens: 500, toolImageAdmission: vi.fn(fault) };
  const ctx = { state: { toolResultInlineLedger: ledger } };
  // Fail the first image save. Retrying admission would repeat the failing conversion.
  const save = vi.spyOn(fs.promises, 'mkdir').mockRejectedValueOnce(new Error('temporary save failure'));
  const result = await capToolResultWithRetry('produce', { content: 'abcd', images }, ctx, options());
  expect(save.mock.calls.filter(([dir]) => dir === options().toolResultsDir)).toHaveLength(2);
  expect(result.images).toBeUndefined();
  expect(result.content).toContain('abcd');
  expect(ledger.remainingTokens).toBe(499);
  expect(ledger.toolImageAdmission).toHaveBeenCalledTimes(1);
  const ref = /<deferred-images ref="([^"]+)"/.exec(result.content)?.[1];
  const read = await reader().execute({ action: 'read_image', requests: [{ ref, image_index: 1 }] }, { state: {} });
  expect(read.images).toEqual(images);
});

it.each(['tool_result', 'chat_history'])('does not turn a failed %s retrieval into another stored wrapper', async name => {
  vi.spyOn(estimate, 'estimateBudgetTokenQuarters').mockImplementationOnce(fault);
  await expect(capToolResultWithRetry(name, { content: 'already read' }, { state: {} }, options())).rejects.toThrow(TypeError);
  expect(fs.existsSync(options().toolResultsDir)).toBe(false);
});

it('does not start a recovery write if cancelled during conversion', async () => {
  const controller = new AbortController();
  vi.spyOn(estimate, 'estimateBudgetTokenQuarters').mockImplementationOnce(() => {
    controller.abort();
    return fault();
  });
  await expect(capToolResultWithRetry('produce', { content: 'short' },
    { state: {}, signal: controller.signal }, options())).rejects.toMatchObject({ name: 'AbortError' });
  expect(fs.existsSync(options().toolResultsDir)).toBe(false);
});

it('retries only storage when preserving a short result fails', async () => {
  const opts = options();
  fs.writeFileSync(opts.toolResultsDir, 'occupied');
  const sizing = vi.spyOn(estimate, 'estimateBudgetTokenQuarters').mockImplementationOnce(fault);
  vi.useFakeTimers();
  const pending = capToolResultWithRetry('produce', { content: 'short' }, { state: {} }, opts).catch(err => err);
  await vi.advanceTimersByTimeAsync(4200);
  expect(await pending).toBeInstanceOf(ToolResultPersistenceError);
  expect(sizing).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(opts.toolResultsDir, 'utf8')).toBe('occupied');
});
