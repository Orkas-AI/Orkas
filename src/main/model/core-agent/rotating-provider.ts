/**
 * Rotating provider wrapper — transparently tries multiple credential
 * candidates for the same `(provider, model)` before yielding any content
 * to the caller.
 *
 * ## Why a wrapper (not retry in AgentRunner)
 *
 * AgentRunner appends the user message to `PersistentSession` before the
 * first provider call. Retrying at AgentRunner level would either double-
 * commit the user message or need session rollback logic. Here we sit
 * **below** AgentRunner, so the user message is added exactly once and
 * our rotation is invisible to session state.
 *
 * ## Rotation rule
 *
 * `stream()` is the streaming entry point. We try each candidate provider
 * in order. The tricky bit is "when is it still safe to rotate?":
 *
 *   - Before any `text_delta` / `tool_use_start` / similar content event
 *     has been yielded → OAuth authentication failure ⇒ refresh and rebuild
 *     once; rate limit ⇒ try next configured model without cross-request cooldown;
 *     remaining credential/account failure ⇒ mark cooldown, try next
 *     candidate; retryable provider/runtime failure ⇒ retry this
 *     candidate first, then rotate without cooldown. If AgentRunner is
 *     already retrying the model round, try each candidate once so the
 *     nested retry budget is not multiplied.
 *   - After first content event has been yielded → failure propagates
 *     unchanged to AgentRunner. AgentRunner owns model-call retry after
 *     visible output exists; rotating here would change credentials mid-stream.
 *
 * A "content event" is anything the caller could have rendered to the
 * user. `message_end` without prior text is also accepted as "produced
 * output" — we err on the side of NOT rotating if we've started producing
 * anything, since the model may have run a full turn before erroring.
 *
 * ## Non-key failures
 *
 * Failures that `auth-error.ts::classifyKeyFailure` returns null for
 * are handled by a blacklist-style retry classifier: request/config/safety
 * failures propagate, while unknown provider/runtime failures default to
 * retryable and may fall through to the next candidate without cooldown.
 *
 * ## Cooldown & onSuccess
 *
 * On a credential/account rotatable failure: `markCooldown(profileId, kind, reason)`.
 * Network failures are never cooled down; each new user request starts from
 * the configured entries list again. Within one run, though, a candidate whose
 * network failure exhausted its retry budget while a LATER candidate committed
 * is latched out of the remaining model rounds (run-local only) — otherwise
 * every tool-loop round re-pays the dead candidate's full timeout/retry
 * ladder. A sweep where every candidate fails network-class latches nothing,
 * so a transient machine-local outage keeps full retry on the next call.
 * On a successful first-event-yield: `onSuccess(profileId)` fires so
 * callers can clear any prior cooldown + bump lastUsed.
 */

import { createHash } from 'node:crypto';
import type { CustomModelImageSupport } from './custom-model-image-support';
import type { LLMProvider, ProviderContextBudget, ProviderContextImageProjection, CompletionParams, CompletionResult, ImageInputPolicy, Message } from '#core-agent';
import type { ProviderEmptyKind, ProviderTerminationCategory, StreamEvent, Usage } from '#core-agent';
import { classifyKeyFailure, formatKeyFailure, type KeyFailureKind } from './auth-error';
import { DEFAULT_COOLDOWN_MS, getCooldown, markCooldown, modelCooldownId } from './profile-cooldown';
import { providerLabel } from '../provider_catalog';
import { supportsChatCacheKey } from './provider-cache-scope';
import { providerModelLabel } from './user-visible-errors';
import { createLogger } from '../../logger';
import { getRetryErrorPolicyConfig } from '../../features/client_config';
import { COMMITTED_STREAM_RATE_LIMIT_CODE, isProviderRateLimitError, isTerminalRecoveryError, classifyTransientNetworkError, classifyRetryableErrorWithPolicy, type RetryableErrorKind } from '../../../core-agent/src/shared/errors';
import { credentialFailureForStatus, providerErrorFacts, providerRejectionSource, providerRequestWasRejected, providerRetryAfterMs } from '../../../core-agent/src/shared/provider-error-facts';
import { maskId } from '../../util/log-redact';

import { MIN_NATIVE_MODEL_CONTEXT_WINDOW, modelContextWindowBelowMinimum } from '../../util/model-context-window';
import { t } from '../../i18n';
import { ALL_CONFIGURED_RATE_LIMITED_MESSAGE } from './rate-limit-messages';
export { ALL_CONFIGURED_RATE_LIMITED_MESSAGE } from './rate-limit-messages';

const log = createLogger('rotating-provider');

const NETWORK_RETRY_ATTEMPTS = 3;
const FALLBACK_NETWORK_RETRY_ATTEMPTS = 1;
/** A failure before output that took at least this long is not retried on the same
 *  candidate: another attempt would most likely wait as long again, and an official
 *  candidate's Server has already tried its own routes within its startup budget.
 *  Quicker failures keep the bounded same-candidate retries. */
const SLOW_FAILURE_NO_RETRY_MS = 30_000;
/** Machine codes saying the configured model itself cannot serve, whatever the request. */
const MODEL_UNAVAILABLE_CODES = new Set(['model_not_found']);
/** Temporary service and transport failures the same candidate is retried in place for. */
const TEMPORARY_FAILURE_KINDS = new Set<string>(['service_unavailable', 'server_error', 'timeout', 'connection_dropped']);
const NETWORK_RETRY_BASE_DELAY_MS = 500;
const NETWORK_RETRY_MAX_DELAY_MS = 2_000;
const PROVIDER_FIRST_EVENT_TIMEOUT_MS = 180_000;
const NORMAL_EMPTY_RETRY_ATTEMPTS = 1;
const OPENAI_SOL_DEFAULT_CACHE_MODELS = new Set(['gpt-5.6-sol', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.2-sol']);
export const PROVIDER_NO_FIRST_EVENT_TIMEOUT_CODE = 'PROVIDER_NO_FIRST_EVENT_TIMEOUT';
/** Legacy code retained for older persisted errors and compatibility tests. */
export const PROVIDER_EMPTY_RESPONSE_CODE = 'PROVIDER_EMPTY_RESPONSE';
export const PROVIDER_EMPTY_TRANSPORT_CODE = 'PROVIDER_EMPTY_TRANSPORT';
export const PROVIDER_EMPTY_NORMAL_CODE = 'PROVIDER_EMPTY_NORMAL';
export const PROVIDER_EMPTY_SAFETY_CODE = 'PROVIDER_EMPTY_SAFETY';
export const PROVIDER_EMPTY_UNKNOWN_CODE = 'PROVIDER_EMPTY_UNKNOWN';
export const PROVIDER_CANDIDATES_UNAVAILABLE_CODE = 'PROVIDER_CANDIDATES_UNAVAILABLE';

/** Only an HTTP response or an adapter-confirmed stream rejection can set a wait. */
function providerWaitMs(error: unknown, status: number | undefined): number | undefined {
  if (status === undefined && !providerRequestWasRejected(error)) return;
  return providerRetryAfterMs(error);
}

class ProviderCandidatesUnavailableError extends Error {
  readonly code: string;

  constructor(requireImageInput = false) {
    super(requireImageInput
      ? 'No available configured model can accept the required image input'
      : 'No configured model candidate is currently available');
    this.code = requireImageInput ? 'UNSUPPORTED_MODEL' : PROVIDER_CANDIDATES_UNAVAILABLE_CODE;
    this.name = 'ProviderCandidatesUnavailableError';
  }
}

class ProviderNoFirstEventTimeoutError extends Error {
  readonly code = PROVIDER_NO_FIRST_EVENT_TIMEOUT_CODE;

  constructor(providerId: string, timeoutMs: number) {
    super(`Provider ${providerId} produced no usable stream event within ${Math.max(1, Math.round(timeoutMs))}ms`);
    this.name = 'ProviderNoFirstEventTimeoutError';
  }
}

class ProviderEmptyResponseError extends Error {
  readonly code: string;
  readonly kind: ProviderEmptyKind;

  constructor(providerId: string, kind: ProviderEmptyKind) {
    super('empty response');
    this.name = 'ProviderEmptyResponseError';
    this.kind = kind;
    this.code = {
      transport_empty: PROVIDER_EMPTY_TRANSPORT_CODE,
      normal_end_empty: PROVIDER_EMPTY_NORMAL_CODE,
      safety_filtered_empty: PROVIDER_EMPTY_SAFETY_CODE,
      unknown_empty: PROVIDER_EMPTY_UNKNOWN_CODE,
    }[kind];
    Object.defineProperty(this, 'providerId', {
      value: providerId,
      enumerable: false,
    });
  }
}

function isProviderNoFirstEventTimeout(err: unknown): boolean {
  return !!err && typeof err === 'object'
    && (err as { code?: unknown }).code === PROVIDER_NO_FIRST_EVENT_TIMEOUT_CODE;
}

function classifyRetryableErrorLocal(err: unknown): RetryableErrorKind | null {
  return classifyRetryableErrorWithPolicy(err, getRetryErrorPolicyConfig());
}

export interface RotatingCandidate {
  /** Request identity remains separate from the provider-specific cache key. */
  oneShotRequestId?: string;
  profileId: string;
  /** Cooldown/unavailability identity. Defaults to profileId. Official
   * managed models set this per model because one profile fronts multiple
   * independent upstreams. */
  cooldownId?: string;
  cooldownProbe?: true;
  onModelNotFound?: () => void;
  isCurrentApiKey?: () => boolean;
  /** The (provider, model) this candidate binds to. Required because
   *  rotation may cross provider boundaries (e.g. primary openai/gpt-5.4
   *  → fallback anthropic/claude-opus-4.7). We override `params.model`
   *  with `modelId` before calling the built provider, so the caller
   *  (AgentRunner) doesn't need to know which candidate is active. */
  providerId: string;
  modelId: string;
  /** User preference bound to this exact candidate. Explicit caller controls win. */
  thinkingLevel?: CompletionParams['reasoning'];
  /** Capacity of this exact candidate, resolved with its output allowance.
   * Omitted only by legacy standalone providers without model metadata. */
  contextWindow?: number;
  /** Reflect endpoint-confirmed overflow in this custom configuration's budget. */
  onContextOverflow?: () => void;
  /** Model-default output cap for this exact candidate. AgentRunner enters
   *  the wrapper with the primary model's generated default in params; when
   *  rotation crosses models/providers, replace that generated value with
   *  the candidate's own cap. Explicit caller caps are preserved. */
  maxTokens?: number;
  /** Maximum image blocks accepted in one request by this exact model.
   * Zero means text-only. Undefined preserves caller input for backwards
   * compatibility with non-chat/internal test candidates. */
  maxInputImages?: number;
  imageInputPolicy?: ImageInputPolicy;
  /** Only custom models carry an explicit API capability observation. */
  imageSupport?: CustomModelImageSupport;
  /** Factory is deferred-async because external providers need core-agent
   *  loaded lazily. It may be rebuilt for a bounded retry or after an OAuth
   *  credential refresh; if rotation happens, we build the next candidate. */
  build(observeUsage?: (usage: Partial<Usage>) => void): Promise<LLMProvider>;
  /** OAuth-only recovery hook. On an authentication failure before any
   * visible content, refresh the credential and make the next build use it.
   * Returns false when refresh is unavailable or failed. */
  refreshCredential?: () => Promise<boolean>;
}

function candidateImageProjection(candidate?: RotatingCandidate): ProviderContextImageProjection | undefined {
  const configuredLimit = candidate?.imageSupport?.unsupported ? 0 : candidate?.maxInputImages;
  if (configuredLimit === undefined || !Number.isFinite(configuredLimit)) return undefined;
  const limit = Math.max(0, Math.trunc(configuredLimit));
  return { limit, project: messages => boundMessagesForImageLimit(messages, limit) };
}

/**
 * Project provider-facing history to a candidate's image limit without
 * mutating the durable session messages.
 *
 * Later messages get priority so an image produced by a recent `read_file`
 * tool call remains visible in the next model round. Within one message we
 * retain source order, which keeps the first N composer attachments aligned
 * with their manifest `image_order` values.
 */
export function boundMessagesForImageLimit(
  messages: Message[],
  rawLimit: number,
): Message[] {
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.trunc(rawLimit)) : 0;
  const totalImages = messages.reduce(
    (sum, message) => sum + messageImageCount(message),
    0,
  );
  if (totalImages <= limit) return messages;

  let remaining = limit;
  const projected: Message[] = [];
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex];
    const content: Message['content'] = [];
    for (const item of message.content) {
      if (item.type === 'image') {
        if (remaining > 0) { content.push(item); remaining--; }
      } else if (item.type === 'tool_result' && item.images?.length) {
        const images = item.images.slice(0, remaining);
        remaining -= images.length;
        content.push({ ...item, images });
      } else content.push(item);
    }
    if (content.length === 0) continue;
    projected.push({ ...message, content });
  }
  projected.reverse();
  const omittedImages = totalImages - limit;
  const notice = limit > 0
    ? `<model-image-limit max_images="${limit}" omitted_images="${omittedImages}">Only the retained image blocks in this request are visually available. Use attachment manifest paths with read_files one image at a time for omitted images; do not claim visual processing from a listed path alone.</model-image-limit>`
    : `<model-image-limit max_images="0" omitted_images="${omittedImages}" vision_supported="false">This model cannot receive image blocks, including read_files image previews. Do not claim visual analysis. Ask for readable text or a vision-capable model when the task depends on image content.</model-image-limit>`;
  projected.push({
    role: 'developer',
    content: [{ type: 'text', text: notice }],
  });
  return projected;
}

