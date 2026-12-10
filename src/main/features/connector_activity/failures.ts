import { ACTIVITY_FAILURE_REASONS, type ActivityFailureReason } from './state';

const reasons = new Map<string, ActivityFailureReason>([
  ['connector_reconnect_required', 'reconnect'],
  ['missing_required_scopes', 'reconnect'],
  ['orkas_api_key_required', 'auth'],
  ['E_TOOL_CALL_AUTH', 'auth'],
  ['E_TOOL_CALL_PERMISSION_DENIED', 'auth'],
  ['connector_permission_denied', 'auth'],
  ['storefront_permission_denied', 'auth'],
  ['E_TOOL_CALL_TIMEOUT', 'timeout'],
  ['storefront_timeout', 'timeout'],
  ['E_TOOL_CALL_RATE_LIMIT', 'rate_limit'],
  ['storefront_rate_limit', 'rate_limit'],
]);

type ToolFailure = {
  code?: unknown;
  error_code?: unknown;
  orkasErrorCode?: unknown;
  retryable?: unknown;
  data?: { orkas?: { errorCode?: unknown } };
  _meta?: { orkas?: { errorCode?: unknown; httpStatus?: unknown; retryAfterMs?: unknown } };
};

export function activityFailureReason(error: unknown): ActivityFailureReason {
  const failure = error as ToolFailure | null;
  if (isActivityReadFailure(error)) {
    return ACTIVITY_FAILURE_REASONS.find(reason => reason === error.reason) ?? 'unknown';
  }
  for (const code of [failure?.orkasErrorCode, failure?.code, failure?.data?.orkas?.errorCode,
    failure?._meta?.orkas?.errorCode, failure?.error_code]) {
    const reason = typeof code === 'string' ? reasons.get(code) : undefined;
    if (reason) return reason;
  }
  return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unknown';
}

interface ActivityReadAdvice {
  providerCode?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  rejectedLarkSearchCursor?: boolean;
}

export class ActivityReadFailure extends Error {
  readonly code = 'E_ACTIVITY_READ_FAILURE';
  constructor(message: string, readonly reason: ActivityFailureReason, readonly advice?: ActivityReadAdvice) { super(message); }
}

export function isActivityReadFailure(error: unknown): error is ActivityReadFailure {
  return error instanceof Error && 'code' in error && error.code === 'E_ACTIVITY_READ_FAILURE';
}

export function activityToolReadFailure(error: unknown): ActivityReadFailure | undefined {
  if (isActivityReadFailure(error)) return error;
  const failure = error as ToolFailure | null;
  const meta = failure?._meta?.orkas;
  const code = meta?.errorCode ?? failure?.orkasErrorCode ?? failure?.data?.orkas?.errorCode ?? failure?.code;
  // A bare upstream code also covers malformed payloads and business rejections.
  const status = meta?.httpStatus ?? (failure?.orkasErrorCode !== undefined ? failure.code : undefined);
  const transient = failure?.retryable !== false && (code === 'E_TOOL_CALL_NETWORK' || code === 'storefront_network_failed'
    || code === 'E_TOOL_CALL_TIMEOUT' || code === 'storefront_timeout'
    || (code === 'E_TOOL_CALL_UPSTREAM' && [500, 502, 503, 504].some(value => value === status)));
  const reason = activityFailureReason(error);
  if (!transient && reason === 'unknown' && code !== 'E_TOOL_CALL_UPSTREAM' && code !== 'storefront_upstream_error') return;
  return new ActivityReadFailure('activity_read_failed', reason, {
    providerCode: typeof status === 'number' && Number.isSafeInteger(status) ? status : undefined,
    retryable: transient && reason !== 'auth' && reason !== 'reconnect' && reason !== 'rate_limit',
    retryAfterMs: boundedRetryAfter(meta?.retryAfterMs),
  });
}

function boundedRetryAfter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Read the local Lark adapter's structured error, never its diagnostic prose. */
export function larkReadFailure(result: Record<string, unknown>, hasSearchCursor: boolean): ActivityReadFailure {
  const content = Array.isArray(result.content) && result.content.length === 1 ? result.content[0] : null;
  let envelope: { error_code?: unknown; provider_error?: {
    type?: string; subtype?: string; code?: number; retryable?: boolean; retry_after_seconds?: number;
  } } | undefined;
  if (content?.type === 'text' && typeof content.text === 'string' && content.text.length <= 8192) {
    try { envelope = JSON.parse(content.text) ?? undefined; } catch { /* An unstructured failure has no retry advice. */ }
  }
  const provider = envelope?.provider_error;
  const subtype = provider?.subtype;
  let reason = activityFailureReason(envelope);
  if (subtype === 'rate_limit') reason = 'rate_limit';
  else if (subtype === 'timeout' && provider?.type === 'network') reason = 'timeout';
  const transient = provider?.retryable === true && reason !== 'auth' && reason !== 'reconnect' && (
    (provider.type === 'network' && ['timeout', 'server_error', 'transport', 'dns'].includes(subtype ?? ''))
    || (provider.type === 'api' && subtype === 'server_error'));
  const seconds = provider?.retry_after_seconds;
  const retryAfterMs = typeof seconds === 'number' ? boundedRetryAfter(Math.ceil(seconds * 1000)) : undefined;
  const rejectedLarkSearchCursor = hasSearchCursor && reason === 'unknown' && !transient && retryAfterMs === undefined
    && envelope?.error_code === 'local_cli_api_failed' && provider?.type === 'api' && provider.code === 1020;
  return new ActivityReadFailure('activity_read_failed', reason, transient || reason !== 'unknown' || retryAfterMs !== undefined || rejectedLarkSearchCursor ? {
    providerCode: Number.isSafeInteger(provider?.code) ? provider?.code : undefined,
    retryable: transient, retryAfterMs,
    rejectedLarkSearchCursor,
  } : undefined);
}
