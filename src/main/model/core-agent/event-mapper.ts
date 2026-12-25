/**
 * Event mapper — translates core-agent `AgentRunEvent` objects into the
 * Orkas `StreamEvent` shape that `features/*` + the renderer already
 * consume (see `main/model/client.ts`'s StreamEvent export, and the
 * `_IPC_ROUTES` + renderer `process` handling in renderer/app.js).
 *
 * Mapping rules:
 *   text_delta → native phases pass through; phase-less provider text is
 *                classified from structured model-round/tool events (never
 *                from natural-language content). Tool-using rounds become
 *                commentary; terminal rounds become final_answer.
 *   thinking   → structured reasoning lifecycle; this boundary sanitizes
 *                provider reasoning before UI/persistence, coalesces live
 *                updates, bounds their preview, and preserves full terminal text
 *   tool_delta → first named/id-bearing delta emits the visible
 *                {phase:'start'} milestone before argument assembly
 *   tool_start → emits {phase:'progress'} with complete input when an early
 *                milestone exists, otherwise falls back to {phase:'start'}
 *   tool_progress → {type:'event', event:{stream:'tool', data:{phase:'progress', id, name, message}}}
 *   tool_end   → {type:'event', event:{stream:'tool', data:{phase:'end', id, name, isError, result_preview}}}
 *                + optional errorCode/errorSeverity for recoverable guard rails
 *   retry      → silent current-call draft cleanup for native recovery;
 *                legacy events without the silent flag keep their localized
 *                progress display through `friendlyRetryReason`
 *   provider_fallback → non-blocking credential warning; the run continues
 *                       on the next configured candidate
 *   context_status → {type:'event', event:{stream:'context', data:{phase,...}}}
 *                    — semantic only; renderer localizes the phase
 *   compaction → {type:'progress', text: 'compacted <before>→<after> tokens'}
 *   done (ok)  → {type:'final', text}; the host owns stream completion
 *   done (err) → {type:'error', text: localized error}; same completion owner
 *
 * The returned generator is ready to be `yield*`'d straight out of
 * `streamChatWithModel`.
 */

import { ToolApprovalTimings } from './approval-timing';
import { createLogger } from '../../logger';
import { t } from '../../i18n';
import { ALL_CONFIGURED_RATE_LIMITED_MESSAGE } from './rate-limit-messages';
import type { StreamEvent } from '../client';
import { parseSkillPath } from '../../features/expert_signals/skill_path';
import { userAgentsDir, userMarketplaceAgentsDir, userSystemSkillsDir } from '../../paths';
import { providerLabel } from '../provider_catalog';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  classifyTransientNetworkErrorForDisplay,
  isStorageFullError,
} from '../../../core-agent/src/shared/errors';
import { formatUserVisibleModelError, providerHttpErrorLabel, providerRejectionDetail } from './user-visible-errors';
import { providerCredentialFailure } from '../../../core-agent/src/shared/provider-error-facts';
import { sanitizeLogTextForUpload } from '../../util/log-sanitize';
import { redactPaths } from '../../util/redact';

const log = createLogger('model');

type CA = typeof import('#core-agent');
type AgentRunEvent = CA extends { AgentRunner: infer _ } ? import('#core-agent').AgentRunEvent : never;

/** Convert provider reasoning into a safe, complete single-line process-pane
 * detail. Callers use patches for live transport so completeness does not
 * multiply IPC volume as the reasoning grows. */
export function sanitizePublicReasoningSummary(value: unknown): string {
  return redactPaths(sanitizeLogTextForUpload(String(value ?? '')))
    .replace(/\s+/g, ' ')
    .trim();
}

const REASONING_PROGRESS_INTERVAL_MS = 250;
const MAX_LIVE_REASONING_SUMMARY_CHARS = 2_048;

// Start at a complete line, retaining the preceding redaction context too.
// Secret-field separators and authentication schemes can span whitespace and
// newlines. A single long line therefore requires full sanitization: a fixed
// amount of slack cannot protect a token or path of arbitrary length.
const LIVE_REASONING_SANITIZE_SLACK_CHARS = 4_096;

export function boundedLiveReasoningSummary(value: unknown): string {
  const raw = String(value ?? '');
  let window = MAX_LIVE_REASONING_SUMMARY_CHARS + LIVE_REASONING_SANITIZE_SLACK_CHARS;
  const lineStart = (end: number) => {
    for (let i = end; i >= 0; i -= 1) {
      const code = raw.charCodeAt(i);
      if (code === 10 || code === 13) return i + 1;
    }
    return 0;
  };
  const contextStart = () => {
    if (raw.length <= window) return 0;
    let start = lineStart(raw.length - window);
    let previous = start - 1;
    while (previous >= 0 && /[\s=:]/.test(raw[previous])) previous -= 1;
    return lineStart(previous);
  };
  let start = contextStart();
  let sanitized = sanitizePublicReasoningSummary(raw.slice(start));
  while (start > 0 && sanitized.length <= MAX_LIVE_REASONING_SUMMARY_CHARS) {
    window *= 4;
    start = contextStart();
    sanitized = sanitizePublicReasoningSummary(raw.slice(start));
  }
  if (start === 0 && sanitized.length <= MAX_LIVE_REASONING_SUMMARY_CHARS) return sanitized;
  return `…${sanitized.slice(-(MAX_LIVE_REASONING_SUMMARY_CHARS - 1))}`;
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return index;
}

export interface MapCoreAgentEventsOptions {
  userId?: string;
  /** Task conversations can display an unclassified draft and move it into
   * the process body at a structured commentary boundary. Authoring consumers
   * retain their existing protocol buffering unless they opt in. */
  streamUnphasedText?: boolean;
  /** Preserve an already displayed task draft when cancellation interrupts
   * the source before a structured phase boundary arrives. */
  registerTextAbortFlush?: (flush: (() => StreamEvent | null) | null) => void;
  /** Opaque identity of the persisted model session that owns this run.
   *  Repeated-failure guidance is isolated by object identity and is released
   *  automatically when the session cache releases the underlying session. */
  failureTrackingScope: object;
  /** Provider of the candidate that owned the latest model call. Rotation can
   *  end on another provider than the run's primary label; a terminal error
   *  is attributed (and Orkas billing trusted) by the provider that produced it. */
  outcomeProviderId?: () => string | undefined;
  outcomeModelLabel?: () => string | undefined;
  /** Whether development-only process diagnostics may be rendered. Defaults
   *  to false so a missing caller option cannot expose internal routing. */
  isDev?: boolean;
  /** Active run root. Used only to attach semantic UI metadata; the path is
   *  never copied into the additional field or exposed as a new log value. */
  workingDir?: string;
  /** UI-only metadata collected while rendering the skills prompt block.
   *  This avoids a second skill scan and does not change model-visible text. */
  skillDisplayNameById?: ReadonlyMap<string, string>;
  /** UI-only Skill identity collected for each run-scoped `@skill/<read-ref>`.
   *  Values deliberately omit physical roots so process events can label
   *  virtual entry/reference reads without persisting host paths. */
  skillMetadataByReadRef?: ReadonlyMap<string, {
    id: string;
    name: string;
    source: string;
  }>;
  /** UI-only metadata collected before the run starts. Used to label
   *  read_file(agent.json) process rows without scanning agents again. */
  agentDisplayNameById?: ReadonlyMap<string, string>;
  /** UI-only metadata from the exact visible Connector snapshot used to
   * construct the runner. Live list/call checks may refresh the same map. */
  connectorDisplayNameById?: ReadonlyMap<string, string>;
  /** Monotonic lifecycle clock used for persisted per-tool end-to-end timing.
   *  Production uses performance.now(); tests may inject a deterministic clock. */
  nowMs?: () => number;
  /** Registers a privacy-safe terminal reasoning flush for the outer abort
   *  wrapper. The wrapper can stop a wedged provider before another raw event
   *  reaches this mapper, so cancellation must close the live row explicitly. */
  registerReasoningAbortFlush?: (flush: (() => StreamEvent | null) | null) => void;
}

export interface SkillReadEventMetadata {
  skill_id: string;
  skill_name: string;
  skill_system: 'A.custom' | 'A.platform' | 'B' | 'system';
  skill_file: string;
}

export interface AgentReadEventMetadata {
  agent_id: string;
  agent_name: string;
  agent_system: 'custom' | 'marketplace';
}

interface ConnectorEventMetadata {
  connector_id: string;
}