function messageImageCount(message: Message): number {
  return message.content.reduce((sum, item) => sum
    + (item.type === 'image' ? 1 : item.type === 'tool_result' ? item.images?.length ?? 0 : 0), 0);
}

export type RequestUsageObserver = (usage: Partial<Usage>, position: {
  requestRound: number;
  candidateIndex: number;
  attempt: number;
}) => void;

export type CredentialFallbackReason = 'auth' | 'balance' | 'permission' | 'rate_limit' | 'unavailable';

/** Why the configured model is not serving, worded for the serving model to
 *  pass on to the user in plain terms. Keys are pre-commit failure kinds plus
 *  the run's own skip reasons. */
const MODEL_SWITCH_REASONS: Readonly<Record<string, string>> = {
  auth: 'the sign-in or API key for the configured model was rejected',
  balance: 'the account for the configured model ran out of balance or credits',
  permission: 'the account has no access to the configured model',
  rate_limit: "the configured model's provider was limiting requests",
  timeout: 'the configured model did not start answering in time',
  network: 'the connection to the configured model broke',
  connection_dropped: 'the connection to the configured model broke',
  service_unavailable: "the configured model's service was temporarily unavailable",
  server_error: "the configured model's service returned an error",
  request_rejected: "the configured model's provider rejected the request",
  model_missing: 'the provider no longer offers the configured model',
  too_long: 'the conversation is too long for the configured model',
  unavailable: 'the configured model was unavailable',
};

function modelSwitchLabel(providerId: string, modelId?: string, profileId?: string): string {
  if (!modelId) return `the configured ${providerLabel(providerId)} model`;
  return providerId === 'custom'
    ? providerModelLabel(providerId, modelId, profileId ?? '')
    : `${modelId} (${providerLabel(providerId)})`;
}

/** Host note for a main request served by another model than the run's
 *  configured one. The serving model cannot otherwise know it replaced one:
 *  it reports host limits (the image-limit note) as the agent's own and its
 *  reply never says the model changed. 12-17: Codex dropped mid-turn, a
 *  text-only model finished the turn without the screenshots, and the user
 *  read "I cannot read images" as a wrong answer from a vision model. */
