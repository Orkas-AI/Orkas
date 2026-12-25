import { createHash } from 'node:crypto';
import { createLogger } from '../shared/logger.js';

const log = createLogger('pi-provider');
const RESPONSE_APIS = new Set(['openai-responses', 'azure-openai-responses', 'openai-codex-responses']);
const object = (v: unknown): Record<string, any> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : undefined;
const nonempty = (v: unknown): boolean => typeof v === 'string' && v.length > 0;
const count = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  ? Math.min(v, 1_000_000_000) : null;
let attemptSequence = 0;
/** Content-free observations only. Never emits model events, resets a timeout,
 * reads a body, or retains reasoning text/ciphertext. Constant per-event work;
 * at most 256 completed-item indexes, eight milestones, three wait snapshots
 * and one terminal record per invocation. Existing logger owns delivery limits. */
export function createStreamProgressDiagnostics(options: {
  api: string; model: string; signal?: AbortSignal;
  sequence?: number; agentAttempt?: number; candidateIndex?: unknown;
}) {
  const started = performance.now();
  const elapsed = () => Math.min(1_000_000_000, Math.max(0, Math.round(performance.now() - started)));
  const responses = RESPONSE_APIS.has(options.api);
  const identity = {
    attempt_ref: ++attemptSequence,
    request_sequence: options.sequence ?? null,
    // Custom model/connection names can contain private identifiers. Group by
    // bounded hash.
    model_ref: options.model.length <= 256 ? createHash('sha256').update(options.model).digest('hex').slice(0, 12) : null,
    protocol: responses ? 'responses' : 'sdk',
    agent_attempt: count(options.agentAttempt), candidate_index: count(options.candidateIndex),
  };
  const facts = {
    dispatch_ms: null as number | null, dispatch_count: 0, headers_ms: null as number | null,
    http_status: null as number | null, first_event_ms: null as number | null,
    first_in_progress_ms: null as number | null, first_reasoning_start_ms: null as number | null,
    first_reasoning_block_ms: null as number | null, first_reasoning_delta_ms: null as number | null,
    first_text_ms: null as number | null, first_tool_delta_ms: null as number | null,
    last_progress_ms: null as number | null, max_progress_gap_ms: 0,
    reasoning_blocks: 0, progress_events: 0, completed_items_capped: false,
    response_status: 'unknown', incomplete_reason: 'none', terminal_signal_ms: null as number | null,
    error_code: 'unknown', failure_phase: 'unknown',
  };
  const completed = new Set<number>();
  let finished = false;
  let snapshots = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const emit = (stage: string, extra: Record<string, unknown> = {}) => {
    // All fields are scalar and bounded before crossing the logger boundary.
    const summary = stage === 'finish' || stage === 'waiting';
    // Group correlation fields so terminal records remain below the existing
    // logger's 32-key object cap, including result and wait/error phase.
    try { log.info('provider request progress', { attempt: identity,
      ...(summary ? { ...facts, progress_idle_ms: facts.last_progress_ms === null ? null : elapsed() - facts.last_progress_ms } : {}),
      stage, elapsed_ms: elapsed(), ...extra }); }
    catch { /* Diagnostics must not alter request delivery. */ }
  };
  const first = (key: keyof typeof facts, stage: string) => {
    if (facts[key] !== null) return;
    (facts as Record<string, unknown>)[key] = elapsed();
    emit(stage);
  };
  const progress = (key: 'first_reasoning_block_ms' | 'first_reasoning_delta_ms' | 'first_text_ms' | 'first_tool_delta_ms', stage: string) => {
    const now = elapsed();
    facts.max_progress_gap_ms = Math.max(facts.max_progress_gap_ms, now - (facts.last_progress_ms ?? facts.dispatch_ms ?? 0));
    facts.last_progress_ms = now;
    facts.progress_events = Math.min(1_000_000_000, facts.progress_events + 1);
    first(key, stage);
  };
  const phase = () => facts.last_progress_ms !== null ? 'after_progress'
    : facts.first_in_progress_ms !== null || facts.first_reasoning_start_ms !== null ? 'processing_reported'
    : facts.first_event_ms !== null ? 'after_event' : facts.headers_ms !== null ? 'after_headers'
    : facts.dispatch_ms !== null ? 'before_headers' : 'before_dispatch';
  const finish = (result: 'completed' | 'incomplete' | 'failed' | 'cancelled' | 'closed') => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    options.signal?.removeEventListener('abort', abort);
    emit('finish', { result: options.signal?.aborted ? 'cancelled' : result, wait_phase: phase(),
      max_progress_gap_ms: Math.max(facts.max_progress_gap_ms, elapsed() - (facts.last_progress_ms ?? facts.dispatch_ms ?? 0)) });
    completed.clear();
  };
  const abort = () => finish('cancelled');
  const arm = () => {
    if (timer || finished || options.signal?.aborted) return;
    options.signal?.addEventListener('abort', abort, { once: true });
    timer = setInterval(() => {
      if (finished) return;
      emit('waiting', { snapshot: ++snapshots, wait_phase: phase() });
      if (snapshots >= 3) clearInterval(timer);
    }, 30_000);
    timer.unref?.();
  };
  const terminal = (status: string) => {
    if (facts.terminal_signal_ms !== null) return;
    facts.response_status = status;
    facts.terminal_signal_ms = elapsed();
  };
  return {
    dispatch() {
      if (finished) return;
      if (facts.dispatch_ms === null) facts.dispatch_ms = elapsed();
      facts.dispatch_count = Math.min(1_000_000_000, facts.dispatch_count + 1);
      arm();
    },
    headers(status: number) {
      if (finished) return;
      facts.http_status = status >= 100 && status <= 599 && Number.isInteger(status) ? status : null;
      first('headers_ms', 'headers');
      arm();
    },
    provider(value: unknown) {
      if (finished || options.signal?.aborted || !responses) return;
      const e = object(value);
      if (!e || typeof e.type !== 'string' || !e.type.startsWith('response.') && e.type !== 'error') return;
      first('first_event_ms', 'first_event');
      if (e.type === 'response.in_progress' || e.type === 'response.created' && e.response?.status === 'in_progress') {
        if (facts.terminal_signal_ms === null) facts.response_status = 'in_progress';
        first('first_in_progress_ms', 'in_progress');
      }
      if (e.type === 'response.output_item.added' && e.item?.type === 'reasoning') first('first_reasoning_start_ms', 'reasoning_start');
      if (e.type === 'response.output_item.done' && e.item?.type === 'reasoning'
        && (e.item.status === undefined || e.item.status === 'completed')) {
        const index = e.output_index;
        if (Number.isSafeInteger(index) && index >= 0 && !completed.has(index)) {
          if (completed.size >= 256) { facts.completed_items_capped = true; return; }
          completed.add(index);
          // A completed empty block is not progress. Inspect only bounded
          // structure; never copy, serialize, or scan the contents of strings.
          const parts = (v: unknown, type: string) => Array.isArray(v) && v.length <= 32
            && v.some(p => p?.type === type && nonempty(p.text));
          if (nonempty(e.item.encrypted_content) || parts(e.item.summary, 'summary_text') || parts(e.item.content, 'reasoning_text')) {
            facts.reasoning_blocks++;
            progress('first_reasoning_block_ms', 'reasoning_block');
          }
        }
      }
      if (e.type === 'response.reasoning_summary_text.delta' || e.type === 'response.reasoning_text.delta') {
        if (nonempty(e.delta)) progress('first_reasoning_delta_ms', 'reasoning_delta');
      } else if (e.type === 'response.output_text.delta') {
        if (nonempty(e.delta)) progress('first_text_ms', 'text');
      } else if (e.type === 'response.function_call_arguments.delta' || e.type === 'response.custom_tool_call_input.delta') {
        if (nonempty(e.delta)) progress('first_tool_delta_ms', 'tool_delta');
      }
      if (e.type === 'response.completed') terminal('completed');
      else if (e.type === 'response.incomplete') {
        const reason = e.response?.incomplete_details?.reason;
        facts.incomplete_reason = reason === 'max_output_tokens' || reason === 'content_filter' ? reason : 'unknown';
        terminal('incomplete');
      }
      else if (e.type === 'response.failed' || e.type === 'error') terminal('failed');
    },
    sdk(e: { type: string; delta?: unknown }) {
      if (finished || options.signal?.aborted) return;
      // Responses already observes the pre-mapping hook, including complete().
      // Do not double count the SDK's projection of the same deltas.
      if (!responses) {
        arm();
        first('first_event_ms', 'first_event');
        if (e.type === 'thinking_start') first('first_reasoning_start_ms', 'reasoning_start');
        if (nonempty(e.delta)) {
          if (e.type === 'text_delta') progress('first_text_ms', 'text');
          else if (e.type === 'thinking_delta') progress('first_reasoning_delta_ms', 'reasoning_delta');
          else if (e.type === 'toolcall_delta') progress('first_tool_delta_ms', 'tool_delta');
        }
      }
    },
    failure(failure: { code: string; phase: string } | undefined) {
      if (finished || !failure) return;
      // Only closed fields from the owning request-error sanitizer are accepted.
      facts.error_code = failure.code;
      facts.failure_phase = failure.phase;
    },
    finish,
  };
}