type AgentErrorMeta = {
  kind: 'auth' | 'rate_limit' | 'context_overflow' | 'timeout' | 'provider_error' | 'storage';
  message: string;
  code?: string;
  statusCode?: number;
  providerCode?: string;
  requestRejected?: true;
};

function explicitProviderAccessFailure(error: AgentErrorMeta): 'auth' | 'permission' | null {
  const kind = providerCredentialFailure({ code: error.providerCode }, false);
  return kind === 'auth' || kind === 'permission' ? kind : null;
}

function modelFailureDetails(
  error: AgentErrorMeta,
  hasVisibleText: boolean,
  providerId?: string,
): Pick<StreamEvent, 'failureKind' | 'failureCode' | 'failurePhase' | 'failureRawCode' | 'retryExhausted'> {
  if (error.code === 'TASK_TOKEN_LIMIT_REACHED') {
    return { failureKind: 'model', failureCode: 'task_token_limit_reached', retryExhausted: true };
  }
  if (error.code === 'TOOL_RESULT_PERSISTENCE_FAILED') {
    return { failureKind: 'model', failureCode: 'tool_result_persistence_failed', retryExhausted: true };
  }
  if (error.code === 'SESSION_PERSISTENCE_FAILED') {
    return { failureKind: 'model', failureCode: 'session_persistence_failed', retryExhausted: true };
  }
  if (error.code === 'CONTEXT_CAPACITY_INSUFFICIENT') {
    return { failureKind: 'model', failureCode: 'context_capacity_insufficient', failurePhase: 'preflight' };
  }
  const rawCode = String(error.code || '').trim();
  const code = rawCode.toUpperCase();
  // These terminal codes are emitted after the owning retry policy finishes.
  // Progress events, transient error kinds and error prose do not prove that
  // budget was exhausted. Keep classification independent for UI/telemetry.
  const retryExhausted = code === 'PROVIDER_NETWORK_EXHAUSTED'
    || code === 'PROVIDER_RETRIES_EXHAUSTED'
    || code === 'RETRY_EXHAUSTED';
  const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 0;
  const explicitAccess = explicitProviderAccessFailure(error);
  const credentialKind = explicitAccess ?? providerCredentialFailure(error);
  const transientKind = classifyTransientNetworkErrorForDisplay(error);
  let failureCode = 'provider_error';
  const failurePhase: NonNullable<StreamEvent['failurePhase']> = hasVisibleText ? 'model_text' : 'provider_wait';

  if (isStorageFullError(error)) failureCode = 'storage_full';
  else if (code === 'OUTPUT_LIMIT') failureCode = 'provider_max_tokens';
  else if (code === 'PROVIDER_CANDIDATES_UNAVAILABLE') failureCode = 'provider_unavailable';
  // A structured upstream status remains a service error even when the
  // request reached the host's connection retry limit.
  else if (Number.isInteger(statusCode) && statusCode >= 500 && statusCode <= 599
    && !credentialKind && error.kind !== 'context_overflow' && error.kind !== 'auth' && error.kind !== 'rate_limit') {
    failureCode = `provider_http_${statusCode}`;
  }
  // Rotation uses this wrapper for any unclassified failure that ended the
  // candidate chain, including an unchanged request it never retried. A 4xx
  // below it remains an endpoint rejection for advice and dashboards.
  else if (explicitAccess) failureCode = `provider_${explicitAccess}`;
  else if (code === 'PROVIDER_RETRIES_EXHAUSTED') {
    failureCode = statusCode >= 400 && statusCode < 500 ? `provider_http_${statusCode}`
      : error.requestRejected ? 'provider_request' : 'provider_retries_exhausted';
  }
  else if (code === 'PROVIDER_NO_FIRST_EVENT_TIMEOUT') failureCode = 'provider_no_first_event';
  else if (code === 'PROVIDER_EMPTY_NORMAL') failureCode = 'empty_response_normal';
  else if (code === 'PROVIDER_EMPTY_SAFETY') failureCode = 'empty_response_safety';
  else if (code === 'PROVIDER_EMPTY_UNKNOWN') failureCode = 'empty_response_unknown';
  else if (code === 'PROVIDER_EMPTY_TRANSPORT') failureCode = 'provider_network';
  else if (code === 'PROVIDER_EMPTY_RESPONSE') failureCode = 'empty_response_unknown';
  else if (code === 'PROVIDER_NETWORK_EXHAUSTED') failureCode = 'provider_network';
  else if (credentialKind) failureCode = `provider_${credentialKind}`;
  else if (transientKind === 'timeout') failureCode = 'provider_timeout';
  else if (transientKind === 'connection_dropped' || transientKind === 'network') failureCode = 'provider_network';
  else if (/^(ECONN|ENET|EAI_|ETIMEDOUT|UND_ERR_)/.test(code)) failureCode = 'provider_network';
  else if (code === 'NO_PROVIDER') failureCode = 'provider_not_configured';
  else if (error.kind === 'auth') failureCode = 'provider_auth';
  else if (error.kind === 'rate_limit') failureCode = 'provider_rate_limit';
  // A main-call overflow can occur without a summary attempt, including after
  // model-free folding. Summary failures have their own context_status receipts.
  else if (error.kind === 'context_overflow') failureCode = 'context_overflow';
  else if (error.kind === 'timeout') failureCode = 'provider_timeout';
  else if (/INVALID_REQUEST|INVALID_ARGUMENT|INVALID_SCHEMA|MODEL_NOT_FOUND|UNSUPPORTED_MODEL/.test(code)) failureCode = 'provider_request';
  // An endpoint-level HTTP client rejection (custom/BYOK endpoint gone, bad
  // request without a body, …). The status is syntax-bounded into the code so
  // dashboards can separate "your endpoint is broken" from provider_error.
  else if (statusCode >= 400 && statusCode < 500) failureCode = `provider_http_${statusCode}`;

  // Whatever still lands in the generic bucket keeps the original machine
  // code as sample-only diagnostics so the next reclassification pass works
  // from codes, not error prose.
  const failureRawCode = failureCode === 'provider_error' && rawCode
    ? rawCode.slice(0, 64)
    : undefined;
  return {
    failureKind: 'model',
    failureCode,
    failurePhase,
    ...(failureRawCode ? { failureRawCode } : {}),
    ...(retryExhausted ? { retryExhausted: true } : {}),
  };
}

/**
 * Short tool-result preview for the event log. Kept under ~300 chars so
 * the renderer's process panel doesn't blow up with multi-KB tool outputs
 * (the full body is already in the PersistentSession jsonl if needed).
 */
function resultPreview(s: string, max = 300): string {
  if (!s) return '';
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? oneLine.slice(0, max) + '…' : oneLine;
}

/**
 * When `util/tool-result-cap.ts` spills an oversized in-process tool
 * result to disk, it rewrites `result.content` into a
 * `<persisted-output ref="..." ...>` marker. New runners carry the backing
 * path as model-hidden `tool_end.persistedOutput` metadata. This legacy parser
 * remains for old persisted sessions/events whose marker embedded the path.
 *
 * Returns `{ path, size }` when the marker is present, `null` otherwise
 * (most tool calls don't spill — their result is just the raw output
 * string, exposed directly through the `output` field on the event).
 *
 * Exposed for unit testing.
 */
export function extractPersistedOutputPath(result: string): { path: string; size: number } | null {
  if (!result || typeof result !== 'string') return null;
  // Match the opening tag only; the body and closing tag can be huge.
  // tool-result-cap.ts owns the format — keep this regex in sync.
  const m = /<persisted-output\b[^>]*?\bsize="(\d+)"[^>]*?\bpath="([^"]+)"/.exec(result);
  if (!m) return null;
  return { path: m[2], size: Number(m[1]) };
}

/**
 * Translate a raw retry reason (usually `err.message` from core-agent) into
 * a short user-facing phrase. The raw strings come from undici / pi-ai /
 * provider SDKs and are English / code-like; the process panel is
 * user-facing so we map the common families here. The actual user-visible
 * string is resolved via i18n (`t()`).
 *
 * Preserve unknown diagnostics rather than inventing a network/account cause.
 */
