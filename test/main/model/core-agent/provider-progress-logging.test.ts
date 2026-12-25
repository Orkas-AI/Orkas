import { afterEach, expect, it, vi } from 'vitest';
import { createStreamProgressDiagnostics } from '../../../../src/core-agent/src/providers/stream-progress-diagnostics';
import { redact } from '../../../../src/main/logger';

afterEach(() => vi.restoreAllMocks());

it('keeps terminal timing and failure facts through the production logger caps', () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const diag = createStreamProgressDiagnostics({ api: 'openai-responses', model: 'fixture', sequence: 3 });
  diag.dispatch(); diag.headers(200);
  diag.provider({ type: 'response.in_progress' });
  diag.failure({ code: 'UND_ERR_BODY_TIMEOUT', phase: 'after_response' });
  diag.finish('failed');
  const records = info.mock.calls.filter(c => c[1] === 'provider request progress');
  const delivered = redact(records.at(-1)!, new WeakSet(), { nodes: 0, chars: 0 }, 0, true) as any[];
  expect(delivered[2]).toMatchObject({ result: 'failed', wait_phase: 'processing_reported',
    error_code: 'UND_ERR_BODY_TIMEOUT', failure_phase: 'after_response', first_text_ms: null,
    first_in_progress_ms: expect.any(Number), attempt: { request_sequence: 3 } });
  expect(JSON.stringify(delivered)).not.toContain('truncated');
});
