/** Who turned the CLI's model request away. Closed set; a failure that does
 * not match one of these stays unclassified rather than guessed. */
export type CliUpstreamError =
  /** The model provider's safety classifier declined the conversation. */
  | 'content_refused'
  /** A spend cap, credit balance, plan limit or gateway quota ran out. */
  | 'quota_exhausted'
  /** Short-term throttling (429). */
  | 'rate_limited'
  /** The key or login was rejected (401/403). */
  | 'auth_failed'
  /** The provider, gateway or relay had nothing to serve the request (5xx). */
  | 'upstream_unavailable'
  /** Any other refused request (4xx). */
  | 'request_rejected';

const CLI_UPSTREAM_ERRORS: Record<CliUpstreamError, true> = {
  content_refused: true, quota_exhausted: true, rate_limited: true,
  auth_failed: true, upstream_unavailable: true, request_rejected: true,
};

export function upstreamStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
}

export function isCliUpstreamError(value: unknown): value is CliUpstreamError {
  return typeof value === 'string' && Object.hasOwn(CLI_UPSTREAM_ERRORS, value);
}

/** What a backend observed about a failed model request. */
export interface CliUpstreamFacts {
  /** HTTP status the CLI reported (Claude: `result.api_error_status`). */
  status?: number;
  /** The response ended with a refusal (Claude: `result.stop_reason`). */
  refused?: boolean;
  /** The CLI's own error kind (Claude: the assistant record's `error`). */
  kind?: string;
  /** The CLI's terminal error text. Read here only; never uploaded. */
  text?: string;
}

// The wording below is fixed CLI or provider text, verified against
// Claude Code 2.1.340 (2026-12-14) and the errors users actually saw.
const REFUSAL_TEXT = /safeguards flagged this\b|appears to violate (?:our|the) Usage Policy/i;
const BALANCE_TEXT = /credit balance is too low|(?:not enough|insufficient)[ _]balance|余额不足/i;
const QUOTA_TEXT = new RegExp([
  BALANCE_TEXT.source,
  String.raw`\busage limits?\b`,
  String.raw`hit your (?:(?!rate\b)\w+ )?limit`,
  String.raw`(?:not enough|insufficient)[ _](?:quota|credits?)`,
  String.raw`quota (?:exceeded|exhausted)`,
  String.raw`exceeded your current quota`,
  '额度不足', '额度已用',
].join('|'), 'i');
const RATE_TEXT = /rate[ _-]?limit|too many requests/i;
const AUTH_TEXT = /invalid api key|failed to authenticate|authentication[ _](?:failed|error)|unauthori[sz]ed/i;
const UNAVAILABLE_TEXT = /overloaded|service unavailable|bad gateway|gateway time-?out|no available (?:accounts?|channels?)|无可用渠道/i;
// "API Error: 503 …", "API Error: Request rejected (429) …", "unexpected status 503 …"
const STATUS_TEXT = /\bAPI Error: (?:Request rejected \()?([45]\d\d)\b|\b(?:status(?: code)?|HTTP)[:= ]+([45]\d\d)\b/i;

const KIND_ERRORS: Readonly<Record<string, CliUpstreamError>> = {
  billing_error: 'quota_exhausted',
  rate_limit: 'rate_limited',
  authentication_failed: 'auth_failed',
  server_error: 'upstream_unavailable',
  invalid_request: 'request_rejected',
};

export function isKnownCliProviderErrorKind(value: unknown): value is string {
  return isCliUpstreamError(value) || (typeof value === 'string' && Object.hasOwn(KIND_ERRORS, value));
}

function errorForStatus(status: number | undefined): CliUpstreamError | undefined {
  if (status === undefined) return undefined;
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth_failed';
  return status >= 500 ? 'upstream_unavailable' : 'request_rejected';
}

// Bound the scanned text by its edges: the start holds the terminal error and
// the end holds the newest stderr lines, where a CLI says why it stopped.
const CLASSIFIED_EDGE_CHARS = 2_000;

function classifiedText(value: unknown): string {
  const text = String(value || '');
  return text.length > 2 * CLASSIFIED_EDGE_CHARS
    ? `${text.slice(0, CLASSIFIED_EDGE_CHARS)}\n${text.slice(-CLASSIFIED_EDGE_CHARS)}`
    : text;
}

/** The broad quota category includes plan and spend limits. Only an explicit
 * shortfall in the terminal message warrants suggesting a top-up. */
export function hasCliBalanceShortfall(message: string): boolean {
  return BALANCE_TEXT.test(classifiedText(message));
}

/** Classify a failed CLI run by who refused its model request. Structured
 * facts win over wording; quota wording wins over the status because relays
 * report an exhausted balance as 400 or 403. */
export function classifyCliUpstreamError(
  facts: CliUpstreamFacts,
): { cli_upstream_error?: CliUpstreamError; cli_upstream_status?: number } {
  const text = classifiedText(facts.text);
  const statusMatch = STATUS_TEXT.exec(text);
  const status = upstreamStatus(facts.status)
    ?? upstreamStatus(statusMatch ? Number(statusMatch[1] || statusMatch[2]) : undefined);
  const kind = typeof facts.kind === 'string' ? facts.kind : '';
  const error: CliUpstreamError | undefined = facts.refused === true || REFUSAL_TEXT.test(text) ? 'content_refused'
    : kind === 'billing_error' || QUOTA_TEXT.test(text) ? 'quota_exhausted'
      : errorForStatus(status)
        ?? (Object.hasOwn(KIND_ERRORS, kind) ? KIND_ERRORS[kind] : undefined)
        ?? (RATE_TEXT.test(text) ? 'rate_limited'
          : AUTH_TEXT.test(text) ? 'auth_failed'
            : UNAVAILABLE_TEXT.test(text) ? 'upstream_unavailable'
              : undefined);
  return {
    ...(error ? { cli_upstream_error: error } : {}),
    ...(status !== undefined ? { cli_upstream_status: status } : {}),
  };
}