export function friendlyRetryReason(reason: string): string {
  const r = (reason || '').toLowerCase();
  if (!r) return reason || '';
  // 5xx gateway/upstream failures first — "504 Gateway Timeout" contains
  // the word "timeout" but is really an upstream problem, not our client.
  if (/\b(502|503|504)\b|bad gateway|service unavailable|gateway timeout/.test(r)) {
    return t('errors.network.unavailable');
  }
  if (/\bcodex sse response headers timed out after \d+ms\b|\bsse response headers timed out\b|\bresponse headers? (timed out|timeout)\b|\bheaders? (timed out|timeout)\b|\btimed out\b|\btimeout\b|etimedout|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout/.test(r)) {
    return t('errors.network.timeout');
  }
  if (/\bterminated\b|stream ended without finish_reason|missing finish_reason|without finish_reason|missing final (chunk|event)|without final (chunk|event)|socket (hang up|closed|close)|fetch failed|websocket (error|closed|close)|\bws (error|closed|close)\b|connection (closed|close|reset|dropped|terminated)|stream (closed|close|interrupted|disconnected|reset|terminated)|premature close|err_stream_premature_close|econnreset|epipe|und_err_socket/.test(r)) {
    return t('errors.network.connection_dropped');
  }
  if (providerCredentialFailure(reason) === 'rate_limit') return t('errors.network.rate_limited');
  if (/\b500\b|internal server error/.test(r)) return t('errors.network.server_error');
  if (/\b529\b|overloaded/.test(r)) return t('errors.network.overloaded');
  if (/econnrefused/.test(r)) return t('errors.network.refused');
  if (/enetunreach|enetdown|eai_again/.test(r)) return t('errors.network.unreachable');
  return reason;
}

function localizeKnownRunnerText(text: string, code?: string): string {
  if (code === 'TASK_TOKEN_LIMIT_REACHED') return t('chat.cost_limit_reached');
  if (code === 'TOOL_RESULT_PERSISTENCE_FAILED') return t('errors.tool_result_save_failed');
  if (code === 'SESSION_PERSISTENCE_FAILED') return t('errors.session_save_failed');
  const trimmed = String(text || '').trim();
  if (isStorageFullError({ message: trimmed, code })) return t('errors.storage_full');
  if (/^PROVIDER_EMPTY_(?:RESPONSE|NORMAL|SAFETY|UNKNOWN|TRANSPORT)$/.test(String(code || '').trim().toUpperCase())) {
    return t('model.empty_response');
  }
  if (trimmed === ALL_CONFIGURED_RATE_LIMITED_MESSAGE) return t('errors.model_rate_limited_all_configured');
  if (trimmed === '(Tool loop limit reached)') return t('model.tool_loop_limit_reached');
  if (trimmed === 'Run aborted') return t('model.run_aborted');
  if (trimmed === 'Max retries exceeded') return t('model.max_retries_exceeded');
  if (trimmed === 'empty response') return t('model.empty_response');
  // context_status progress copy (agent/runner.ts::prepareContextBeforeModelCall).
  // The runner emits stable English source strings; visible copy is localized
  // here, the owning i18n chokepoint for runner-generated text.
  if (trimmed === 'Compacting conversation history...') return t('model.context_history_summary_start');
  if (trimmed === 'Conversation history compacted') return t('model.context_history_summary_done');
  if (trimmed === 'Compacting current-turn tool context...') return t('model.context_active_compaction_start');
  if (trimmed === 'Current-turn tool context compacted') return t('model.context_active_compaction_done');
  return text;
}

type ModelFailureTrackingState = {
  customEndpointConsecutiveFailures: number;
  consecutiveMaxTokensFailures: number;
  consecutiveRequestRejections: number;
  customModelUnproductiveFailures: number;
};

/** Session-local terminal-failure guidance. The cached PersistentSession
 * instance is the opaque key in production, so separate accounts,
 * conversations, and actors cannot influence one another. Weak ownership
 * also keeps this diagnostic heuristic aligned with the existing session
 * lifecycle without persisting ids or introducing a second cleanup path. */
let modelFailureTrackingBySession = new WeakMap<object, ModelFailureTrackingState>();

function modelFailureTrackingState(scope: object): ModelFailureTrackingState {
  const existing = modelFailureTrackingBySession.get(scope);
  if (existing) return existing;
  const created = {
    customEndpointConsecutiveFailures: 0,
    consecutiveMaxTokensFailures: 0,
    consecutiveRequestRejections: 0,
    customModelUnproductiveFailures: 0,
  };
  modelFailureTrackingBySession.set(scope, created);
  return created;
}

/** Consecutive endpoint-level terminal failures for the user-defined custom
 * provider (W4-1). One 4xx can be a transient upstream hiccup; the sampled
 * incident was three consecutive `410 (no body)` runs where the user only
 * ever saw "模型调用失败：410" and left with zero output. From the second
 * consecutive endpoint-level failure the visible error names the real
 * problem — the configured endpoint/key — instead of the bare status. The
 * counter is a session-local UX heuristic and resets on the next successful
 * custom-provider run. */
const CUSTOM_ENDPOINT_FAILURE_THRESHOLD = 2;

const NO_BODY_HTTP_RE = /\b(4\d\d)\s+status code\s*\(\s*no body\s*\)/i;

/** Statuses that say the configured URL itself is wrong or retired. Any
 * other 4xx only rejects this request: on 2026-09-20 two `400 (no body)`
 * runs told a qwen user her endpoint was "dead or moved", and the same
 * service answered again seven minutes later. */
const ENDPOINT_GONE_STATUSES = new Set([404, 405, 410]);

function endpointGoneStatus(error: AgentErrorMeta, failureCode: string): number | null {
  // Account failures already have authoritative status/code diagnostics. A
  // no-body SDK message must not overwrite them with endpoint suspicion.
  if (providerCredentialFailure(error)) return null;
  const fromCode = /^provider_http_(4\d\d)$/.exec(failureCode)?.[1];
  const fromMessage = NO_BODY_HTTP_RE.exec(String(error.message || ''))?.[1];
  if (!fromCode && !fromMessage) return null;
  const status = typeof error.statusCode === 'number' ? error.statusCode : Number(fromCode || fromMessage);
  return ENDPOINT_GONE_STATUSES.has(status) ? status : null;
}

/** Exposed for unit tests so cases cannot inherit another case's WeakMap. */
export function resetCustomEndpointFailureTracking(): void {
  modelFailureTrackingBySession = new WeakMap<object, ModelFailureTrackingState>();
}

/** Consecutive terminal provider_max_tokens failures (W4-2). One overrun is
 * normal on a long answer; the sampled 8B-model case hit six error turns
 * because a small output cap kept truncating every reply and nothing ever
 * said the MODEL was the problem. From the second consecutive overrun the
 * visible error adds "this model's output cap is small — switch models or
 * split the task". Same session-local heuristic shape as the endpoint counter
 * above. */

function maxTokensAdvice(
  tracking: ModelFailureTrackingState,
  failureCode: string,
): string | null {
  if (failureCode !== 'provider_max_tokens') {
    tracking.consecutiveMaxTokensFailures = 0;
    return null;
  }
  tracking.consecutiveMaxTokensFailures += 1;
  if (tracking.consecutiveMaxTokensFailures < 2) return null;
  return t('errors.model_output_cap_repeated');
}

/** Consecutive terminal request rejections in a session. The count describes
 * recent outcomes only, since the requests can use different input or models. */
const REQUEST_REJECTION_FAILURE_CODES = new Set(['provider_http_400', 'provider_http_422', 'provider_request']);

function requestRejectionAdvice(
  tracking: ModelFailureTrackingState,
  failureCode: string,
): string | null {
  if (!REQUEST_REJECTION_FAILURE_CODES.has(failureCode)) {
    tracking.consecutiveRequestRejections = 0;
    return null;
  }
  tracking.consecutiveRequestRejections += 1;
  if (tracking.consecutiveRequestRejections < 2) return null;
  return t('errors.model_request_rejected_repeated');
}

/** Terminal outcomes where a user-configured custom model ran but produced no
 * answer: an empty reply (including reasoning only) or the 30-minute
 * no-progress stop. 2026-11-18..20 sample: one account's self-hosted models
 * ended 19 runs with "empty response" and 2 with the no-progress stop, and the
 * user left after two days of retries. Provider safety-filtered empties keep
 * their own meaning and are not counted. */
const CUSTOM_MODEL_UNPRODUCTIVE_FAILURE_CODES = new Set([
  'empty_response',
  'empty_response_normal',
  'empty_response_unknown',
  'idle_timeout',
]);
const CUSTOM_MODEL_UNPRODUCTIVE_THRESHOLD = 2;

/** From the second consecutive such outcome in a session, suggest choosing a
 * stronger model. Any other outcome breaks the streak. */