export function modelSwitchNote(from: string, current: string, reason: string): Message {
  const attr = (value: string) => value.replace(/["<>&]/g, '');
  return {
    role: 'developer',
    content: [{
      type: 'text',
      text: `<model-switch configured_model="${attr(from)}" current_model="${attr(current)}">`
        + `The host automatically moved this turn from ${from} to ${current} because ${reason}. `
        + 'The user did not choose this. Any limit noted for the current model (such as model-image-limit) '
        + 'comes from this switch, not from the configured model or the agent. '
        + "Open your final reply to the user with one short, plain sentence in the user's language: "
        + 'that this turn switched from the configured model to the current one (name both), why, '
        + 'and any check you could not do because of the switch '
        + '(for example, no visual check when the current model cannot see images). '
        + 'Say it once; do not repeat it in progress updates.</model-switch>',
    }],
  };
}

export interface CreateRotatingProviderConfig {
  reflectionSessionId?: string;
  /** The first configured model skipped before this group became usable. */
  skippedAhead?: { providerId: string; modelId?: string; reason: CredentialFallbackReason };
  /** Request diagnostics bypass pre-commit buffering and do not commit a stream. */
  onRequestFailure?: CompletionParams['onRequestFailure'];
  /** UI-only service claim; it never changes admission, recovery or routing. */
  onPrimaryContextWindow?: (notice: { model: string; window: number }) => void;
  onRequestUsage?: RequestUsageObserver;
  /** Ordered list of candidates. First entry is the primary (matches
   *  `pickChatEntryGroup()[0]`). Further entries are fallbacks. */
  candidates: RotatingCandidate[];
  /** Library image understanding cannot proceed after dropping its pixels. */
  requireImageInput?: boolean;
  /** Called after the wrapper commits to a candidate (first content event
   *  yielded successfully). Used by callers to clear cooldown on the
   *  winning profile and bump `lastUsed`. */
  onSuccess?: (profileId: string, candidate: RotatingCandidate) => void;
  /** Called when a candidate "owns" the call's outcome — either committed
   *  (success) or surfaced the user-visible error after rotation exhausted
   *  / a non-rotatable failure. The dev archive recorder uses this to
   *  rewrite its model/provider/profile labels so the stored row reflects
   *  the candidate that actually produced the visible result, not the
   *  rotating-provider's primary label. Fires at most once per `complete`
   *  / `stream` invocation. */
  onCandidateChosen?: (info: { profileId: string; providerId: string; modelId: string }) => void;
  /** Reports bounded configured/available counts to local runtime diagnostics,
   * including calls that never need a fallback. */
  onCandidatesObserved?: (info: { candidateCount: number; availableCandidateCount: number }) => void;
  /** Provider id surfaced as `LLMProvider.id` — should match the group's
   *  shared provider id, e.g. "anthropic" / "moonshot". */
  providerId: string;
  /** Same-candidate retry ceiling. Fallback transport retries are further
   *  capped at one and do not cause a credential cooldown. */
  networkRetryAttempts?: number;
  /** Test hook / tuning knob for network retry backoff. */
  networkRetryDelayMs?: (attempt: number) => number;
  /** Same-model retries after an explicitly normal terminal event with no
   * usable content. Kept independent from transport retries. */
  normalEmptyRetryAttempts?: number;
  /** Maximum time from opening a provider stream until its first meaningful
   * text/tool event. Applies only before the stream is committed, so a timed
   * out candidate can be replaced without duplicating visible output/tools. */
  firstEventTimeoutMs?: number;
}

export function createRotatingProvider(config: CreateRotatingProviderConfig): LLMProvider {
  const candidates = config.candidates;
  if (candidates.length === 0) {
    throw new Error('rotating-provider: candidates list is empty');
  }

  const switchOrigin = config.skippedAhead ?? candidates[0];
  let switchReason = config.skippedAhead
    ? `${MODEL_SWITCH_REASONS[config.skippedAhead.reason] ?? MODEL_SWITCH_REASONS.unavailable} shortly before, so this turn did not try it`
    : undefined;
  const isSwitchOrigin = (candidate: RotatingCandidate): boolean => (
    candidate.providerId === switchOrigin.providerId
    && (!switchOrigin.modelId || candidate.modelId === switchOrigin.modelId)
  );
  const noteSwitchReason = (candidate: RotatingCandidate, kind: string): void => {
    if (isSwitchOrigin(candidate)) switchReason = MODEL_SWITCH_REASONS[kind] ?? MODEL_SWITCH_REASONS.unavailable;
  };
  /** Outbound request as sent; admission estimates leave the short note out. */
  const withSwitchNote = (candidate: RotatingCandidate, params: CompletionParams): CompletionParams => {
    if (config.reflectionSessionId || params.requestMetadata?.outputLimitSource !== 'model_default') return params;
    if (isSwitchOrigin(candidate)) return params;
    const note = modelSwitchNote(
      modelSwitchLabel(switchOrigin.providerId, switchOrigin.modelId,
        'profileId' in switchOrigin ? switchOrigin.profileId : undefined),
      modelSwitchLabel(candidate.providerId, candidate.modelId, candidate.profileId),
      switchReason ?? MODEL_SWITCH_REASONS.unavailable,
    );
    return { ...params, messages: [...params.messages, note] };
  };

  const providerId = config.providerId;
  const networkRetryAttempts = Math.max(0, config.networkRetryAttempts ?? NETWORK_RETRY_ATTEMPTS);
  const retryDelayOverride = config.networkRetryDelayMs;
  const firstEventTimeoutMs = Math.max(1, config.firstEventTimeoutMs ?? PROVIDER_FIRST_EVENT_TIMEOUT_MS);
  const normalEmptyRetryAttempts = Math.max(
    0,
    Math.trunc(config.normalEmptyRetryAttempts ?? NORMAL_EMPTY_RETRY_ATTEMPTS),
  );
  // A credential/account failure, a provider that never produced its first
  // usable event, or a network-exhausted candidate that a later candidate
  // outlived (see the per-call networkFailedThisCall sets) is kept out of
  // later model rounds in this agent run. This is run-local only; only
  // credential failures enter the persisted cooldown.
  const unavailableProfiles = new Set<string>();
  const unreachableModels = new Set<string>();
  const passedCooldownProbes = new Set<string>();
  // Throttling can be model-specific even when models share one credential.
  // Skip only that candidate for this task; a new user request starts fresh.
  const rateLimitedCandidates = new Set<string>();
  // The provider does not have this model. Its credential may still serve
  // another configured model, so only this candidate is skipped for the run.
  const missingModelCandidates = new Set<string>();
  // A candidate whose temporary failure (5xx, timeout, dropped connection) a
  // later candidate outlived in the same call: proof the failure was its own.
  // It stays eligible, but each later call tries it once without retrying in
  // place, and it does not price compaction while another candidate does the
  // work. Serving a call clears it. Run-local, like the sets above.
  const outlivedCandidates = new Set<string>();
  let exhaustedRateLimitError: Error | undefined;
  // W4-2: stream() runs once per tool-loop round with the full history, so
  // without this run-local latch the same "images omitted" notice repeats on
  // every remaining round of the turn.
  let imagesOmittedAnnounced = false;

  const cooldownIdFor = (candidate: RotatingCandidate): string => (
    candidate.cooldownId || candidate.profileId
  );
  const isCooldownProbe = (candidate: RotatingCandidate): boolean => (
    candidate.cooldownProbe === true && !passedCooldownProbes.has(cooldownIdFor(candidate))
  );

  /** One configured model of one credential: throttling and service failures can be model-specific. */
  const modelKeyFor = (candidate: RotatingCandidate): string => (
    modelCooldownId(candidate.profileId, candidate.providerId, candidate.modelId)
  );
  const providerWaitIdFor = (candidate: RotatingCandidate): string => (
    candidate.cooldownId && candidate.cooldownId !== candidate.profileId ? candidate.cooldownId : modelKeyFor(candidate)
  );
  const lacksRequiredImages = (candidate: RotatingCandidate): boolean => (
    config.requireImageInput === true
    && (candidate.maxInputImages === 0 || candidate.imageSupport?.unsupported === true)
  );
  const isUnavailable = (candidate: RotatingCandidate): boolean => (
    lacksRequiredImages(candidate)
    || unavailableProfiles.has(cooldownIdFor(candidate))
    || unreachableModels.has(modelKeyFor(candidate))
    || rateLimitedCandidates.has(modelKeyFor(candidate))
    || missingModelCandidates.has(modelKeyFor(candidate))
    || getCooldown(providerWaitIdFor(candidate))?.providerWait === true
  );
  // Pin a committed model through its bounded recovery.
  // Prefer a currently serving candidate when pricing the next request.
  let recoveryCandidate: RotatingCandidate | undefined;
  const nextCandidate = (): RotatingCandidate | undefined => {
    const canPrepare = (candidate: RotatingCandidate) => !isUnavailable(candidate)
      && !modelContextWindowBelowMinimum(candidate.contextWindow);
    return recoveryCandidate
      ?? candidates.find(candidate => canPrepare(candidate) && !outlivedCandidates.has(modelKeyFor(candidate)))
      ?? candidates.find(canPrepare);
  };
  const budgetCandidate = (): RotatingCandidate | undefined => {
    const first = nextCandidate();
    return typeof first?.contextWindow === 'number' ? first : undefined;
  };
  /** `served` served a call in which the `failed` candidates had a temporary failure. */
  const recordOutlived = (failed: ReadonlySet<string>, served: RotatingCandidate): void => {
    for (const key of failed) outlivedCandidates.add(key);
    outlivedCandidates.delete(modelKeyFor(served));
  };
  let servedBudget: ProviderContextBudget | undefined;
  let servedImageProjection: ProviderContextImageProjection | undefined;
  const candidateBudgets = new WeakMap<RotatingCandidate, ProviderContextBudget>();
  const budgetFor = (candidate?: RotatingCandidate): ProviderContextBudget | undefined => {
    if (!candidate || typeof candidate.contextWindow !== 'number') return undefined;
    const output = candidate.maxTokens ?? 8_192;
    if (!Number.isSafeInteger(candidate.contextWindow) || candidate.contextWindow <= 0
      || !Number.isSafeInteger(output) || output <= 0 || output >= candidate.contextWindow) return undefined;
    const cached = candidateBudgets.get(candidate);
    if (cached && cached.model === candidate.modelId && cached.contextWindow === candidate.contextWindow
      && cached.maxOutputTokens === output) return cached;
    const budget = Object.freeze({
      // Host-private matching only: never expose profile ids to payloads/logs.
      key: createHash('sha256').update(JSON.stringify([
        candidate.profileId, candidate.providerId, candidate.modelId, candidate.contextWindow, output,
      ])).digest('hex'),
      model: candidate.modelId, contextWindow: candidate.contextWindow, maxOutputTokens: output,
      imagePolicy: candidate.imageInputPolicy,
    });
    candidateBudgets.set(candidate, budget);
    return budget;
  };
  const allConfiguredRateLimited = (): boolean => candidates.length > 0 && candidates.every(isUnavailable)
    && candidates.every(candidate => rateLimitedCandidates.has(modelKeyFor(candidate)));
  const markUnavailable = (candidate: RotatingCandidate, kind: KeyFailureKind, error: unknown): void => {
    const httpStatus = ownHttpStatus(error);
    if (httpStatus === 402) {
      unavailableProfiles.add(cooldownIdFor(candidate));
      return;
    }
    if (kind === 'permission') {
      const { status, codes } = providerErrorFacts(error, false);
      // Access may be granted later. Keep the user's selection, the permission
      // diagnosis, and any explicit provider wait, but leave sibling models usable.
      const deniedModel = status !== 401 && codes.some(code => code.toLowerCase() === 'modelnotopen'
        || MODEL_UNAVAILABLE_CODES.has(code.toLowerCase()));
      if (httpStatus === 403 || deniedModel) {
        missingModelCandidates.add(modelKeyFor(candidate));
        return;
      }
    }
    if (kind === 'rate_limit') {
      // The same wait also covers in-band throttles, which
      // have no user HTTP status. Only untimed limits last the whole task.
      if (!getCooldown(providerWaitIdFor(candidate))?.providerWait) {
        rateLimitedCandidates.add(modelKeyFor(candidate));
      }
    } else {
      // A Retry-After on this failure already set when this model returns.
      if (!getCooldown(providerWaitIdFor(candidate))?.providerWait && candidate.isCurrentApiKey?.() !== false) {
        markCooldown(cooldownIdFor(candidate), kind, httpStatus ? `HTTP ${httpStatus}` : formatKeyFailure(error));
      }
      unavailableProfiles.add(cooldownIdFor(candidate));
    }
  };
  function fallbackNotice(reason: Extract<StreamEvent, { type: 'provider_fallback' }>['reason'], cand: RotatingCandidate,
    index: number, next: RotatingCandidate, status?: number): StreamEvent {
    return {
      type: 'provider_fallback', reason, providerId: cand.providerId, toProviderId: next.providerId,
      candidateIndex: index + 1, candidateCount: candidates.length,
      ...(status === undefined ? {} : { httpStatus: status, fromModel: providerModelLabel(cand.providerId, cand.modelId, cand.profileId) }),
    };
  }

  const reportCandidates = (): void => {
    config.onCandidatesObserved?.({
      candidateCount: candidates.length,
      availableCandidateCount: candidates.filter(
        (candidate) => !isUnavailable(candidate),
      ).length,
    });
  };

  /**
   * Events that are pure preamble — getting one doesn't commit us to this
   * candidate because the user hasn't seen anything yet. We keep draining
   * past them until we see either:
   *   - a content-ish event (text_*, thinking_*, tool_use_*, message_end)
   *     → commit (return iterator + buffered preamble + first content event)
   *   - an `error` event / thrown exception → classify and rotate/propagate
   *
   * pi-ai's stream starts with `{type: 'start'}`; core-agent maps that to
   * `{type: 'message_start'}` before this wrapper sees it. Some transports
   * also yield an internal `{type: 'content_block_start'}` before the real
   * text_delta. If we commit on those preamble events and the actual
   * provider call then throws on the NEXT iterator.next(), we'd be past the
   * point of rotation and the user would just see the first candidate's
   * error instead of falling back.
   */
  const PREAMBLE_TYPES = new Set<string>(['start', 'message_start', 'content_block_start']);

  let terminalRateLimit: Error | undefined;

  function throwIfRateLimitExhausted(): void {
    if (!exhaustedRateLimitError) return;
    if (candidates.every(isUnavailable)) throw exhaustedRateLimitError;
    exhaustedRateLimitError = undefined;
  }

  function observeProviderWait(cand: RotatingCandidate, error: unknown, committed: boolean): void {
    const { status } = providerErrorFacts(error, false);
    const waitMs = providerWaitMs(error, status);
    if (waitMs && cand.isCurrentApiKey?.() !== false) {
      // Retry-After controls eligibility independently of the response cause:
      // for this configured model only, and for at most the cooldown cap.
      const cause = !committed && ownHttpStatus(error) !== undefined
        ? credentialFailureForStatus(status) : classifyKeyFailure(error);
      const kind = cause && cause !== 'network' ? cause : 'unavailable';
      const reason = status === undefined ? 'Provider stream rejection' : `HTTP ${status}`;
      markCooldown(providerWaitIdFor(cand), kind, reason, Math.min(waitMs, DEFAULT_COOLDOWN_MS), status ?? 'stream');
    }
  }

  function observeFailure(cand: RotatingCandidate, params: CompletionParams, error: unknown, committed = false): void {
    if (config.onPrimaryContextWindow && !config.skippedAhead && cand === candidates[0]
      && providerRequestWasRejected(error)) {
      const facts = providerErrorFacts(error, false);
      if ((facts.status === 400 || facts.status === 413) && facts.codes.some(code =>
        code === 'exceed_context_size_error' || code === 'context_length_exceeded' || code === 'CONTEXT_OVERFLOW')) {
        const values = new Set<number>();
        const pending: unknown[] = [error];
        const seen = new Set<object>();
        for (let count = 0; pending.length && count < 12; count++) {
          const value = pending.shift();
          if (!value || typeof value !== 'object' || seen.has(value)) continue;
          seen.add(value);
          const record = value as Record<string, unknown>;
          if (typeof record.serviceContextWindow === 'number' && (record.serviceContextCode === 'exceed_context_size_error'
            || record.serviceContextCode === 'context_length_exceeded' || record.serviceContextCode === 'CONTEXT_OVERFLOW')) values.add(record.serviceContextWindow);
          if (record.cause) pending.push(record.cause);
          if (record.error) pending.push(record.error);
        }
        const window = values.size === 1 ? [...values][0] : undefined;
        if (typeof window === 'number' && Number.isSafeInteger(window) && window > 0
          && window < MIN_NATIVE_MODEL_CONTEXT_WINDOW) {
          try { config.onPrimaryContextWindow({ model: cand.modelId, window }); }
          catch { /* Display guidance must never affect the original failure or recovery. */ }
        }
      }
    }
    if (isCooldownProbe(cand)) unavailableProfiles.add(cooldownIdFor(cand));
    observeProviderWait(cand, error, committed);
    if (terminalRateLimit) throw terminalRateLimit;
    // The endpoint itself refused the request size (not host admission): a
    // catalog-derived custom window was too large for this deployment.
    if (cand.providerId === 'custom' && error instanceof Error && error.name === 'ContextOverflowError'
      && (error as { admissionChecked?: boolean }).admissionChecked !== true) {
      cand.onContextOverflow?.();
    }
    if (cand.providerId === 'custom' && params.messages.some(message => messageImageCount(message) > 0)) {
      cand.imageSupport?.observeRejection(error);
    }
    if (isTerminalRecoveryError(error)) return;
    if (committed && classifyRetryableErrorLocal(error)) {
      // Runner retries this invocation from committed Session receipts. Keep
      // its candidate pinned even if the next attempt fails before a delta.
      recoveryCandidate = cand;
      config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
    }
    if (committed && (classifyKeyFailure(error) === 'rate_limit' || isProviderRateLimitError(error))) {
      if (params.requestMetadata?.outputLimitSource !== 'provider_default') {
        // Keep the candidate pinned until this model round completes. Runner
        // owns the bounded wait and uses the already committed tool receipts.
        recoveryCandidate = cand;
        config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
        throw Object.assign(new Error('Model stream was rate limited'), {
          code: COMMITTED_STREAM_RATE_LIMIT_CODE, cause: error, retryAfterMs: providerRetryAfterMs(error),
        });
      }
      terminalRateLimit = exhaustedCredentialError(error, { kind: 'rate_limit', cooldownKind: null });
      config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
      throw terminalRateLimit;
    }
  }

  /** Substitute in the candidate's own model metadata so a cross-provider
   *  fallback hits its own endpoint and request limits even though
   *  AgentRunner only knows about the primary model.
   *
   *  Main turns mark their catalog-derived cap as `model_default`; only that
   *  generated default follows the candidate. Auxiliary semantic calls mark
   *  `provider_default`, omit a call-specific cap, and keep that omission
   *  across fallback. */
  function paramsFor(cand: RotatingCandidate, params: CompletionParams, observeImages = true,
    imageProjection = candidateImageProjection(cand)): CompletionParams {
    if (lacksRequiredImages(cand)) throw new ProviderCandidatesUnavailableError(config.requireImageInput);
    const { recoverCandidateContext: _recover, ...outbound } = params;
    const preference = params.reasoning === undefined ? cand.thinkingLevel : undefined;
    const next = { ...outbound, model: cand.modelId,
      ...(preference ? { reasoning: preference } : {}),
      ...(preference && cand.providerId === 'custom'
        ? { requestMetadata: { ...outbound.requestMetadata, modelThinkingPreference: true } } : {}),
      ...(config.onRequestFailure ? { onRequestFailure: config.onRequestFailure } : {}),
    };
    if (cand.oneShotRequestId && next.cacheRetention !== 'none') {
      next.sessionId ??= cand.oneShotRequestId;
    }
    if (config.reflectionSessionId) {
      next.sessionId ??= config.reflectionSessionId;
      // Preserve reflection's retention per candidate, including on fallback.
      if (supportsChatCacheKey(cand.providerId, cand.modelId)) {
        next.cacheRetention ??= 'long';
      }
    }
    // On OpenAI Sol, short mode omits the redundant 30-minute TTL and keeps
    // prompt cache keys enabled. OpenAI applies the same lifetime by default.
    if (cand.providerId === 'openai' && OPENAI_SOL_DEFAULT_CACHE_MODELS.has(cand.modelId)
      && next.cacheRetention === 'long') {
      next.cacheRetention = 'short';
    }
    if (imageProjection) {
      next.messages = imageProjection.project(params.messages);
      // W4-2 evidence: a text-only model silently loses every attached image
      // here, and the visible symptom is the model "admitting" it cannot see
      // — sampled users debugged that as their own mistake. Log the drop so
      // diagnosis has a recorded fact; the user-facing notice needs the
      // provider_fallback-style event plumbing (recorded in the plan doc).
      if (imageProjection.limit === 0 && observeImages) {
        const dropped = params.messages.reduce(
          (sum, message) => sum + messageImageCount(message),
          0,
        );
        if (dropped > 0) {
          log.warn('image attachments dropped for text-only model', {
            provider_id: cand.providerId,
            dropped_images: dropped,
          });
        }
      }
    }
    const metadata = params.requestMetadata;
    const usesModelDefault = !!metadata
      && typeof metadata === 'object'
      && !Array.isArray(metadata)
      && metadata.outputLimitSource === 'model_default';
    if (usesModelDefault) {
      next.maxTokens = typeof cand.maxTokens === 'number'
        && Number.isFinite(cand.maxTokens)
        && cand.maxTokens > 0
        ? Math.trunc(cand.maxTokens)
        : undefined;
    }
    return next;
  }

  let requestRounds = 0;
  function usageObserver(requestRound: number, candidateIndex: number, attempt: number) {
    const observe = config.onRequestUsage;
    return observe && ((usage: Partial<Usage>) => observe(usage, { requestRound, candidateIndex, attempt }));
  }

  /** Read-only, request-local admission. Never compact, cool down a profile,
   * or issue a provider call to discover whether a candidate can fit. */
  async function admitCandidates(params: CompletionParams, requestRound: number): Promise<{
    admitted: Map<RotatingCandidate, CompletionParams>;
    skipped: Set<RotatingCandidate>;
    recoverable: Map<RotatingCandidate, { main: number; summary: number; diagnostics: Record<string, number | string> }>;
    maxSummary: number;
    capacityError?: Error;
  }> {
    if (config.requireImageInput && !params.messages.some(message => messageImageCount(message) > 0)) {
      throw new ProviderCandidatesUnavailableError(config.requireImageInput);
    }
    const admitted = new Map<RotatingCandidate, CompletionParams>();
    const skipped = new Set<RotatingCandidate>();
    const recoverable = new Map<RotatingCandidate, { main: number; summary: number; diagnostics: Record<string, number | string> }>();
    let maxSummary = 0;
    const inputEstimates = new Map<ImageInputPolicy | undefined, Map<Message[], number>>();
    let capacityError: Error | undefined;
    const oldBudget = params.requestMetadata?.contextBudgetDiagnostics as Record<string, unknown> | undefined;
    const mod = candidates.some(c => typeof c.contextWindow === 'number') ? await import('#core-agent') : undefined;
    const priced = budgetCandidate();
    throwIfAborted(params.signal);
    for (let index = 0; index < candidates.length; index++) {
      const cand = candidates[index];
      if (lacksRequiredImages(cand)) { skipped.add(cand); continue; }
      if (isUnavailable(cand)) continue;
      const imageProjection = candidateImageProjection(cand);
      const next = paramsFor(cand, params, false, imageProjection);
      const window = cand.contextWindow;
      if (!mod || window === undefined) {
        admitted.set(cand, next);
        continue;
      }
      const output = next.maxTokens ?? cand.maxTokens ?? 8_192;
      const usable = Math.max(0, window - output);
      const ceiling = Math.floor(usable * mod.CONTEXT_COMPACTION_TRIGGER_RATIO);
      // Core preparation owns the measured estimate for this exact request,
      // priced for the budget candidate. Diagnostics are not an authority for
      // lowering admission. Reuse a projected measurement only for the same
      // source messages and image limit.
      const measured = params.requestTokenEstimate;
      const candidateBudget = budgetFor(cand);
      const sameImageScope = measured?.imageLimit === undefined || measured.imageLimit === imageProjection?.limit;
      const validMeasurement = measured && (measured.budget
        ? measured.budget.key === candidateBudget?.key
        : cand.providerId === providerId || cand === priced)
        && measured.budget?.imagePolicy === cand.imageInputPolicy
        && measured.model === next.model && sameImageScope
        && (measured.imageLimit === undefined ? measured.messages === next.messages : measured.messages === params.messages)
        && measured.systemPrompt === next.systemPrompt && measured.tools === next.tools
        && Number.isSafeInteger(measured.tokens) && measured.tokens >= 0
        && (measured.source === 'anchored' || measured.source === 'estimated');
      const imagePolicy = cand.imageInputPolicy;
      let estimates = inputEstimates.get(imagePolicy);
      if (!estimates) inputEstimates.set(imagePolicy, estimates = new Map());
      let input = validMeasurement ? measured.tokens : estimates.get(next.messages);
      if (input === undefined) {
        input = mod.estimateCompletionRequestInputTokens(next, imagePolicy);
        estimates.set(next.messages, input);
      }
      const anchored = !validMeasurement && sameImageScope && next.messages === params.messages && oldBudget?.estimate_source === 'anchored'
        && (measured?.budget ? measured.budget.key === candidateBudget?.key : !imagePolicy)
        && typeof oldBudget.estimated_input_tokens === 'number' && Number.isSafeInteger(oldBudget.estimated_input_tokens)
        && oldBudget.estimated_input_tokens > input;
      if (anchored) input = oldBudget!.estimated_input_tokens as number;
      const imageRejected = imagePolicy && !Number.isFinite(mod.imageInputTokenAdjustment(next.messages, imagePolicy));
      const budget: Record<string, number | string> = {
        version: 1, candidate_index: index + 1, budget_context_window: window,
        output_reservation: output, usable_input_tokens: usable, input_ceiling_tokens: ceiling,
        estimated_input_tokens: input,
        estimate_source: validMeasurement ? measured.source : anchored ? 'anchored' : 'estimated', window_source: 'catalog',
      };
      // Keep preparation evidence, explicitly labeling its possibly different
      // window; candidate admission must not erase earlier compaction facts.
      const preparationWindow = oldBudget?.budget_context_window;
      if (typeof preparationWindow === 'number' && Number.isSafeInteger(preparationWindow) && preparationWindow > 0) {
        budget.preparation_context_window = preparationWindow;
      }
      for (const key of ['compaction_attempts', 'compaction_failures', 'compaction_before_tokens',
        'compaction_after_tokens', 'emergency_before_tokens', 'emergency_after_tokens']) {
        const value = oldBudget?.[key];
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) budget[key] = value;
      }
      const emergencyResult = oldBudget?.emergency_result;
      if (typeof emergencyResult === 'string' && ['not_needed', 'applied', 'nothing_to_drop'].includes(emergencyResult)) {
        budget.emergency_result = emergencyResult;
      }
      next.requestMetadata = { ...next.requestMetadata, contextBudgetDiagnostics: budget };
      if (!imageRejected && Number.isSafeInteger(window) && window >= MIN_NATIVE_MODEL_CONTEXT_WINDOW
        && Number.isSafeInteger(output) && output > 0 && output < window) {
        if (input <= ceiling) {
          admitted.set(cand, next);
          continue;
        }
        const summaryOutput = cand.maxTokens ?? 8_192;
        if (params.recoverCandidateContext && !config.requireImageInput
          && Number.isSafeInteger(summaryOutput) && summaryOutput > 0 && summaryOutput < window) {
          const summary = Math.floor((window - summaryOutput) * mod.CONTEXT_COMPACTION_TRIGGER_RATIO);
          maxSummary = Math.max(maxSummary, summary);
          recoverable.set(cand, { main: ceiling, summary, diagnostics: budget });
        }
      }
      skipped.add(cand);
      capacityError = new mod.ContextOverflowError(modelContextWindowBelowMinimum(window)
        ? t('errors.model_context_too_small', { minimum: MIN_NATIVE_MODEL_CONTEXT_WINDOW })
        : 'The configured models cannot fit this request. Choose a model with a larger context window or reduce the input.', undefined, true);
      const observer = config.onRequestFailure ?? params.onRequestFailure;
      try { observer?.({ phase: 'before_request', source: 'payload', code: 'context_capacity_insufficient', requestRound,
        elapsedMs: 0, aborted: false, lastEvent: 'none', contextWindow: window,
        outputLimit: output, budgetObserved: false, contextBudget: budget }); } catch { /* Best-effort diagnostics. */ }
      throwIfAborted(params.signal);
    }
    return { admitted, skipped, recoverable, maxSummary, capacityError };
  }

  /** A shorter deadline set by this call itself (context summaries), if any. */
  function perCallFirstEventTimeoutMs(params: CompletionParams): number | undefined {
    const raw = params.firstEventTimeoutMs;
    return Number.isFinite(raw) && Number(raw) > 0 ? Math.max(1, Math.trunc(Number(raw))) : undefined;
  }

  function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' });
  }

  function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortError(signal);
  }

  function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        cleanup();
        reject(abortError(signal!));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  function exhaustedNetworkError(lastErr: unknown, lastCand: RotatingCandidate | null, failure: PreCommitFailure | null): Error {
    const rejected = !!lastCand && providerRejectionSource(lastErr) === 'request' && ownHttpStatus(lastErr) !== undefined;
    // An unknown error may use the bounded retry policy without proving a
    // network fault. Preserve its original diagnostic instead of inventing one.
    const transientKind = classifyTransientNetworkError(lastErr);
    if (rejected || (classifyKeyFailure(lastErr) === null
      && (transientKind === null || transientKind === 'rate_limit'))) {
      return Object.assign(new Error(lastErr instanceof Error ? lastErr.message : String(lastErr)), {
        code: 'PROVIDER_RETRIES_EXHAUSTED', cause: lastErr,
        // The wrapper prevents replay. Preserve an explicit rejection without
        // an HTTP error separately from an exhausted transient retry budget.
        ...(failure?.kind === 'request_rejected' && providerErrorFacts(lastErr, false).status === undefined
          ? { requestRejected: true } : {}),
      });
    }
    const msg = formatKeyFailure(lastErr) || 'network error';
    return Object.assign(
      new Error(`All configured model candidates failed after network retries: ${msg.replace(/fetch[_\s-]?failed/ig, 'connection failed')}`),
      // The text above is diagnostic. Keeping the original error as `cause` is
      // what lets `classifyTransientNetworkError` walk to it and the user see
      // "the model connection is unstable, try again" instead of
      // "[network] connection failed" — 2026-08-08, a transient blip mid-run
      // showed the raw sentence, which names a transport the user cannot act on
      // and omits the one thing they can do.
      { code: 'PROVIDER_NETWORK_EXHAUSTED', cause: lastErr },
    );
  }

  function exhaustedCredentialError(lastErr: unknown, failure: PreCommitFailure): Error {
    const codeByKind: Partial<Record<PreCommitFailure['kind'], string>> = {
      auth: 'PROVIDER_AUTH_EXHAUSTED',
      permission: 'PROVIDER_PERMISSION_EXHAUSTED',
      rate_limit: 'PROVIDER_RATE_LIMIT_EXHAUSTED',
      balance: 'PROVIDER_BALANCE_EXHAUSTED',
    };
    const code = codeByKind[failure.kind];
    if (!code) return lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    const message = failure.kind === 'rate_limit' && allConfiguredRateLimited()
      ? ALL_CONFIGURED_RATE_LIMITED_MESSAGE
      : lastErr instanceof Error ? lastErr.message : (formatKeyFailure(lastErr) || String(lastErr));
    return Object.assign(new Error(message), { code, cause: lastErr });
  }

  type PreCommitFailure = {
    kind: KeyFailureKind | RetryableErrorKind | 'request_rejected';
    cooldownKind: KeyFailureKind | null;
    retryCurrent?: boolean;
  };

  function ownHttpStatus(err: unknown): number | undefined {
    if (providerRejectionSource(err) === 'stream') return;
    return providerErrorFacts(err, false).status;
  }

  function classifyPreCommitFailure(err: unknown): PreCommitFailure | null {
    if (isProviderNoFirstEventTimeout(err)) {
      return { kind: 'timeout', cooldownKind: null, retryCurrent: false };
    }
    if (isTerminalRecoveryError(err)) return null;
    // Vendor codes cannot override user HTTP retry or credential policy. In-band stream errors retain their own classification.
    const status = ownHttpStatus(err);
    if (status !== undefined) {
      const kind = credentialFailureForStatus(status);
      if (kind) return { kind, cooldownKind: kind };
      if (status === 408 || status >= 500) {
        const retryable = classifyRetryableErrorLocal({ status });
        if (retryable) return { kind: retryable === 'network' ? 'server_error' : retryable, cooldownKind: null };
      }
      // Do not send a local payload failure to a different provider.
      return providerRequestWasRejected(err)
        ? { kind: 'request_rejected', cooldownKind: null, retryCurrent: false } : null;
    }
    const keyKind = classifyKeyFailure(err);
    if (keyKind) return { kind: keyKind, cooldownKind: keyKind };
    if (isProviderRateLimitError(err)) return { kind: 'rate_limit', cooldownKind: 'rate_limit' };

    const retryableKind = classifyRetryableErrorLocal(err);
    if (retryableKind) return { kind: retryableKind, cooldownKind: null };

    if (providerRequestWasRejected(err)) {
      // An unchanged rejected payload gains nothing from repeated requests.
      // Another configured model/adapter can accept it. Explicit temporary
      // machine codes still use the ordinary bounded same-candidate retries,
      // including gateways that incorrectly return them with HTTP 400.
      const transient = providerErrorFacts(err, false).codes.some(code =>
        ['server_error', 'internal_server_error', 'upstream_error', 'overloaded_error',
          'service_unavailable', 'timeout'].includes(code.toLowerCase()));
      return { kind: transient ? 'server_error' : 'request_rejected', cooldownKind: null, retryCurrent: transient };
    }

    return null;
  }

  function retryLimitForFailure(index: number, ceiling: number, failure: PreCommitFailure, attemptMs: number, err: unknown): number {
    if (!ceiling || failure.retryCurrent === false || attemptMs >= SLOW_FAILURE_NO_RETRY_MS) return 0;
    if (failure.cooldownKind !== null && failure.kind !== 'network') return 0;
    const { status } = providerErrorFacts(err, false);
    if (providerWaitMs(err, status)) return 0;
    // Keep the first configured candidate's full recovery window. A transport
    // outage must not repeat that entire backoff for each fallback.
    if (index > 0 && status === undefined
      && (failure.kind === 'network' || failure.kind === 'timeout' || failure.kind === 'connection_dropped')) {
      return Math.min(ceiling, FALLBACK_NETWORK_RETRY_ATTEMPTS);
    }
    return ceiling;
  }

  function networkRetryDelayMs(attempt: number, cand: RotatingCandidate, failure: PreCommitFailure, err: unknown): number {
    if (retryDelayOverride) return retryDelayOverride(attempt);
    const delayMs = Math.min(NETWORK_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1), NETWORK_RETRY_MAX_DELAY_MS);
    if (cand.providerId !== 'custom' || !TEMPORARY_FAILURE_KINDS.has(failure.kind)) return delayMs;
    // Give a transient 5xx from a custom upstream more time between the same bounded attempts.
    const { status } = providerErrorFacts(err, false);
    return status !== undefined && status >= 500 && status <= 599 ? delayMs * 2 : delayMs;
  }

  /** A temporary failure that another candidate outliving it makes this candidate's own
   *  (see outlivedCandidates). A summary missing its own shorter first-event deadline
   *  says nothing about the candidate, so it is not one. */
  function temporaryCandidateFailure(err: unknown, failure: PreCommitFailure): boolean {
    return TEMPORARY_FAILURE_KINDS.has(failure.kind) && !isProviderNoFirstEventTimeout(err);
  }

  /** The provider refused the model, not this request: later requests of the run would
   *  be refused too, so the candidate is skipped for the rest of the run. */
  function candidateModelUnavailable(err: unknown, failure: PreCommitFailure): boolean {
    return failure.kind === 'request_rejected'
      && providerErrorFacts(err, false).codes.some((code) => MODEL_UNAVAILABLE_CODES.has(code.toLowerCase()));
  }

  function observeRequestRejection(cand: RotatingCandidate, err: unknown, failure: PreCommitFailure): void {
    if (failure.kind !== 'request_rejected') return;
    // Endpoint 404 alone is not proof that a saved model was removed.
    const missing = candidateModelUnavailable(err, failure);
    if (missing || ownHttpStatus(err) === 404) missingModelCandidates.add(modelKeyFor(cand));
    if (missing) cand.onModelNotFound?.();
  }

  async function tryRefreshAuthentication(
    cand: RotatingCandidate,
    failure: PreCommitFailure,
    attemptedProfiles: Set<string>,
  ): Promise<boolean> {
    const candidateId = cooldownIdFor(cand);
    if (
      failure.kind !== 'auth'
      || !cand.refreshCredential
      || attemptedProfiles.has(candidateId)
    ) return false;

    attemptedProfiles.add(candidateId);
    log.info('refreshing OAuth credential after pre-content auth failure', {
      profile_id: maskId(cand.profileId),
      provider_id: cand.providerId,
    });
    try {
      const refreshed = await cand.refreshCredential();
      log.info('OAuth credential refresh completed', {
        profile_id: maskId(cand.profileId),
        provider_id: cand.providerId,
        result: refreshed ? 'success' : 'unavailable',
      });
      return refreshed;
    } catch (err) {
      log.warn('OAuth credential refresh failed', {
        profile_id: maskId(cand.profileId),
        provider_id: cand.providerId,
        error_chars: err instanceof Error ? err.message.length : String(err).length,
      });
      return false;
    }
  }

  function retryAttemptsFor(params: CompletionParams): number {
    const agentAttempt = params.retryContext?.agentAttempt;
    return typeof agentAttempt === 'number' && Number.isFinite(agentAttempt) && agentAttempt > 0
      ? 0
      : networkRetryAttempts;
  }

  function normalEmptyRetriesFor(params: CompletionParams): number {
    const agentAttempt = params.retryContext?.agentAttempt;
    return typeof agentAttempt === 'number' && Number.isFinite(agentAttempt) && agentAttempt > 0
      ? 0
      : normalEmptyRetryAttempts;
  }

  function emptyKindForTermination(category: ProviderTerminationCategory | undefined): ProviderEmptyKind {
    if (category === 'normal') return 'normal_end_empty';
    if (category === 'safety') return 'safety_filtered_empty';
    return 'unknown_empty';
  }

  /** complete()'s counterpart of `normal_end_empty`: the provider ended the
   *  turn normally with neither visible text nor a tool call. Thinking-only
   *  content counts as empty — the reflection loop, the main complete()
   *  caller, reads text blocks only. A truncated reply is not "empty". */
  function isNormalEmptyCompletion(result: CompletionResult): boolean {
    if (result.stopReason === 'max_tokens') return false;
    return !result.content.some((block) => (
      block.type === 'tool_use'
      || (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
    ));
  }

  type EmptyObservation = {
    kind: ProviderEmptyKind;
    terminalEventSeen: boolean;
    terminationCategory?: ProviderTerminationCategory;
    usage?: Partial<Usage>;
  };

  async function streamOne(cand: RotatingCandidate, params: CompletionParams, observeUsage?: (usage: Partial<Usage>) => void): Promise<{
    iterator: AsyncIterator<StreamEvent>;
    buffered: StreamEvent[];
    cleanup: () => void;
    dispose: () => void;
    imageProjection?: ProviderContextImageProjection;
    contextBudget?: ProviderContextBudget;
  } | { rotatable: true; err: unknown; failure: PreCommitFailure; empty?: EmptyObservation }
    | { rotatable: false; err: unknown; empty?: EmptyObservation }> {
    const parentSignal = (params as { signal?: AbortSignal }).signal;
    if (parentSignal?.aborted) {
      return { rotatable: false, err: abortError(parentSignal) };
    }

    let provider: LLMProvider;
    try {
      provider = await cand.build(observeUsage);
    } catch (err) {
      if (parentSignal?.aborted) {
        return { rotatable: false, err: abortError(parentSignal) };
      }
      // Build-time failure can be a bad credential or a transient provider
      // client init/network failure; rotate only for classified cases.
      const failure = classifyPreCommitFailure(err);
      if (failure) return { rotatable: true, err, failure };
      return { rotatable: false, err };
    }

    if (parentSignal?.aborted) {
      return { rotatable: false, err: abortError(parentSignal) };
    }

    const providerController = new AbortController();
    let timedOutError: ProviderNoFirstEventTimeoutError | null = null;
    let parentAbortError: Error | null = null;
    let rejectGate: (err: Error) => void = () => {};
    const preCommitGate = new Promise<never>((_resolve, reject) => { rejectGate = reject; });
    const onParentAbort = () => {
      parentAbortError = parentSignal?.reason instanceof Error
        ? parentSignal.reason
        : Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' });
      rejectGate(parentAbortError);
      providerController.abort(parentAbortError);
    };
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    const requestFirstEventTimeoutMs = perCallFirstEventTimeoutMs(params) ?? firstEventTimeoutMs;
    let firstEventTimer: NodeJS.Timeout | null = setTimeout(() => {
      timedOutError = new ProviderNoFirstEventTimeoutError(cand.providerId, requestFirstEventTimeoutMs);
      rejectGate(timedOutError);
      providerController.abort(timedOutError);
    }, requestFirstEventTimeoutMs);

    const clearFirstEventTimer = () => {
      if (!firstEventTimer) return;
      clearTimeout(firstEventTimer);
      firstEventTimer = null;
    };

    let iterator: AsyncIterator<StreamEvent> | null = null;
    const cleanup = () => {
      clearFirstEventTimer();
      parentSignal?.removeEventListener('abort', onParentAbort);
    };
    const disposeStream = () => {
      cleanup();
      if (!providerController.signal.aborted) providerController.abort();
      try {
        const returned = iterator?.return?.();
        if (returned && typeof (returned as Promise<unknown>).catch === 'function') {
          void (returned as Promise<unknown>).catch(() => {});
        }
      } catch { /* best-effort disposal */ }
    };

    const imageProjection = candidateImageProjection(cand);
    const contextBudget = budgetFor(cand);
    try {
      const iter = provider.stream(withSwitchNote(cand, paramsFor(cand, { ...params, signal: providerController.signal }, true, imageProjection)));
      iterator = (iter as AsyncIterable<StreamEvent>)[Symbol.asyncIterator]();
    } catch (err) {
      disposeStream();
      if (parentSignal?.aborted) {
        return { rotatable: false, err: abortError(parentSignal) };
      }
      const failure = classifyPreCommitFailure(err);
      if (failure) return { rotatable: true, err, failure };
      return { rotatable: false, err };
    }
    const buffered: StreamEvent[] = [];

    // Drain past pure-preamble events. Keep only a bounded prefix for the
    // caller and periodically yield to the timer queue so even a provider that
    // emits preamble synchronously forever cannot starve the deadline.
    const PREAMBLE_MAX = 8;
    let preambleCount = 0;
    while (true) {
      let step: IteratorResult<StreamEvent>;
      try {
        step = await Promise.race([iterator.next(), preCommitGate]);
        if (timedOutError) throw timedOutError;
        if (parentAbortError) throw parentAbortError;
      } catch (err) {
        const surfacedError = timedOutError || parentAbortError || err;
        disposeStream();
        if (parentAbortError || parentSignal?.aborted) return { rotatable: false, err: surfacedError };
        const failure = classifyPreCommitFailure(surfacedError);
        if (failure) return { rotatable: true, err: surfacedError, failure };
        return { rotatable: false, err: surfacedError };
      }
      if (step.done) {
        // No terminal event means the transport ended early. This is distinct
        // from a provider explicitly ending with an empty assistant message
        // and can use the ordinary transport retry/fallback path.
        disposeStream();
        const err = new ProviderEmptyResponseError(cand.providerId, 'transport_empty');
        const failure = classifyPreCommitFailure(err);
        if (failure) {
          return {
            rotatable: true,
            err,
            failure,
            empty: { kind: 'transport_empty', terminalEventSeen: false },
          };
        }
        return {
          rotatable: false,
          err,
          empty: { kind: 'transport_empty', terminalEventSeen: false },
        };
      }
      const ev = step.value as StreamEvent;
      const type = (ev as any)?.type;

      // In-band error event — classify like a thrown error.
      if (type === 'error') {
        const err = (ev as any).error ?? new Error(String((ev as any).text ?? 'unknown stream error'));
        disposeStream();
        const failure = classifyPreCommitFailure(err);
        if (failure) return { rotatable: true, err, failure };
        return { rotatable: false, err };
      }

      // Preamble → buffer and keep draining.
      if (PREAMBLE_TYPES.has(type)) {
        preambleCount += 1;
        if (buffered.length < PREAMBLE_MAX) buffered.push(ev);
        if (preambleCount % PREAMBLE_MAX === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        continue;
      }

      // Empty text deltas are transport noise, not usable output. Keep waiting
      // for actual text/tool content or a terminal event.
      if (type === 'text_delta' && !String((ev as any).text ?? '').trim()) {
        preambleCount += 1;
        if (buffered.length < PREAMBLE_MAX) buffered.push(ev);
        if (preambleCount % PREAMBLE_MAX === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        continue;
      }

      if (type === 'message_end') {
        const content = Array.isArray((ev as any).content) ? (ev as any).content : [];
        const hasUsableContent = content.some((item: any) => {
          if (!item || typeof item !== 'object') return false;
          if (item.type === 'text') return !!String(item.text ?? '').trim();
          return item.type === 'tool_use';
        });
        if (!hasUsableContent && (ev as Extract<StreamEvent, { type: 'message_end' }>).stopReason !== 'max_tokens') {
          disposeStream();
          const category = (ev as Extract<StreamEvent, { type: 'message_end' }>)
            .providerTermination?.category;
          const kind = emptyKindForTermination(category);
          return {
            rotatable: false,
            err: new ProviderEmptyResponseError(cand.providerId, kind),
            empty: {
              kind,
              terminalEventSeen: true,
              terminationCategory: category ?? 'unknown',
              ...((ev as Extract<StreamEvent, { type: 'message_end' }>).usage
                ? { usage: (ev as Extract<StreamEvent, { type: 'message_end' }>).usage }
                : {}),
            },
          };
        }
      }

      // First real content event — commit.
      buffered.push(ev);
      clearFirstEventTimer();
      return { iterator, buffered, cleanup, dispose: disposeStream, imageProjection, contextBudget };
    }
  }

  async function* streamCandidateSummary(cand: RotatingCandidate, index: number, params: CompletionParams): AsyncIterable<StreamEvent> {
    const attempt = await streamOne(cand, params, usageObserver(++requestRounds, index + 1, 1));
    if ('rotatable' in attempt) {
      // Preserve the provider's wait without pinning or retrying the main request.
      observeProviderWait(cand, attempt.err, false);
      if (attempt.empty?.usage) {
        yield { type: 'provider_empty', kind: attempt.empty.kind, providerId: cand.providerId,
          candidateIndex: index + 1, candidateCount: candidates.length, terminalEventSeen: attempt.empty.terminalEventSeen,
          usage: attempt.empty.usage };
      }
      throw attempt.err;
    }
    let finished = false;
    try {
      yield* attempt.buffered;
      while (true) {
        const next = await attempt.iterator.next();
        if (next.done) {
          finished = true;
          return;
        }
        if (next.value.type === 'error') observeProviderWait(cand, next.value.error, true);
        yield next.value;
      }
    } catch (error) {
      observeProviderWait(cand, error, true);
      throw error;
    } finally {
      if (finished) attempt.cleanup();
      else attempt.dispose();
    }
  }

  return {
    id: providerId,
    name: providerId.charAt(0).toUpperCase() + providerId.slice(1),

    contextBudgetModel: () => budgetCandidate()?.modelId,
    contextImageProjection: phase => phase === 'served' ? servedImageProjection : candidateImageProjection(nextCandidate()),
    contextBudget: (phase = 'next') => {
      if (phase !== 'image') return phase === 'served' ? servedBudget : budgetFor(budgetCandidate());
      // Only defer an image when even the widest eligible image route cannot
      // fit it. An unknown window is not evidence of insufficient capacity.
      let widest: ProviderContextBudget | undefined;
      const imageRoutes: ProviderContextBudget[] = [];
      for (const candidate of recoveryCandidate ? [recoveryCandidate] : candidates) {
        if (isUnavailable(candidate) || candidate.maxInputImages === 0
          || candidate.imageSupport?.unsupported === true || modelContextWindowBelowMinimum(candidate.contextWindow)) continue;
        const budget = budgetFor(candidate);
        if (!budget) return undefined;
        imageRoutes.push(budget);
        if (!widest || budget.contextWindow - budget.maxOutputTokens > widest.contextWindow - widest.maxOutputTokens) {
          widest = budget;
        }
      }
      return widest && { ...widest, imageRoutes };
    },

    async complete(params: CompletionParams): Promise<CompletionResult> {
      if (config.requireImageInput && !params.messages.some(message => messageImageCount(message) > 0)) {
        throw new ProviderCandidatesUnavailableError(true);
      }
      if (terminalRateLimit) throw terminalRateLimit;
      let lastErr: unknown = new ProviderCandidatesUnavailableError(config.requireImageInput);
      let lastCand: RotatingCandidate | null = null;
      let lastFailure: PreCommitFailure | null = null;
      let exhaustedNetwork = false;
      const retryAttempts = retryAttemptsFor(params);
      // Like stream(), retry normal empty output on the same model, then fail.
      // Auxiliary callers own recovery; empty output must not trigger rotation.
      const allowedNormalEmptyRetries = normalEmptyRetriesFor(params);
      let normalEmptyRetry = 0;
      // Deferred network latch — same contract as stream(); see the comment
      // there for why promotion only happens after a later candidate succeeds.
      const networkFailedThisCall = new Set<string>();
      // Candidates with a temporary failure in this call; see outlivedCandidates.
      const failedThisCall = new Set<string>();
      const authRefreshAttempted = new Set<string>();
      reportCandidates();
      throwIfAborted(params.signal);
      throwIfRateLimitExhausted();
      const requestRound = ++requestRounds;
      let requestAttempt = 0;
      const { admitted, capacityError } = await admitCandidates(params, requestRound);
      if (capacityError && admitted.size === 0) throw capacityError;
      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        if ((recoveryCandidate && cand !== recoveryCandidate) || isUnavailable(cand) || !admitted.has(cand)) continue;
        lastCand = cand;
        const probe = isCooldownProbe(cand);
        const candidateRetries = probe || outlivedCandidates.has(modelKeyFor(cand)) ? 0 : retryAttempts;

        let networkRetry = 0;
        while (true) {
          if (params.signal?.aborted) {
            throw abortError(params.signal);
          }
          const attemptStartedAt = performance.now();
          try {
            throwIfAborted((params as { signal?: AbortSignal }).signal);
            const provider = await cand.build(usageObserver(requestRound, i + 1, ++requestAttempt));
            throwIfAborted((params as { signal?: AbortSignal }).signal);
            const imageProjection = candidateImageProjection(cand);
            const contextBudget = budgetFor(cand);
            const result = await provider.complete(withSwitchNote(cand, paramsFor(cand, { ...params,
              requestMetadata: admitted.get(cand)!.requestMetadata }, true, imageProjection)));
            throwIfAborted((params as { signal?: AbortSignal }).signal);
            if (isNormalEmptyCompletion(result)) {
              if (!probe && normalEmptyRetry < allowedNormalEmptyRetries) {
                normalEmptyRetry += 1;
                log.warn('complete retrying normal terminal empty response', {
                  profile_id: maskId(cand.profileId),
                  attempt: normalEmptyRetry,
                  max_attempts: allowedNormalEmptyRetries,
                });
                continue;
              }
              throw new ProviderEmptyResponseError(cand.providerId, 'normal_end_empty');
            }
            config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
            servedBudget = contextBudget;
            servedImageProjection = imageProjection;
            if (probe) passedCooldownProbes.add(cooldownIdFor(cand));
            config.onSuccess?.(cand.profileId, cand);
            for (const id of networkFailedThisCall) unreachableModels.add(id);
            recordOutlived(failedThisCall, cand);
            return result;
          } catch (err) {
            const signal = (params as { signal?: AbortSignal }).signal;
            if (signal?.aborted) {
              config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
              throw abortError(signal);
            }
            observeFailure(cand, params, err);
            lastErr = err;
            if (lacksRequiredImages(cand)) break;
            const failure = err instanceof ProviderEmptyResponseError && err.kind === 'normal_end_empty'
              ? null : classifyPreCommitFailure(err);
            if (!failure) {
              // Non-rotatable → this candidate owns the visible error.
              config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
              throw err;
            }
            lastFailure = failure;

            if (!probe && await tryRefreshAuthentication(cand, failure, authRefreshAttempted)) {
              continue;
            }

            const attemptMs = performance.now() - attemptStartedAt;
            const retryLimit = retryLimitForFailure(i, candidateRetries, failure, attemptMs, err);
            if (networkRetry < retryLimit) {
              networkRetry += 1;
              log.warn('complete retrying current candidate', {
                profile_id: maskId(cand.profileId),
                kind: failure.kind,
                attempt: networkRetry,
                max_attempts: retryLimit,
              });
              await sleep(networkRetryDelayMs(networkRetry, cand, failure, err), (params as { signal?: AbortSignal }).signal);
              continue;
            }

            if (failure.cooldownKind && failure.cooldownKind !== 'network') {
              markUnavailable(cand, failure.cooldownKind, err);
            } else if (failure.kind === 'network') {
              networkFailedThisCall.add(modelKeyFor(cand));
            } else if (failure.kind === 'request_rejected') {
              observeRequestRejection(cand, err, failure);
            }
            if (temporaryCandidateFailure(err, failure)) failedThisCall.add(modelKeyFor(cand));
            exhaustedNetwork = !failure.cooldownKind || failure.kind === 'network';
            log.warn('complete trying next candidate', {
              profile_id: maskId(cand.profileId),
              kind: failure.kind,
              ...(attemptMs >= SLOW_FAILURE_NO_RETRY_MS ? { slow_failure: true } : {}),
              ...(candidateRetries < retryAttempts ? { tried_once: true } : {}),
              candidate_index: i + 1,
              candidate_count: candidates.length,
            });
            break;
          }
        }
      }
      // Exhausted: surface the last candidate's failure as the call's owner.
      if (lastCand) config.onCandidateChosen?.({ profileId: lastCand.profileId, providerId: lastCand.providerId, modelId: lastCand.modelId });
      if (exhaustedNetwork) throw exhaustedNetworkError(lastErr, lastCand, lastFailure);
      if (lastFailure) {
        const error = exhaustedCredentialError(lastErr, lastFailure);
        if (lastFailure.kind === 'rate_limit' && candidates.every(isUnavailable)) exhaustedRateLimitError = error;
        throw error;
      }
      throw lastErr;
    },

    async *stream(params: CompletionParams): AsyncIterable<StreamEvent> {
      if (config.requireImageInput && !params.messages.some(message => messageImageCount(message) > 0)) {
        throw new ProviderCandidatesUnavailableError(true);
      }
      if (terminalRateLimit) throw terminalRateLimit;
      let lastErr: unknown = new ProviderCandidatesUnavailableError(config.requireImageInput);
      let lastCand: RotatingCandidate | null = null;
      let lastFailure: PreCommitFailure | null = null;
      let exhaustedNetwork = false;
      const retryAttempts = retryAttemptsFor(params);
      const allowedNormalEmptyRetries = normalEmptyRetriesFor(params);
      // Candidates whose network-class failure exhausted the same-candidate
      // retry budget in THIS call. Promoted into `unreachableModels` only at
      // the commit point — a later candidate working is the proof the failure
      // was candidate-specific rather than a machine-local outage. An
      // exhausted sweep latches nothing: compaction shares this instance and
      // swallows the terminal error, so a full-network blip must leave the
      // next call free to retry every candidate.
      const networkFailedThisCall = new Set<string>();
      // Candidates with a temporary failure in this call; see outlivedCandidates.
      const failedThisCall = new Set<string>();
      const authRefreshAttempted = new Set<string>();
      reportCandidates();
      throwIfAborted(params.signal);
      throwIfRateLimitExhausted();
      const requestRound = ++requestRounds;
      let requestAttempt = 0;
      const { admitted, skipped: capacitySkipped, capacityError, recoverable, maxSummary } = await admitCandidates(params, requestRound);
      if (capacityError && admitted.size === 0) lastErr = capacityError;
      for (const entry of capacitySkipped) {
        if (!lacksRequiredImages(entry)) noteSwitchReason(entry, 'too_long');
      }

      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        if ((recoveryCandidate && cand !== recoveryCandidate) || isUnavailable(cand)) continue;
        const capacity = recoverable.get(cand);
        const draft = capacity && !recoveryCandidate && params.recoverCandidateContext
          ? yield* params.recoverCandidateContext({ main: capacity.main, summary: capacity.summary, maxSummary,
              imagePolicy: cand.imageInputPolicy, imageProjection: candidateImageProjection(cand),
              estimatedInputTokens: Number(capacity.diagnostics.estimated_input_tokens) }, {
              stream: summaryParams => streamCandidateSummary(cand, i, summaryParams),
            }) : undefined;
        throwIfAborted(params.signal);
        const original = admitted.get(cand);
        let selected: CompletionParams | undefined = original && { ...params, requestMetadata: original.requestMetadata };
        if (draft && capacity && !isUnavailable(cand)) {
          const reduced = { ...params, messages: draft.messages, requestTokenEstimate: undefined };
          const projected = paramsFor(cand, reduced, false);
          const input = projected.messages === reduced.messages ? draft.inputTokens
            : (await import('#core-agent')).estimateCompletionRequestInputTokens(projected, cand.imageInputPolicy);
          if (input <= capacity.main) {
            selected = { ...reduced, requestMetadata: { ...params.requestMetadata,
              contextBudgetDiagnostics: { ...capacity.diagnostics, estimated_input_tokens: input, estimate_source: 'estimated' } } };
          }
        }
        if (!selected || isUnavailable(cand)) continue;
        lastCand = cand;
        const probe = isCooldownProbe(cand);
        const candidateRetries = probe || outlivedCandidates.has(modelKeyFor(cand)) ? 0 : retryAttempts;
        let attempt: Awaited<ReturnType<typeof streamOne>> | null = null;
        let networkRetry = 0;
        let normalEmptyRetry = 0;
        let normalEmptyRecoveryActive = false;

        let attemptMs = 0;
        while (true) {
          const attemptStartedAt = performance.now();
          attempt = await streamOne(cand, selected, usageObserver(requestRound, i + 1, ++requestAttempt));
          attemptMs = performance.now() - attemptStartedAt;

          if (!('rotatable' in attempt)) break;
          if (recoveryCandidate === cand) {
            // A recovery that fails before its first delta still belongs to
            // the same committed call, never the normal fallback sweep.
            observeFailure(cand, params, attempt.err, true);
            throw attempt.err;
          }
          if (config.requireImageInput) {
            observeFailure(cand, params, attempt.err);
            if (lacksRequiredImages(cand)) break;
          }

          if (attempt.empty) {
            yield {
              type: 'provider_empty',
              kind: attempt.empty.kind,
              providerId: cand.providerId,
              candidateIndex: i + 1,
              candidateCount: candidates.length,
              terminalEventSeen: attempt.empty.terminalEventSeen,
              ...(attempt.empty.terminationCategory
                ? { terminationCategory: attempt.empty.terminationCategory }
                : {}),
              ...(attempt.empty.usage ? { usage: attempt.empty.usage } : {}),
            };

            if (attempt.empty.kind === 'normal_end_empty') {
              lastErr = attempt.err;
              if (!probe && normalEmptyRetry < allowedNormalEmptyRetries) {
                normalEmptyRetry += 1;
                normalEmptyRecoveryActive = true;
                log.warn('stream retrying normal terminal empty response', {
                  profile_id: maskId(cand.profileId),
                  attempt: normalEmptyRetry,
                  max_attempts: allowedNormalEmptyRetries,
                });
                yield {
                  type: 'retry', silent: true,
                  attempt: normalEmptyRetry,
                  reason: 'empty response after normal provider termination',
                };
                continue;
              }
              break;
            }

            if (attempt.empty.kind === 'safety_filtered_empty'
              || attempt.empty.kind === 'unknown_empty') {
              lastErr = attempt.err;
              break;
            }
          }

          if (!attempt.rotatable) break;

          lastErr = attempt.err;

          // Once recovery was triggered by a normal terminal empty response,
          // the exactly-one follow-up request stays on this model. A rate
          // limit still advances to the next configured candidate; other
          // failures cannot consume transport retry or fallback budgets.
          if (normalEmptyRecoveryActive && attempt.failure.kind !== 'rate_limit') break;

          const failure = attempt.failure;
          lastFailure = failure;
          if (!probe && await tryRefreshAuthentication(cand, failure, authRefreshAttempted)) {
            continue;
          }
          const retryLimit = retryLimitForFailure(i, candidateRetries, failure, attemptMs, attempt.err);
          if (networkRetry < retryLimit) {
            networkRetry += 1;
            const reason = formatKeyFailure(attempt.err);
            log.warn('stream retrying current candidate', {
              profile_id: maskId(cand.profileId),
              kind: failure.kind,
              attempt: networkRetry,
              max_attempts: retryLimit,
            });
            const { status } = providerErrorFacts(attempt.err, false);
            yield { type: 'retry', silent: true, attempt: networkRetry, reason,
              ...(status !== undefined ? { httpStatus: status,
                model: providerModelLabel(cand.providerId, cand.modelId, cand.profileId), providerId: cand.providerId } : {}) };
            await sleep(networkRetryDelayMs(networkRetry, cand, failure, attempt.err), (params as { signal?: AbortSignal }).signal);
            continue;
          }

          break;
        }

        if (!attempt) continue;

        if ('rotatable' in attempt) {
          observeFailure(cand, params, attempt.err);
          lastErr = attempt.err;
          if (lacksRequiredImages(cand)) continue;
          if (!attempt.rotatable || (normalEmptyRecoveryActive && attempt.failure.kind !== 'rate_limit')) {
            // Non-rotatable failure before any content event → this
            // candidate is what the user sees in the surfaced error.
            config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
            throw attempt.err;
          }
          const failure = attempt.failure;
          noteSwitchReason(cand, isProviderNoFirstEventTimeout(attempt.err) ? 'timeout'
            : candidateModelUnavailable(attempt.err, failure) ? 'model_missing' : failure.kind);
          if (failure.cooldownKind && failure.cooldownKind !== 'network') {
            markUnavailable(cand, failure.cooldownKind, attempt.err);
          }
          const { status: upstreamStatus } = providerErrorFacts(attempt.err, false);
          const fallbackCandidate = candidates
            .slice(i + 1)
            .find((candidate) => admitted.has(candidate) && !isUnavailable(candidate));
          const hasFallback = !!fallbackCandidate;
          let announced = false;
          if (failure.cooldownKind && failure.cooldownKind !== 'network') {
            if (fallbackCandidate && (failure.kind === 'auth' || failure.kind === 'balance')) {
              yield fallbackNotice(failure.kind, cand, i, fallbackCandidate, upstreamStatus);
              announced = true;
            }
          } else if (isProviderNoFirstEventTimeout(attempt.err) && hasFallback) {
            if (perCallFirstEventTimeoutMs(params) === undefined) unreachableModels.add(modelKeyFor(cand));
            yield {
              type: 'provider_fallback',
              reason: 'no_first_event_timeout',
              providerId: cand.providerId,
              candidateIndex: i + 1,
              candidateCount: candidates.length,
            };
          } else if (isProviderNoFirstEventTimeout(attempt.err)) {
            if (perCallFirstEventTimeoutMs(params) === undefined) unreachableModels.add(modelKeyFor(cand));
          } else if (failure.kind === 'network') {
            networkFailedThisCall.add(modelKeyFor(cand));
          } else if (failure.kind === 'request_rejected') {
            observeRequestRejection(cand, attempt.err, failure);
          }
          if (!announced && fallbackCandidate && probe && upstreamStatus !== undefined) {
            yield fallbackNotice(failure.kind === 'permission' || failure.kind === 'rate_limit' ? failure.kind : 'unavailable',
              cand, i, fallbackCandidate, upstreamStatus);
          }
          if (temporaryCandidateFailure(attempt.err, failure)) failedThisCall.add(modelKeyFor(cand));
          exhaustedNetwork = !failure.cooldownKind || failure.kind === 'network';
          log.warn('stream trying next candidate', {
            profile_id: maskId(cand.profileId),
            kind: failure.kind,
            ...(attemptMs >= SLOW_FAILURE_NO_RETRY_MS ? { slow_failure: true } : {}),
            ...(candidateRetries < retryAttempts ? { tried_once: true } : {}),
            candidate_index: i + 1,
            candidate_count: candidates.length,
          });
          continue;
        }

        // Drained past preamble without hitting an error → commit to
        // this candidate. From here on, failures propagate to caller
        // unchanged (rotation would mean corrupting visible stream).
        const { iterator, buffered, cleanup, dispose } = attempt;
        let streamFinished = false;
        try {
          if (draft && selected.messages === draft.messages) yield await draft.commit();
          config.onCandidateChosen?.({ profileId: cand.profileId, providerId: cand.providerId, modelId: cand.modelId });
          servedBudget = attempt.contextBudget;
          servedImageProjection = attempt.imageProjection;
          if (probe) passedCooldownProbes.add(cooldownIdFor(cand));
          config.onSuccess?.(cand.profileId, cand);
          // This candidate works, so the network failures collected above were
          // candidate-specific: keep those candidates out of the remaining
          // model rounds of this run. Deliberately no markCooldown — the next
          // run starts from the full candidate list again.
          for (const id of networkFailedThisCall) unreachableModels.add(id);
          recordOutlived(failedThisCall, cand);

          // W4-2: the committed candidate is text-only, so paramsFor stripped
          // every attached image. Say so — the visible alternative is the model
          // "admitting" it cannot see, which sampled users debugged as their
          // own mistake.
          if ((cand.imageSupport?.unsupported || cand.maxInputImages === 0) && !imagesOmittedAnnounced) {
            const omitted = params.messages.reduce(
              (sum, message) => sum + messageImageCount(message),
              0,
            );
            if (omitted > 0) {
              imagesOmittedAnnounced = true;
              yield { type: 'images_omitted', count: omitted, providerId: cand.providerId } as StreamEvent;
            }
          }

          for (const ev of buffered) yield ev;

          while (true) {
            const { value, done } = await iterator.next();
            if (done) {
              streamFinished = true;
              recoveryCandidate = undefined;
              return;
            }
            if (value?.type === 'error') observeFailure(cand, params, value.error, true);
            if (value) yield value;
          }
        } catch (err) {
          // Post-commit failure: surface upward, no rotation.
          observeFailure(cand, params, err, true);
          throw err;
        } finally {
          // Consumer exit must release this upstream request; natural
          // exhaustion retains its original completion disposition.
          if (streamFinished) cleanup();
          else dispose();
        }
      }

      // Exhausted all candidates — surface the last one as the owner of
      // the visible failure, then throw whatever it gave us.
      if (lastCand) config.onCandidateChosen?.({ profileId: lastCand.profileId, providerId: lastCand.providerId, modelId: lastCand.modelId });
      if (isProviderNoFirstEventTimeout(lastErr)) throw lastErr;
      if (exhaustedNetwork) throw exhaustedNetworkError(lastErr, lastCand, lastFailure);
      if (lastFailure) {
        const error = exhaustedCredentialError(lastErr, lastFailure);
        if (lastFailure.kind === 'rate_limit' && candidates.every(isUnavailable)) exhaustedRateLimitError = error;
        throw error;
      }
      throw lastErr;
    },

    async validateAuth(): Promise<boolean> {
      for (const cand of candidates) {
        try {
          const provider = await cand.build();
          if (await provider.validateAuth()) return true;
        } catch { /* try next */ }
      }
      return false;
    },
  };
}
