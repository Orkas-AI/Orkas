import { describe, expect, it } from 'vitest';
import {
  classifyCliUpstreamError,
  hasCliBalanceShortfall,
} from '../../../../src/main/features/local_agents/diagnostics';

describe('local_agents/diagnostics › classifyCliUpstreamError', () => {
  // Wording from Claude Code 2.1.340 against a local fake API and from the
  // failures users saw (2026-12-08 to 12-11); account details replaced.
  it.each([
    {
      label: 'safeguards refusal (structured)',
      facts: { refused: true, kind: 'invalid_request',
        text: "API Error: Opus 5.5's safeguards flagged this session (https://www.anthropic.com/legal/aup)." },
      expected: { cli_upstream_error: 'content_refused' },
    },
    {
      label: 'safeguards refusal (wording only)',
      facts: { text: "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). "
        + "This sometimes happens with safe, normal conversations. Details: `[frontier_llm]` Message ID: msg_x" },
      expected: { cli_upstream_error: 'content_refused' },
    },
    {
      label: 'relay with no channel for the fallback model',
      facts: { status: 503, kind: 'server_error',
        text: 'API Error: 503 分组 default 下模型 deepseek-v4-pro 无可用渠道（distributor） (request id: x). '
          + 'This is a server-side issue, usually temporary — try again in a moment.' },
      expected: { cli_upstream_error: 'upstream_unavailable', cli_upstream_status: 503 },
    },
    {
      label: 'gateway with no accounts (wording only)',
      facts: { text: 'API Error: 503 {"error":"service unavailable: no available account: service unavailable: no available accounts"}.' },
      expected: { cli_upstream_error: 'upstream_unavailable', cli_upstream_status: 503 },
    },
    {
      label: 'API spend cap reached',
      facts: { status: 400, kind: 'unknown',
        text: 'API Error: 400 You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.' },
      expected: { cli_upstream_error: 'quota_exhausted', cli_upstream_status: 400 },
    },
    {
      label: 'relay balance reported as an auth failure',
      facts: { status: 403, kind: 'authentication_failed',
        text: 'Failed to authenticate. API Error: 403 Not enough quota to pre-consume for this request: ¥0.29 remaining, ¥0.30 required' },
      expected: { cli_upstream_error: 'quota_exhausted', cli_upstream_status: 403 },
    },
    {
      label: 'credit balance too low',
      facts: { status: 400, kind: 'billing_error', text: 'Credit balance is too low' },
      expected: { cli_upstream_error: 'quota_exhausted', cli_upstream_status: 400 },
    },
    {
      label: 'per-minute throttling',
      facts: { status: 429, kind: 'rate_limit',
        text: 'API Error: Request rejected (429) · Number of request tokens has exceeded your per-minute rate limit' },
      expected: { cli_upstream_error: 'rate_limited', cli_upstream_status: 429 },
    },
    {
      label: 'invalid key',
      facts: { status: 401, kind: 'authentication_failed', text: 'Invalid API key · Fix external API key' },
      expected: { cli_upstream_error: 'auth_failed', cli_upstream_status: 401 },
    },
    {
      label: 'other rejected request',
      facts: { status: 400, kind: 'unknown', text: 'API Error: 400 messages.0.content: field required' },
      expected: { cli_upstream_error: 'request_rejected', cli_upstream_status: 400 },
    },
    {
      label: 'provider overloaded',
      facts: { status: 529, kind: 'server_error', text: 'API Error: 529 Overloaded.' },
      expected: { cli_upstream_error: 'upstream_unavailable', cli_upstream_status: 529 },
    },
    {
      label: 'another CLI reporting a status in its own words',
      facts: { text: 'stream error: unexpected status 503 Service Unavailable' },
      expected: { cli_upstream_error: 'upstream_unavailable', cli_upstream_status: 503 },
    },
    {
      label: 'a plan limit',
      facts: { text: "You've hit your usage limit. Upgrade or try again later." },
      expected: { cli_upstream_error: 'quota_exhausted' },
    },
    {
      label: 'a rate limit worded like a plan limit',
      facts: { text: "You've hit your rate limit. Please slow down." },
      expected: { cli_upstream_error: 'rate_limited' },
    },
  ])('classifies $label', ({ facts, expected }) => {
    expect(classifyCliUpstreamError(facts)).toEqual(expected);
  });

  it('prefers the structured status over wording', () => {
    expect(classifyCliUpstreamError({ status: 503, text: 'rate limit hit upstream' }))
      .toEqual({ cli_upstream_error: 'upstream_unavailable', cli_upstream_status: 503 });
    expect(classifyCliUpstreamError({ kind: 'server_error' }))
      .toEqual({ cli_upstream_error: 'upstream_unavailable' });
  });

  it.each([
    'claude exited with code 1',
    'ENOENT: no such file or directory',
    'Wrote report_503.md and summary-429.txt',
    '',
  ])('leaves a failure that names no upstream refusal unclassified: %s', (text) => {
    expect(classifyCliUpstreamError({ text })).toEqual({});
  });

  it('reads both the terminal error and the newest stderr lines of a long failure', () => {
    const noise = Array.from({ length: 180 }, (_, index) => `debug: step ${index} finished`).join('\n');
    expect(classifyCliUpstreamError({ text: `opencode exited with code 1\n${noise}\nProviderError: upstream server is overloaded` }))
      .toEqual({ cli_upstream_error: 'upstream_unavailable' });
    expect(classifyCliUpstreamError({ text: `API Error: 429 slow down\n${noise}\nprocess ended` }))
      .toEqual({ cli_upstream_error: 'rate_limited', cli_upstream_status: 429 });
  });

  it('keeps only real HTTP error statuses', () => {
    for (const status of [200, 399, 600, 503.5, Number.NaN]) {
      expect(classifyCliUpstreamError({ status })).toEqual({});
    }
  });
});

describe('local_agents/diagnostics › balance guidance', () => {
  it.each([
    ['API Error: 400 Credit balance is too low', true],
    ['insufficient_balance', true],
    ['余额不足', true],
    ['额度不足', false],
    ['insufficient_quota', false],
    ['API usage limits. You will regain access tomorrow.', false],
  ] as const)('separates balance evidence from quota reporting for %s', (text, shortfall) => {
    expect(classifyCliUpstreamError({ text }).cli_upstream_error).toBe('quota_exhausted');
    expect(hasCliBalanceShortfall(text)).toBe(shortfall);
  });
});