function customModelUnproductiveAdvice(
  tracking: ModelFailureTrackingState,
  providerId: string | undefined,
  failureCode: string,
): string | null {
  if (providerId !== 'custom' || !CUSTOM_MODEL_UNPRODUCTIVE_FAILURE_CODES.has(failureCode)) {
    tracking.customModelUnproductiveFailures = 0;
    return null;
  }
  tracking.customModelUnproductiveFailures += 1;
  if (tracking.customModelUnproductiveFailures < CUSTOM_MODEL_UNPRODUCTIVE_THRESHOLD) return null;
  return t('errors.custom_model_unproductive');
}

/** Host-terminal entry for outcomes decided outside the mapper (the client's
 * no-progress stop), sharing the same session-scoped streak. */
export function customModelUnproductiveNotice(
  scope: object | undefined,
  providerId: string | undefined,
  failureCode: string,
): string | null {
  if (!scope) return null;
  return customModelUnproductiveAdvice(modelFailureTrackingState(scope), providerId, failureCode);
}

function customEndpointDiagnostic(
  tracking: ModelFailureTrackingState,
  providerId: string | undefined,
  error: AgentErrorMeta,
  failureCode: string,
): string | null {
  if (providerId !== 'custom') return null;
  const status = endpointGoneStatus(error, failureCode);
  if (status === null) {
    tracking.customEndpointConsecutiveFailures = 0;
    return null;
  }
  tracking.customEndpointConsecutiveFailures += 1;
  if (tracking.customEndpointConsecutiveFailures < CUSTOM_ENDPOINT_FAILURE_THRESHOLD) return null;
  return t('errors.custom_endpoint_suspect', { status: String(status) });
}

function localizeKnownRunnerError(error: AgentErrorMeta, providerId?: string): string {
  const raw = error.message || 'unknown error';
  const known = localizeKnownRunnerText(raw, error.code);
  if (known !== raw) return known;
  // The endpoint refused the request as too large, and folding everything that
  // may be dropped did not make it fit, or nothing could be dropped (a window
  // smaller than the system prompt and tools). Requester-confirmed 2026-11-30.
  // Host admission keeps its own CONTEXT_CAPACITY_INSUFFICIENT copy.
  if (error.kind === 'context_overflow' && error.code !== 'CONTEXT_CAPACITY_INSUFFICIENT') {
    return t('errors.model_context_window_too_small');
  }
  return formatUserVisibleModelError(
    { message: raw, code: error.code, statusCode: error.statusCode },
    { ...(providerId ? { providerLabel: providerLabel(providerId) } : {}) },
  );
}

function toolInputPath(input: unknown): string {
  if (!input) return '';
  if (typeof input === 'string') return input;
  if (typeof input !== 'object') return '';
  const p = (input as Record<string, unknown>).path;
  if (typeof p === 'string') return p;
  const paths = (input as Record<string, unknown>).paths;
  if (!Array.isArray(paths) || paths.length !== 1) return '';
  const item = paths[0];
  if (!item || typeof item !== 'object' || Array.isArray(item)) return '';
  const nested = (item as Record<string, unknown>).path;
  return typeof nested === 'string' ? nested : '';
}

function toolResourceScopeForStart(
  toolName: string,
  input: unknown,
  workingDir: string | undefined,
): 'current_workspace' | null {
  if (toolName !== 'list_files' || !workingDir) return null;
  const requestedPath = toolInputPath(input);
  if (!requestedPath) return null;
  const root = path.resolve(workingDir);
  const target = path.resolve(root, requestedPath);
  const same = process.platform === 'win32'
    ? root.toLowerCase() === target.toLowerCase()
    : root === target;
  return same ? 'current_workspace' : null;
}

export function skillReadMetadataForToolStart(
  toolName: string,
  input: unknown,
  opts: Partial<MapCoreAgentEventsOptions> = {},
): SkillReadEventMetadata | null {
  if (toolName !== 'read_files' && toolName !== 'read_file') return null;
  const p = toolInputPath(input);
  if (!p) return null;

  const runtime = runtimeSkillReadMetadata(p, opts.skillMetadataByReadRef);
  if (runtime) return runtime;
  if (!opts.userId) return null;

  // Product-protocol and owner-private skills are intentionally absent from
  // the public skill registry, so parse their runtime roots before falling
  // back to the expert-signal parser. The metadata here is UI-only: carrying
  // it from tool_start to tool_end prevents the process pane from exposing a
  // full internal path or a persisted-output marker for these reads.
  const hidden = parseHiddenSkillReadPath(p, opts.userId);
  if (hidden) {
    return {
      skill_id: hidden.skill_id,
      skill_name: hidden.skill_id,
      skill_system: hidden.system,
      skill_file: 'SKILL.md',
    };
  }

  const parsed = parseSkillPath(p, opts.userId);
  if (!parsed) return null;
  const display = opts.skillDisplayNameById?.get(parsed.skill_id) || parsed.skill_id;
  return {
    skill_id: parsed.skill_id,
    skill_name: display,
    skill_system: parsed.system,
    skill_file: 'SKILL.md',
  };
}

function runtimeSkillReadMetadata(
  requestedPath: string,
  metadataByReadRef: MapCoreAgentEventsOptions['skillMetadataByReadRef'],
): SkillReadEventMetadata | null {
  if (!metadataByReadRef || !requestedPath.startsWith('@skill/')) return null;
  if (requestedPath.includes('\0') || requestedPath.includes('\\')) return null;
  const tail = requestedPath.slice('@skill/'.length);
  const slash = tail.indexOf('/');
  const ref = slash >= 0 ? tail.slice(0, slash) : tail;
  const relative = slash >= 0 ? tail.slice(slash + 1) : 'SKILL.md';
  if (!ref || !relative) return null;
  const segments = relative.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  const binding = metadataByReadRef.get(ref);
  if (!binding) return null;
  const source = String(binding.source || '');
  const skillSystem: SkillReadEventMetadata['skill_system'] = source === 'system'
    ? 'system'
    : source === 'custom'
      ? 'A.custom'
      : source === 'platform' || source === 'builtin'
        ? 'A.platform'
        : 'B';
  return {
    skill_id: binding.id,
    skill_name: binding.name || binding.id,
    skill_system: skillSystem,
    skill_file: relative,
  };
}

function parseHiddenSkillReadPath(
  absPath: string,
  uid: string,
): { system: 'system' | 'B'; skill_id: string } | null {
  const abs = path.resolve(absPath);
  if (path.basename(abs) !== 'SKILL.md') return null;

  const system = _skillSegmentsUnderRoot(abs, userSystemSkillsDir(uid), 1);
  if (system) return { system: 'system', skill_id: system[0] };

  // Platform/builtin agent-private skills:
  // <uid>/local/marketplace/agents/<aid>/skills/<sid>/SKILL.md
  const platformPrivate = _skillSegmentsUnderRoot(abs, userMarketplaceAgentsDir(uid), 3);
  if (platformPrivate?.[1] === 'skills') {
    return { system: 'B', skill_id: platformPrivate[2] };
  }

  // Custom owner-private skills use `private_skills`; self-evolved `skills`
  // under the same agent root are already handled by parseSkillPath().
  const customPrivate = _skillSegmentsUnderRoot(abs, userAgentsDir(uid), 3);
  if (customPrivate?.[1] === 'private_skills') {
    return { system: 'B', skill_id: customPrivate[2] };
  }

  return null;
}

