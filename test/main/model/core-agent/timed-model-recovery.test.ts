import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompletionParams, CompletionResult, LLMProvider } from '#core-agent';
import { _clearAll } from '../../../../src/main/model/core-agent/profile-cooldown';
import { createRotatingProvider, type RotatingCandidate } from '../../../../src/main/model/core-agent/rotating-provider';

const params: CompletionParams = {
  model: 'primary',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
};

async function answer(provider: LLMProvider, mode: 'stream' | 'complete'): Promise<string> {
  if (mode === 'complete') {
    const block = (await provider.complete(params)).content[0];
    return block?.type === 'text' ? block.text : '';
  }
  let text = '';
  for await (const event of provider.stream(params)) {
    if (event.type === 'text_delta') text += event.text;
  }
  return text;
}

describe.each(['stream', 'complete'] as const)('rate limits within one task (%s)', mode => {
  afterEach(() => { vi.useRealTimers(); _clearAll(); });

  it.each([
    { source: 'configured HTTP 429', error: { status: 429, headers: { 'retry-after': '3' } }, timed: true },
    { source: 'configured in-band throttle', error: {
      providerRequestRejected: true, providerStreamRejection: true,
      cause: { code: 'rate_limit_exceeded' }, retryAfterMs: 3000,
    }, timed: true },
    { source: 'configured 429 without a delay', error: { status: 429 }, timed: false },
  ])('returns to the preferred model only after a specified wait: $source', async ({ error, timed }) => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const providerId = 'custom';
    const candidate = (modelId: string): RotatingCandidate => ({
      profileId: 'shared', providerId, modelId,
      async build() {
        const request = () => {
          calls.push(modelId);
          if (calls.length === 1) throw Object.assign(new Error('Throttled'), error);
        };
        return {
          id: modelId, name: modelId,
          async *stream() { request(); yield { type: 'text_delta' as const, text: modelId }; },
          async complete(): Promise<CompletionResult> {
            request();
            return { model: modelId, content: [{ type: 'text', text: modelId }], stopReason: 'end_turn',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
          },
        };
      },
    });
    const provider = createRotatingProvider({ providerId, candidates: [candidate('primary'), candidate('backup')] });
    expect(await answer(provider, mode)).toBe('backup');
    vi.advanceTimersByTime(2999);
    expect(await answer(provider, mode)).toBe('backup');
    vi.advanceTimersByTime(1);
    const expected = timed ? 'primary' : 'backup';
    expect(await answer(provider, mode)).toBe(expected);
    expect(calls).toEqual(['primary', 'backup', 'backup', expected]);
  });
});