function _skillSegmentsUnderRoot(abs: string, root: string, expectedDirSegments: number): string[] | null {
  const rel = path.relative(path.resolve(root), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segments = rel.split(path.sep);
  if (segments.length !== expectedDirSegments + 1 || segments[segments.length - 1] !== 'SKILL.md') {
    return null;
  }
  return segments.slice(0, expectedDirSegments);
}

export function agentReadMetadataForToolStart(
  toolName: string,
  input: unknown,
  opts: Partial<MapCoreAgentEventsOptions> = {},
): AgentReadEventMetadata | null {
  if ((toolName !== 'read_files' && toolName !== 'read_file') || !opts.userId) return null;
  const p = toolInputPath(input);
  if (!p) return null;
  const parsed = parseAgentJsonPath(p, opts.userId);
  if (!parsed) return null;
  const display = opts.agentDisplayNameById?.get(parsed.agent_id) || parsed.agent_id;
  return {
    agent_id: parsed.agent_id,
    agent_name: display,
    agent_system: parsed.system,
  };
}

function skillReadEventFields(meta: SkillReadEventMetadata | null): Record<string, unknown> {
  if (!meta) return {};
  return {
    skill_id: meta.skill_id,
    skill_name: meta.skill_name,
    skill_system: meta.skill_system,
    skill_file: meta.skill_file,
  };
}

function agentReadEventFields(meta: AgentReadEventMetadata | null): Record<string, unknown> {
  if (!meta) return {};
  return {
    agent_id: meta.agent_id,
    agent_name: meta.agent_name,
    agent_system: meta.agent_system,
    agent_file: 'agent.json',
  };
}

function connectorMetadataForToolStart(toolName: string, input: unknown): ConnectorEventMetadata | null {
  if (toolName !== 'list_connector_tools' && toolName !== 'call_connector_tool') return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const connectorId = String((input as { connector_id?: unknown }).connector_id || '').trim();
  return connectorId ? { connector_id: connectorId } : null;
}

function connectorEventFields(
  meta: ConnectorEventMetadata | null,
  displayNameById: ReadonlyMap<string, string> | undefined,
): Record<string, unknown> {
  if (!meta) return {};
  const displayName = String(displayNameById?.get(meta.connector_id) || '').trim();
  if (!displayName) return {};
  return {
    connector_id: meta.connector_id,
    connector_name: displayName,
  };
}

function parseAgentJsonPath(absPath: string, uid: string): { system: 'custom' | 'marketplace'; agent_id: string } | null {
  if (!absPath || !uid) return null;
  const abs = path.resolve(absPath);
  if (path.basename(abs) !== 'agent.json') return null;

  const custom = _tryAgentUnderRoot(abs, userAgentsDir(uid));
  if (custom) return { system: 'custom', agent_id: custom };

  const marketplace = _tryAgentUnderRoot(abs, userMarketplaceAgentsDir(uid));
  if (marketplace) return { system: 'marketplace', agent_id: marketplace };

  return null;
}

function _tryAgentUnderRoot(abs: string, root: string): string | null {
  const rel = path.relative(path.resolve(root), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segments = rel.split(path.sep);
  if (segments.length !== 2 || segments[1] !== 'agent.json') return null;
  return segments[0] || null;
}

/**
 * Consume a core-agent event stream and yield Orkas-shape events.
 * Does NOT yield the terminal `{type:'done'}` — the caller appends that
 * in its own `finally` (same pattern as the openclaw client).
 */
export async function* mapCoreAgentEvents(
  events: AsyncIterable<AgentRunEvent>,
  opts: MapCoreAgentEventsOptions,
): AsyncGenerator<StreamEvent, { finalText: string; error: string | null }, unknown> {
  let finalText = '';
  let error: string | null = null;
  let failureDetails: ReturnType<typeof modelFailureDetails> | null = null;
  let errorDetail: string | undefined;
  let providerResponse = false;
  const previousProviderFailures: string[] = [];
  const skillReadByToolId = new Map<string, SkillReadEventMetadata>();
  const agentReadByToolId = new Map<string, AgentReadEventMetadata>();
  const delegationByToolId = new Map<string, { agent_id: string; agent_name: string }>();
  const connectorByToolId = new Map<string, ConnectorEventMetadata>();
  const earlyToolStarts = new Set<string>();
  const toolDeltaNames = new Map<string, string>();
  const toolLifecycleStartedAt = new Map<string, number>();
  // Starting execution removes its proposal. A missing result for a running
  // tool must remain uncertain on retry.
  function* closeUnstartedTools(): Generator<StreamEvent> {
    for (const [id, name] of toolDeltaNames) {
      if (earlyToolStarts.has(id)) yield { type: 'event', event: {
        stream: 'tool', data: { phase: 'end', execution_state: 'skipped', id, name },
      } };
      earlyToolStarts.delete(id);
      toolLifecycleStartedAt.delete(id);
    }
    toolDeltaNames.clear();
  }
  const approvalTimings = new ToolApprovalTimings();
  const nowMs = opts.nowMs ?? (() => performance.now());
  const failureTracking = modelFailureTrackingState(opts.failureTrackingScope);
  let thinkingSequence = 0;
  let activeThinkingId = '';
  let activeThinkingChars = 0;
  let activeThinkingText = '';
  let pendingThinkingParts: string[] = [];
  let activeThinkingSummary = '';
  let activeThinkingDirty = false;
  let thinkingProgressEmitted = false;
  let lastThinkingProgressMs = 0;
  let pendingUnphasedText: string[] = [];
  let callDraft = '';
  let completedFinalText = '';
  let callHasCommentary = false;
  let allowsEmptyFinal = false;
  // Provider that served the terminal result, for the textless-answer advice.
  let doneProviderId: string | undefined;
  let hasAssistantText = finalText.length > 0;

  type AssistantTextPhase = 'commentary' | 'final_answer';
  const phasedTextEvents = (
    pieces: readonly string[],
    phase: AssistantTextPhase,
  ): StreamEvent[] => {
    const output: StreamEvent[] = [];
    for (const piece of pieces) {
      if (!piece) continue;
      hasAssistantText = true;
      if (phase === 'final_answer') {
        finalText += piece;
        callDraft += piece;
      } else {
        callHasCommentary = true;
      }
      output.push({ type: 'delta', text: piece, phase });
    }
    return output;
  };

  const flushPendingText = (phase: AssistantTextPhase): StreamEvent[] => {
    if (!pendingUnphasedText.length) return [];
    const pieces = pendingUnphasedText;
    pendingUnphasedText = [];
    if (opts.streamUnphasedText) {
      const text = pieces.join('');
      if (phase === 'final_answer') {
        finalText += text;
        return [];
      }
      // Classified commentary no longer belongs to the replaceable body.
      if (callDraft.endsWith(text)) callDraft = callDraft.slice(0, -text.length);
      callHasCommentary = true;
      return [{ type: 'commentary-finalized', text }];
    }
    return phasedTextEvents(pieces, phase);
  };

  const appendThinkingText = (value: string) => {
    if (value) pendingThinkingParts.push(value);
    activeThinkingDirty = true;
  };

  const flushPendingThinkingText = () => {
    if (!pendingThinkingParts.length) return;
    activeThinkingText += pendingThinkingParts.join('');
    pendingThinkingParts = [];
  };

  const startThinking = () => {
    thinkingSequence += 1;
    activeThinkingId = `reasoning-${thinkingSequence}`;
    activeThinkingChars = 0;
    activeThinkingText = '';
    pendingThinkingParts = [];
    activeThinkingSummary = '';
    activeThinkingDirty = false;
    thinkingProgressEmitted = false;
    lastThinkingProgressMs = 0;
    return {
      type: 'event' as const,
      event: {
        stream: 'reasoning',
        data: { phase: 'start', id: activeThinkingId, chars: 0 },
      },
    };
  };

  const flushThinkingProgress = (): StreamEvent | null => {
    if (!activeThinkingId || !activeThinkingDirty) return null;
    flushPendingThinkingText();
    const summary = boundedLiveReasoningSummary(activeThinkingText);
    const summaryFrom = commonPrefixLength(activeThinkingSummary, summary);
    const summaryDelta = summary.slice(summaryFrom);
    activeThinkingSummary = summary;
    activeThinkingDirty = false;
    thinkingProgressEmitted = true;
    lastThinkingProgressMs = nowMs();
    return {
      type: 'event',
      event: {
        stream: 'reasoning',
        data: {
          phase: 'progress',
          id: activeThinkingId,
          chars: activeThinkingChars,
          heartbeat: true,
          ...(summary || summaryFrom > 0
            ? { summary_from: summaryFrom, summary_delta: summaryDelta }
            : {}),
        },
      },
    };
  };

  const endThinking = (reportedChars = 0): StreamEvent | null => {
    if (!activeThinkingId) return null;
    activeThinkingChars = Math.max(
      activeThinkingChars,
      Math.max(0, Math.round(Number(reportedChars) || 0)),
    );
    flushPendingThinkingText();
    const summary = sanitizePublicReasoningSummary(activeThinkingText);
    const event: StreamEvent = {
      type: 'event',
      event: {
        stream: 'reasoning',
        data: {
          phase: 'end',
          id: activeThinkingId,
          chars: activeThinkingChars,
          ...(summary ? { summary } : {}),
        },
      },
    };
    activeThinkingId = '';
    activeThinkingChars = 0;
    activeThinkingText = '';
    pendingThinkingParts = [];
    activeThinkingSummary = '';
    activeThinkingDirty = false;
    thinkingProgressEmitted = false;
    lastThinkingProgressMs = 0;
    return event;
  };

  opts.registerReasoningAbortFlush?.(() => endThinking());
  opts.registerTextAbortFlush?.(() => opts.streamUnphasedText
    ? flushPendingText('commentary')[0] ?? null
    : null);

  const eventIterator = events[Symbol.asyncIterator]();
  let nextEvent: Promise<IteratorResult<AgentRunEvent>> | null = null;
  const progressDue = Symbol('reasoning-progress-due');

  try {
    while (true) {
      if (!nextEvent) nextEvent = Promise.resolve(eventIterator.next());
      let next: IteratorResult<AgentRunEvent> | typeof progressDue;
      try {
        if (activeThinkingDirty && thinkingProgressEmitted) {
          const remainingMs = Math.max(
            0,
            REASONING_PROGRESS_INTERVAL_MS - (nowMs() - lastThinkingProgressMs),
          );
          if (remainingMs === 0) {
            next = progressDue;
          } else {
            let timer: ReturnType<typeof setTimeout> | null = null;
            try {
              next = await Promise.race([
                nextEvent,
                new Promise<typeof progressDue>((resolve) => {
                  timer = setTimeout(() => resolve(progressDue), remainingMs);
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
        } else {
          next = await nextEvent;
        }
      } catch (err) {
        const terminalReasoning = endThinking();
        if (terminalReasoning) yield terminalReasoning;
        throw err;
      }

      if (next === progressDue) {
        const progress = flushThinkingProgress();
        if (progress) yield progress;
        continue;
      }
      nextEvent = null;
      if (next.done) break;
      const ev = next.value;

      if (ev.type !== 'thinking') {
        const terminalReasoning = endThinking();
        if (terminalReasoning) yield terminalReasoning;
      }
      switch (ev.type) {
      case 'text_delta': {
        const piece = ev.text || '';
        if (!piece) break;
        if (ev.phase === 'commentary' || ev.phase === 'final_answer') {
          for (const event of phasedTextEvents([piece], ev.phase)) yield event;
        } else {
          // Chat Completions, Anthropic Messages, Gemini GenerateContent and
          // other phase-less protocols all expose structured tool boundaries.
          // Retain this round for classification. Task consumers can display
          // the draft immediately, before a boundary establishes its phase.
          pendingUnphasedText.push(piece);
          if (opts.streamUnphasedText) {
            hasAssistantText = true;
            callDraft += piece;
            yield { type: 'delta', text: piece, phase: 'pending' };
          }
        }
        break;
      }

      case 'text_phase':
        // Responses exposes the item phase as protocol metadata at text_end.
        // It authoritatively classifies the buffered block without delaying
        // until the whole provider request finishes.
        for (const event of flushPendingText(ev.phase)) yield event;
        break;

      case 'thinking': {
        if (ev.phase === 'start') {
          const previousThinking = endThinking();
          if (previousThinking) yield previousThinking;
          yield startThinking();
          break;
        }

        if (!activeThinkingId) yield startThinking();
        if (ev.phase === 'progress') {
          activeThinkingChars += Math.max(0, Math.round(Number(ev.chars) || 0));
          appendThinkingText(ev.text || '');
          if (!thinkingProgressEmitted
              || nowMs() - lastThinkingProgressMs >= REASONING_PROGRESS_INTERVAL_MS) {
            const progress = flushThinkingProgress();
            if (progress) yield progress;
          }
          break;
        }

        const terminalReasoning = endThinking(ev.chars);
        if (terminalReasoning) yield terminalReasoning;
        break;
      }

      case 'tool_delta': {
        // A structured tool-call delta proves that preceding unphased text in
        // this provider round was a user-visible preamble/commentary. This is
        // protocol inference only; no text content is inspected.
        for (const event of flushPendingText('commentary')) yield event;
        const id = String(ev.id || '').trim();
        // An early row is useful only when every later event can address that
        // exact call. Never fall back to a shared or positional identity: two
        // parallel calls with the same name must remain impossible to cross.
        if (!id) break;
        // The first provider event for a tool call is the only accurate
        // end-to-end start boundary. It precedes argument assembly and, for
        // large write/edit calls, can be much earlier than tool execution.
        if (!toolLifecycleStartedAt.has(id)) toolLifecycleStartedAt.set(id, nowMs());
        const name = String(ev.name || toolDeltaNames.get(id) || '');
        if (name) toolDeltaNames.set(id, name);
        if (!name || earlyToolStarts.has(id)) break;
        earlyToolStarts.add(id);
        yield {
          type: 'event',
          event: {
            stream: 'tool',
            data: {
              phase: 'start',
              execution_state: 'proposed',
              id,
              name,
            },
          },
        };
        break;
      }

      case 'tool_start': {
        // Non-streaming providers may expose the tool boundary only when
        // execution begins. It is still authoritative structured evidence.
        for (const event of flushPendingText('commentary')) yield event;
        // Providers that do not stream tool-call deltas fall back to the
        // execution boundary. This remains exact for the lifecycle evidence
        // actually available rather than manufacturing model-wait time.
        if (!toolLifecycleStartedAt.has(ev.id)) toolLifecycleStartedAt.set(ev.id, nowMs());
        toolDeltaNames.delete(ev.id);
        const skillMeta = skillReadMetadataForToolStart(ev.name, ev.input, opts);
        if (skillMeta) skillReadByToolId.set(ev.id, skillMeta);
        // Persist UI identity separately from agent.json read metadata so
        // replay does not depend on the currently selected conversation.
        if ((ev.name === 'dispatch_to' || ev.name === 'hand_off_to') && ev.input && typeof ev.input === 'object') {
          const id = String((ev.input as { to?: unknown }).to || '').trim();
          const name = opts.agentDisplayNameById?.get(id);
          if (id && name) delegationByToolId.set(ev.id, { agent_id: id, agent_name: name });
        }
        const agentMeta = agentReadMetadataForToolStart(ev.name, ev.input, opts);
        if (agentMeta) agentReadByToolId.set(ev.id, agentMeta);
        const connectorMeta = connectorMetadataForToolStart(ev.name, ev.input);
        if (connectorMeta) connectorByToolId.set(ev.id, connectorMeta);
        const resourceScope = toolResourceScopeForStart(ev.name, ev.input, opts.workingDir);
        const wasAnnounced = earlyToolStarts.has(ev.id);
        yield {
          type: 'event',
          event: {
            stream: 'tool',
            data: {
              // A streamed call already produced the one countable start
              // milestone. The execution boundary only enriches that same
              // lifecycle row with complete, validated input.
              phase: wasAnnounced ? 'progress' : 'start',
              execution_state: ev.skipped ? 'skipped' : 'running',
              id: ev.id,
              name: ev.name,
              arguments: ev.input,
              ...(resourceScope ? { resource_scope: resourceScope } : {}),
              ...skillReadEventFields(skillMeta),
              ...agentReadEventFields(agentMeta),
              ...delegationByToolId.get(ev.id),
              ...connectorEventFields(connectorMeta, opts.connectorDisplayNameById),
            },
          },
        };
        // The renderer formats the `tool` stream event into a single
        // `■ ${name} · ${phase} · ${detail}` line via `_formatEventLine`.
        // We used to also yield a parallel `progress: ▶ ${name} · ${arg}`
        // line that carried the same info — that produced duplicate rows
        // (one ■ and one ▶) for every tool call. Trust the event-stream
        // rendering as the single source of truth.
        break;
      }

      case 'tool_progress': {
        if (ev.phase === 'permission') approvalTimings.observe(ev.id, ev.data);
        yield {
          type: 'event',
          event: {
            stream: 'tool',
            data: {
              phase: 'progress',
              id: ev.id,
              name: ev.name,
              message: ev.message,
              ...(ev.phase ? { progress_phase: ev.phase } : {}),
              ...(ev.data ? { progress_data: ev.data } : {}),
              ...delegationByToolId.get(ev.id),
            },
          },
        };
        break;
      }

      case 'tool_end': {
        const rawResult = ev.result || '';
        const preview = resultPreview(rawResult);
        const lifecycleStartedAt = toolLifecycleStartedAt.get(ev.id);
        toolLifecycleStartedAt.delete(ev.id);
        const executionDurationMs = Number.isFinite(ev.durationMs)
          ? Math.max(0, Math.round(ev.durationMs!))
          : null;
        const observedEndToEndMs = lifecycleStartedAt === undefined
          ? null
          : Math.max(0, Math.round(nowMs() - lifecycleStartedAt));
        // The execution duration is a lower bound for end-to-end time. Taking
        // the maximum protects the persisted UI value from coarse/fake clocks
        // and from an end event delivered in the same clock tick as start.
        const endToEndDurationMs = observedEndToEndMs === null
          ? executionDurationMs
          : Math.max(observedEndToEndMs, executionDurationMs ?? 0);
        // The runner's duration includes approval. Only the command's own
        // receipt measures process time. A later session poll can carry the
        // previous command's receipt, which does not belong to that poll.
        const wait = approvalTimings.finish(ev.id);
        const command = ev.name === 'bash' && ev.execution?.status !== 'start_failed'
          ? ev.execution?.durationMs : undefined;
        const timing = !ev.skipped && endToEndDurationMs !== null
          && (wait !== undefined || command !== undefined)
          && (command === undefined || (Number.isSafeInteger(command) && command >= 0))
          && (wait ?? 0) + (command ?? 0) <= endToEndDurationMs
          ? {
              total_ms: endToEndDurationMs,
              ...(wait !== undefined ? { approval_ms: wait } : {}),
              ...(command !== undefined ? { command_execution_ms: command } : {}),
            } : undefined;
        earlyToolStarts.delete(ev.id);
        toolDeltaNames.delete(ev.id);
        const skillMeta = skillReadByToolId.get(ev.id) || null;
        skillReadByToolId.delete(ev.id);
        const agentMeta = agentReadByToolId.get(ev.id) || null;
        agentReadByToolId.delete(ev.id);
        const delegationMeta = delegationByToolId.get(ev.id);
        delegationByToolId.delete(ev.id);
        const connectorMeta = connectorByToolId.get(ev.id) || null;
        connectorByToolId.delete(ev.id);
        // Two click-to-expand storage paths, decided here:
        //   - oversized → util/tool-result-cap.ts already spilled to disk and
        //     tool_end carries model-hidden persistedOutput metadata. Pass its
        //     absolute path so the renderer reads back via
        //     localAgents.readToolResult IPC.
        //   - normal    → rawResult IS the full body (within its token budget).
        //     Pass it inline so the renderer stashes on the row and
        //     renders directly without IO. The model already saw this
        //     same body — sending it twice (event + persistent session) stays
        //     within the configured inline budget.
        const spill = ev.persistedOutput
          ? { path: ev.persistedOutput.path, size: ev.persistedOutput.size }
          : extractPersistedOutputPath(rawResult);
        const data: Record<string, unknown> = {
          phase: 'end',
          execution_state: ev.skipped ? 'skipped' : 'completed',
          id: ev.id,
          name: ev.name,
          isError: !!ev.isError,
          result_preview: preview,
          ...(ev.displayName ? { display_name: ev.displayName } : {}),
          ...(executionDurationMs !== null ? { duration_ms: executionDurationMs } : {}),
          ...(endToEndDurationMs !== null ? { end_to_end_duration_ms: endToEndDurationMs } : {}),
          ...(timing ? { tool_timing: timing } : {}),
          ...(ev.errorCode ? { errorCode: ev.errorCode } : {}),
          ...(ev.errorSeverity ? { errorSeverity: ev.errorSeverity } : {}),
          ...(ev.fileReadBatch ? { fileReadBatch: ev.fileReadBatch } : {}),
          ...(ev.programExecution ? {
            programSourceKind: ev.programExecution.sourceKind,
            programSourceSha256: ev.programExecution.sourceSha256,
            programChildCalls: ev.programExecution.childCalls,
          } : {}),
          ...skillReadEventFields(skillMeta),
          ...agentReadEventFields(agentMeta),
          ...delegationMeta,
          ...connectorEventFields(connectorMeta, opts.connectorDisplayNameById),
        };
        if (spill) {
          data.result_path = spill.path;
          data.result_size = spill.size;
        } else if (rawResult) {
          data.output = rawResult;
        }
        yield {
          type: 'event',
          event: {
            stream: 'tool',
            data,
          },
        };
        // Same dedupe rationale as `tool_start`: the renderer renders the
        // `tool` end event as `■ name · <phase_end> · preview` (or
        // `✗ ...` on isError), where <phase_end> is i18n-resolved by
        // `_formatEventLine::phaseCn`, so the parallel
        // `✓ ${name} · ${preview}` progress yield was a duplicate. Removed.
        break;
      }

      case 'retry': {
        if (ev.resetDraft) {
          // The failed call has not entered Session. Remove only its visible
          // draft; completed rounds and process/tool history remain intact.
          if (callDraft) yield { type: 'draft-discard', text: callDraft, keepChars: completedFinalText.length };
          pendingUnphasedText = [];
          callDraft = '';
          finalText = completedFinalText;
          yield* closeUnstartedTools();
          if (callHasCommentary) yield { type: 'delta', text: '\n', phase: 'commentary' };
          callHasCommentary = false;
          break;
        }
        if (ev.silent) break;
        const statusLabel = providerHttpErrorLabel(ev.model || '', ev.httpStatus);
        const friendly = statusLabel || friendlyRetryReason(ev.reason);
        const prefix = ev.attempt <= 1 ? t('model.retrying') : t('model.retrying_n', { attempt: ev.attempt });
        yield {
          type: 'progress',
          text: friendly ? `${prefix}·${friendly}` : prefix,
          event: {
            stream: 'runtime',
            data: {
              phase: 'retrying',
              attempt: Math.max(1, Math.round(Number(ev.attempt) || 1)),
              ...(Number.isFinite(Number(ev.waitMs)) ? { wait_ms: Math.max(0, Math.round(Number(ev.waitMs))) } : {}),
            },
          },
        };
        break;
      }

      case 'images_omitted': {
        // W4-2: without this row the only symptom of a text-only model is
        // the model itself claiming it cannot see the attachment.
        yield {
          type: 'progress',
          text: t('model.images_omitted', { count: ev.count }),
          event: {
            stream: 'provider',
            data: { phase: 'images_omitted', count: ev.count, provider_id: ev.providerId },
          },
        };
        break;
      }

      case 'provider_fallback': {
        const upstreamStatus = providerHttpErrorLabel(ev.fromModel || providerLabel(ev.providerId), ev.httpStatus);
        if (upstreamStatus && previousProviderFailures.length < 8 && !previousProviderFailures.includes(upstreamStatus)) {
          previousProviderFailures.push(upstreamStatus);
        }
        yield {
          type: 'progress',
          text: upstreamStatus || t(
            ev.reason === 'no_first_event_timeout' ? 'model.timeout_fallback'
              : ev.reason === 'balance' ? 'model.balance_fallback'
                : ev.reason === 'auth' ? 'model.credential_fallback' : 'model.provider_unavailable_fallback',
            { provider: providerLabel(ev.providerId) },
          ),
          event: {
            stream: 'provider',
            data: {
              phase: 'fallback',
              reason: ev.reason,
              provider_id: ev.providerId,
              ...(ev.toProviderId ? { to_provider_id: ev.toProviderId } : {}),
              ...(ev.skipped ? { skipped: true } : {}),
              ...(ev.fromModel ? { from_model: ev.fromModel } : {}),
              ...(ev.toModel ? { to_model: ev.toModel } : {}),
              ...(ev.candidateIndex !== undefined
                ? { candidate_index: Math.max(1, Math.round(ev.candidateIndex)) }
                : {}),
              ...(ev.candidateCount !== undefined
                ? { candidate_count: Math.max(1, Math.round(ev.candidateCount)) }
                : {}),
            },
          },
        };
        break;
      }

      case 'provider_call':
        // A failure is not a text phase. Keep its pending draft until Runner
        // either retries (discard) or terminates (the existing failure flush).
        if (ev.outcome === 'completed') {
          for (const event of flushPendingText(
            ev.stopReason !== 'tool_use' ? 'final_answer' : 'commentary',
          )) yield event;
          completedFinalText = finalText;
          callDraft = '';
          callHasCommentary = false;
        }
        break;

      case 'context_status': {
        if (ev.phase === 'candidate_summary_done') break;
        yield {
          type: 'event',
          event: { stream: 'context', data: { phase: ev.phase, ...(ev.data || {}) } },
        };
        break;
      }

      case 'compaction':
        yield {
          type: 'progress',
          text: `compacted ${ev.tokensBefore}→${ev.tokensAfter} tokens`,
          event: {
            stream: 'compaction',
            data: {
              tokensBefore: ev.tokensBefore,
              tokensAfter: ev.tokensAfter,
              ...(ev.summary ? { summary: ev.summary } : {}),
              ...(ev.usage ? { usage: ev.usage as unknown as Record<string, unknown> } : {}),
              ...(Number.isFinite(ev.durationMs) ? { duration_ms: Math.max(0, Math.round(ev.durationMs!)) } : {}),
            },
          },
        };
        break;

      case 'done': {
        yield* closeUnstartedTools();
        const result = ev.result;
        // Only a successful host boundary permits a textless result. A tool
        // call or provider tool_use stop alone does not establish a handoff.
        allowsEmptyFinal = !result.meta.error && (
          result.meta.termination?.status === 'waiting_input'
          || result.meta.termination?.status === 'handed_off'
        );
        doneProviderId = opts.outcomeProviderId?.() || result.meta.provider;
        // Some custom/test providers omit provider_call. The run result is the
        // final structured fallback: failures cannot promote partial prose to
        // a final answer; successful no-tool completion can.
        for (const event of flushPendingText(
          result.meta.error ? 'commentary' : 'final_answer',
        )) yield event;
        // Forward the accumulated token usage (input / output / cache read /
        // cache write) so downstream consumers — today just the dev archiver,
        // tomorrow a cost meter — can observe per-call spend. The devtools
        // panel displays cacheRead/inputTokens ratio as cache hit rate. For
        // providers whose pi-ai adapter hard-codes cache fields to 0 (Mistral,
        // openai-responses write side) the value will be 0 — documented
        // behavior, not a bug on our side.
        if (result.meta.usage) {
          yield {
            type: 'event',
            event: { stream: 'usage', data: result.meta.usage as unknown as Record<string, unknown> },
          };
        }
        if (result.meta.error) {
          const errorProviderId = opts.outcomeProviderId?.() || result.meta.provider;
          // A structured context rejection has actionable local guidance.
          // Its response body can include provider diagnostics and user input.
          const contextOverflow = result.meta.error.kind === 'context_overflow';
          const accessFailure = explicitProviderAccessFailure(result.meta.error);
          const upstreamStatus = errorProviderId && !contextOverflow && !accessFailure
            ? providerHttpErrorLabel(opts.outcomeModelLabel?.() || providerLabel(errorProviderId),
              result.meta.error.statusCode)
            : undefined;
          providerResponse = !!upstreamStatus;
          error = accessFailure
            ? t(accessFailure === 'auth' ? 'errors.model_auth_unavailable' : 'errors.model_permission_unavailable')
            : upstreamStatus || localizeKnownRunnerError(result.meta.error, errorProviderId);
          failureDetails = modelFailureDetails(
            result.meta.error,
            hasAssistantText,
            errorProviderId,
          );
          const serviceFailure = failureDetails.failureCode?.startsWith('provider_http_5');
          const networkWrapper = result.meta.error.code === 'PROVIDER_NETWORK_EXHAUSTED';
          if (serviceFailure) {
            error = [upstreamStatus, t('errors.model_service_unavailable')].filter(Boolean).join(' ');
          } else if (networkWrapper && failureDetails.failureCode === 'provider_network' && !result.meta.error.statusCode) {
            error = t('errors.model_network_unavailable');
          }
          const endpointDiagnostic = customEndpointDiagnostic(
            failureTracking,
            result.meta.provider,
            result.meta.error,
            failureDetails.failureCode || '',
          );
          if (endpointDiagnostic) error = providerResponse ? `${error} ${endpointDiagnostic}` : endpointDiagnostic;
          const capAdvice = maxTokensAdvice(failureTracking, failureDetails.failureCode || '');
          if (capAdvice) error = `${error} ${capAdvice}`;
          // In-band rejections retain their original provider text and do not
          // start a new repeated-request advice streak.
          const adviceCode = result.meta.error.requestRejected ? '' : failureDetails.failureCode || '';
          const rejectionAdvice = requestRejectionAdvice(failureTracking, adviceCode);

          if (rejectionAdvice) error = `${error} ${rejectionAdvice}`;
          const unproductiveAdvice = customModelUnproductiveAdvice(
            failureTracking,
            errorProviderId,
            failureDetails.failureCode || '',
          );
          if (unproductiveAdvice) error = `${error} ${unproductiveAdvice}`;
          if (
            errorProviderId && !contextOverflow && !accessFailure
            && (providerResponse || REQUEST_REJECTION_FAILURE_CODES.has(adviceCode))
          ) {
            const providerDetail = sanitizePublicReasoningSummary(
              [result.meta.error.providerCode, serviceFailure && networkWrapper ? undefined : providerRejectionDetail(result.meta.error)].filter(Boolean).join(' · ')).slice(0, 240);
            // An unmapped status already shows the provider's text verbatim.
            if (providerDetail && !error.includes(providerDetail)) {
              errorDetail = t('errors.provider_reply_detail', { detail: providerDetail });
            }
          }
          if (providerResponse && previousProviderFailures.length) {
            error = [...previousProviderFailures, error].join(' / ');
          }
          // meta.error is `{kind, message}` — cause/stack live on the
          // ProviderError that runner.ts already logged via `log.warn(...)`
          // on the retry path. Keep this line focused on what survives.
          log.warn('core-agent done with error', {
            error_chars: error.length,
            kind: result.meta.error.kind,
            error_code: result.meta.error.code,
            failure_code: failureDetails.failureCode,
            model: result.meta.model,
            provider: result.meta.provider,
            durationMs: result.meta.durationMs,
          });
        } else {
          // A successful custom-provider run clears the endpoint suspicion.
          if (result.meta.provider === 'custom') {
            failureTracking.customEndpointConsecutiveFailures = 0;
          }
          failureTracking.consecutiveMaxTokensFailures = 0;
          failureTracking.consecutiveRequestRejections = 0;
          // Use the terminal round only. Responses can concatenate commentary
          // and final text in result.text even after exposing their phases on
          // the stream. The signed text blocks retain that distinction.
          const rawText = result.text || '';
          const hasTextSignatures = result.content?.some((block) =>
            block.type === 'text' && !!block.textSignature);
          const terminalText = localizeKnownRunnerText(rawText && hasTextSignatures
            ? (await import('#core-agent')).selectAssistantDisplayText(result.content, rawText)
            : rawText);
          finalText = terminalText.trim() ? terminalText : '';
          const termination = result.meta.termination;
          if (termination?.status === 'stopped' && termination.summaryIncomplete) {
            // A structured host stop is not an empty provider response. Keep
            // model-authored text and render only factual, localized status.
            const limit = termination.toolRoundLimit;
            const notice = termination.reason === 'tool_loop_limit' && Number.isInteger(limit) && Number(limit) > 0
              ? t('model.stopped_tool_limit_summary_incomplete', { limit: Number(limit) })
              : termination.reason === 'repetitive_tool_calls'
                ? t('model.stopped_repeat_summary_incomplete')
                : t('model.stopped_summary_incomplete');
            finalText = [finalText, notice].filter(Boolean).join('\n\n');
          }
          // An answer breaks the unproductive streak; a textless result is
          // judged below, where it becomes an empty-response failure or an
          // accepted host boundary.
          if (finalText) failureTracking.customModelUnproductiveFailures = 0;
          if (
            finalText
            && result.meta.convergenceSignals?.includes('output_limit_unrecovered')
          ) {
            finalText = `${finalText}\n\n${t('model.output_incomplete')}`;
          }
        }
        break;
      }

      default:
        // Unknown event type — ignore rather than throw so a future
        // core-agent release can add events without breaking this client.
        break;
      }
    }
  } finally {
    opts.registerReasoningAbortFlush?.(null);
    opts.registerTextAbortFlush?.(null);
  }

  // A stream that ended without a provider/done boundary did not establish a
  // final answer. Preserve any partial prose as process commentary instead of
  // guessing from its wording or promoting it to a successful answer.
  for (const event of flushPendingText('commentary')) yield event;

  if (error) {
    yield { type: 'error', text: error, ...(providerResponse ? { providerResponse: true } : {}),
      ...(errorDetail ? { detail: errorDetail } : {}), ...failureDetails };
  } else if (finalText) {
    yield { type: 'final', text: finalText };
  } else if (!allowsEmptyFinal) {
    const emptyText = localizeKnownRunnerText('empty response');
    const unproductiveAdvice = customModelUnproductiveAdvice(failureTracking, doneProviderId, 'empty_response');
    yield {
      type: 'error',
      text: unproductiveAdvice ? `${emptyText} ${unproductiveAdvice}` : emptyText,
      failureKind: 'model',
      failureCode: 'empty_response',
      failurePhase: 'provider_wait',
    };
  } else {
    // An accepted host boundary (handoff, wait for input) is not a failure.
    failureTracking.customModelUnproductiveFailures = 0;
  }

  return { finalText, error };
}
