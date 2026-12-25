import { formatUserVisibleModelError } from '../model/core-agent/user-visible-errors';
/**
 * Auth — LLM provider credentials + ordered (provider, model, credential)
 * priority list.
 *
 * Data model (v3)
 * ───────────────
 * Two layers of storage, both under `data/config/`:
 *
 *   auth-profiles.json   ← credentials + priority list:
 *     {
 *       version: 4,
 *       profiles: { "<provider>:<label>": { type, ...credential, ...meta } },
 *       entries:  [ { entryId, provider, model, profileId, lastUsed, createdAt } ],
 *       searchProfiles: [ { id, provider, apiKey, label, createdAt, extras? } ],   // v4+
 *       imageProfiles:  [ { id, provider, apiKey, label, createdAt } ],             // v4+
 *       videoProfiles:  [ { id, provider, model, apiKey, label, createdAt } ]       // v4+
 *     }
 *     The file body is encrypted through `util/local-secret-store`: Hosted Orkas writes
 *     `ORKLSEC1:`, while the open-source build falls back to the open backend. The read path accepts
 *     the previous whole-file `crypto-vault` payload and plaintext JSON as one-shot migration
 *     inputs, then rewrites with the preferred backend.
 *
 * Forward/backward compat:
 *   - v3 readers see v4 files: `searchProfiles` / `imageProfiles` / `videoProfiles` are
 *     unknown fields and ignored harmlessly.
 *   - v4 readers see v3 files: missing fields default to `[]`.
 *   No destructive migration needed.
 *
 * Entries list = user-controlled priority order.
 *   - First entry is the default model for chat.
 *   - Fallback order follows display order (drag to reorder).
 *   - Multiple entries with the same (provider, model) form an implicit
 *     rotation pool: when picking, pick the oldest-used one in that group
 *     so requests spread across API keys.
 *
 * Pick algorithm (pickChatEntry / pickChatEntryGroup)
 *   1. Walk entries top-to-bottom.
 *   2. Preserve that priority even when adjacent entries share a model.
 *   3. For each candidate, check that its credential is usable:
 *        - api_key: key is present, profile not in cooldown
 *        - oauth: access token not expired, OR one refresh succeeds
 *      If unusable, try the next candidate in user order.
 *   4. Picking is read-only; request completion owns usage updates.
 *
 * Cooldown (`model/core-agent/profile-cooldown.ts`)
 *   A profile that fails with a key-specific error (401 / 403 / 429 / 402;
 *   see `model/core-agent/auth-error.ts::classifyKeyFailure`) is parked in
 *   an in-memory cooldown map for 10 minutes. `pickChatEntry` /
 *   `pickChatEntryGroup` skip cooled-down profiles; `addApiKey` and
 *   successful `testConnection` clear the cooldown so user intervention
 *   always wins over auto-cooldown.
 *
 * OAuth flow (startOAuth / pollOAuthFlow / submitOAuthInput / cancel)
 *   unchanged from v2; see below.
 */

import { normalizeAnthropicBaseUrl } from '../model/custom-model-url';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { shell } from 'electron';
import type { CompletionParams, LLMProvider, StreamEvent } from '#core-agent';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';

import { userAuthProfilesFile } from '../paths';
import { retryFileRead } from '../storage';
import { customThinkingProvider, directDeepSeekThinkingMap, isModelThinkingLevel, modelThinkingLevels, resolveCustomThinkingModel } from '../model/thinking-levels';
import { customThinkingWasRejected } from '../model/core-agent/custom-thinking-compatibility';
import { providerUserCacheKey } from '../model/core-agent/provider-cache-scope';
import * as localSecrets from '../util/local-secret-store';
import { MIN_NATIVE_MODEL_CONTEXT_WINDOW, modelContextWindowBelowMinimum } from '../util/model-context-window';
import { isBearerTokenHeaderSafe } from '../util/http-authorization';
import { safeExternalUserActionUrl } from '../util/window-security';
import { getActiveUserId, hasActiveUser } from './users';
import { DEFAULT_CUSTOM_CONTEXT_WINDOW } from '../model/core-agent/custom-model-window';
import {
  FEATURED_API_PROVIDERS,
  OAUTH_PROVIDERS,
  OAUTH_ALIAS_FOR,
  VISIBLE_PROVIDERS,
  EXTERNAL_API_PROVIDERS,
  isExternalApiProvider,
  configuredOpenAICompatibleProviders,
  getConfiguredOpenAICompatibleProvider,
  isVisibleProvider,
  curatedModelsFor,
  isSelectableModel,
  resolveConfiguredPiModel,
  resolveModelUpgrade,
  providerLabel,
  providerLabelKey,
  providerDocsUrl,
  providerSubscriptionNote,
  providerRecommended,
  providerUsesCustomOpenAIConfig,
  sortProviderIds,
  type CustomOpenAICompatibleRuntimeConfig,
} from '../model/provider_catalog';
import {
  assertModelProviderAllowed,
  isModelProviderAllowed,
} from '../model/provider_policy';
import { isCooledDown, getCooldown, modelCooldownId, clearCooldown, type CooldownEntry } from '../model/core-agent/profile-cooldown';
import { hasServerProviderModelList } from './client_config';
import { providerHttpErrorLabel, providerRejectionDetail } from '../model/core-agent/user-visible-errors';
import { providerErrorFacts } from '../../core-agent/src/shared/provider-error-facts';
import { createLogger } from '../logger';
import { t } from '../i18n';
import { logErrorSummary, sanitizeLogText } from '../util/log-redact';
import { sanitizeLogTextForUpload } from '../util/log-sanitize';
import {
  ORKAS_API_BASE_URL,
  ORKAS_API_DEFAULT_VOICE,
  ORKAS_API_LLM_MODELS,
  ORKAS_API_MAX_MODEL,
  ORKAS_API_IMAGE_MODEL,
  ORKAS_API_PROVIDER,
  ORKAS_API_TTS_MODEL,
  ORKAS_API_VIDEO_MODEL,
} from './orkas_api';

const log = createLogger('auth');

// ── core-agent lazy loader ───────────────────────────────────────────────
type CoreAgentModule = typeof import('#core-agent');
let _caPromise: Promise<CoreAgentModule> | null = null;
function ca(): Promise<CoreAgentModule> {
  if (!_caPromise) {
    _caPromise = (import('#core-agent') as Promise<CoreAgentModule>).catch((e) => {
      _caPromise = null; // allow retry on next call
      throw e;
    });
  }
  return _caPromise;
}

/** Lazy loader for pi-ai's provider-owned OAuth flows (anthropic, openai-codex, etc.).
 *  On first load we also register our custom providers (MiniMax Portal).
 *  Idempotent — pi-ai's registry is id-keyed. */
type PiOauthModule = typeof import('../../core-agent/src/auth/oauth-compat');
let _oauthPromise: Promise<PiOauthModule> | null = null;
function piOauth(): Promise<PiOauthModule> {
  if (!_oauthPromise) {
    _oauthPromise = (async () => {
      const mod = await import('../../core-agent/src/auth/oauth-compat');
      try {
        const { registerMinimaxOAuthProviders } = await import('./oauth-minimax');
        await registerMinimaxOAuthProviders();
      } catch (err) {
        // Don't swallow the failure: stash the message into both the log
        // and the cached module object so subsequent listProviders /
        // startOAuth calls can surface a clear "MiniMax registration
        // failed" hint, instead of the user only finding out via the
        // generic "does not support OAuth" error after clicking OAuth.
        const msg = (err as Error)?.message || String(err);
        log.warn('failed to register custom OAuth providers:', msg);
        _minimaxRegisterError = msg;
      }
      return mod;
    })();
  }
  return _oauthPromise;
}

/** Last MiniMax registration failure reason; used by startOAuth to
 *  surface a fallback hint to the user. */
let _minimaxRegisterError: string | null = null;

// ── File paths ───────────────────────────────────────────────────────────
function profilesFile(): string { return userAuthProfilesFile(getActiveUserId()); }

// Legacy compat for tests/callers that expect this shape.
export const FEATURED_PROVIDERS: readonly string[] =
  FEATURED_API_PROVIDERS.map((p) => p.id);

// ── Key masking ──────────────────────────────────────────────────────────
export function maskKey(key: unknown): string {
  if (!key || typeof key !== 'string') return '';
  const k = key.trim();
  if (k.length <= 8) return '*'.repeat(k.length);
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

// ── Types ────────────────────────────────────────────────────────────────

interface ApiKeyProfile {
  type: 'api_key';
  provider: string;
  label: string;
  key: string;
  /** Present only for the custom provider. */
  baseUrl?: string;
  protocol?: 'openai' | 'responses' | 'anthropic';
  contextWindow?: number;
  contextWindowPinned?: boolean;
  contextWindowDiscovered?: boolean;
  maxTokens?: number;
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  reasoningEffort?: 'low' | 'medium' | 'high';
  email?: string;
  createdAt: number;
  lastUsed: number;
}
interface OAuthProfile {
  type: 'oauth';
  provider: string;
  label: string;
  access: string;
  refresh: string;
  expires: number;
  email?: string;
  createdAt: number;
  lastUsed: number;
  [extra: string]: unknown;
}
type StoredProfile = ApiKeyProfile | OAuthProfile;

interface Entry {
  entryId: string;
  provider: string;
  model: string;
  profileId: string;
  lastUsed: number;
  createdAt: number;
}

/**
 * Search-tool API key (one row per stored credential, in priority order).
 * Independent from chat `entries` — search providers are addressed by
 * `provider` only (no model concept). The first usable row wins; rest are
 * fallbacks if the primary fails.
 */
export interface SearchProfile {
  id: string;
  provider: string;          // tavily / serper / brave-search / baidu-ai-search / ...
  apiKey: string;
  label: string;
  createdAt: number;
  /** Provider-specific extras (e.g. baidu requires app id alongside key). */
  extras?: Record<string, string>;
}

/**
 * Image-generation API key. Same shape as SearchProfile but lives in its
 * own array — a chat key for openai is NOT auto-reused for images and vice
 * versa, since users may want to bill them separately.
 */
export interface ImageProfile {
  id: string;
  provider: string;          // openai / google / doubao / ...
  /** Explicit image model selected in Settings. */
  model?: string;
  apiKey: string;
  label: string;
  createdAt: number;
}

/**
 * Video-generation API key. Kept separate from image/chat keys because video
 * providers expose video-specific model ids and billing.
 */
export interface VideoProfile {
  id: string;
  provider: string;          // doubao
  model: string;             // doubao-seedance-2-0-260128
  apiKey: string;
  label: string;
  createdAt: number;
  workspaceId?: string;
  region?: string;
  /** Omitted on historical profiles, which retain their original global route. */
  apiSite?: 'cn' | 'global';
}

/** BYO text-to-speech provider. Open-source builds only store user-owned keys:
 *  - OpenAI-compatible `/audio/speech`: `baseUrl`, `model`, bearer `apiKey`.
 *  - `doubao`: V3 X-Api-Key plus optional `resourceId` and speaker `voice`.
 *  `voice`/`format` are per-request defaults for downstream speech tools. */
export interface TtsProfile {
  id: string;
  provider: string;          // openai | doubao | elevenlabs | custom
  baseUrl: string;           // e.g. https://api.openai.com/v1
  model: string;             // OpenAI-compatible TTS model id ('' for doubao)
  apiKey: string;            // bearer key, or doubao V3 X-Api-Key
  resourceId?: string;       // doubao only: optional X-Api-Resource-Id override
  workspaceId?: string;      // Alibaba Cloud workspace, empty for default
  voice?: string;            // default voice id / voice_type
  format?: string;           // default response_format / encoding
  label: string;
  createdAt: number;
}

export interface OrkasApiCredential {
  key: string;
  keyId: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: number;
  ownerRef: string;
  updatedAt: number;
}

export interface OrkasApiCredentialStatus {
  configured: boolean;
  keyMasked: string;
  keyId: string;
  name: string;
  scopes: string[];
  expiresAt: number;
  updatedAt: number;
}

interface AgentModelSelection {
  entryId: string;
  model: string;
  /** Omitted when selecting a model, null when clearing its thinking preference. */
  thinkingLevel?: ModelThinkingLevel | null;
}

interface StoredAgentModel extends AgentModelSelection {
  /** Preferences for other providers while the agent has a manual binding. */
  otherThinking?: Record<string, ModelThinkingLevel | null>;
}

/** One per actor turn. Freeze the choice across host continuations without
 * changing the account's priority order or any auxiliary model requests. */
export interface AgentModelTurn {
  readonly userId: string;
  readonly agentId: string;
  selection?: AgentModelSelection | null;
  selectedName?: string;
  selectedThinkingLevel?: ModelThinkingLevel;
}

interface ProfilesFile {
  agentModels?: Record<string, StoredAgentModel>;
  /** v3 = chat profiles only. v4 adds BYO search / image / video / speech profiles. */
  version: number;
  profiles: Record<string, StoredProfile>;
  entries: Entry[];
  thinkingByProvider?: Record<string, ModelThinkingLevel>;
  searchProfiles?: SearchProfile[];
  imageProfiles?: ImageProfile[];
  videoProfiles?: VideoProfile[];
  ttsProfiles?: TtsProfile[];
  /** One user-owned Orkas credential shared by every public API feature. */
  orkasApiCredential?: OrkasApiCredential;
  /** One-time upgrade of the old two-model quick setup. Respect subsequent removals. */
  orkasApiMaxInitialized?: true;
}

// The shared credential is optional, so it remains wire-compatible with the v6 profiles file.
// Keeping the version stable avoids rewriting every existing installation solely to add an
// absent optional field; legacy Orkas rows are still promoted and rewritten on first read.
const PROFILES_FILE_VERSION = 6;
const AUTH_SECRET_NAMESPACE = 'auth.profiles';
const AUTH_SECRET_RECORD_ID = 'auth-profiles.json';

// ── Profiles store IO ────────────────────────────────────────────────────

function ensureAuthDir(d: string): void {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function authSecretContext(uid: string): localSecrets.LocalSecretContext {
  return {
    namespace: AUTH_SECRET_NAMESPACE,
    ownerId: uid,
    recordId: AUTH_SECRET_RECORD_ID,
  };
}

function decryptProfilesPayload(raw: string, localId: string): { json: string; needsRewrite: boolean } {
  if (!localSecrets.isEncryptedSecret(raw)) {
    return { json: raw, needsRewrite: true };
  }

  try {
    // The selected directory owns ordinary IO. Account metadata is not an
    // alternate-owner grant: it may be stale or misplaced. Legacy directory
    // ownership changes belong to users' explicit move/rekey transaction.
    const dec = localSecrets.decryptLocalSecretWithMeta(
      authSecretContext(localId), raw, { legacySeeds: [localId] },
    );
    return { json: dec.plaintext, needsRewrite: localSecrets.shouldRewriteLocalSecret(dec.kind) };
  } catch {
    throw new Error('auth-profiles decrypt failed');
  }
}

interface LoadProfilesOptions {
  throwOnInvalidExisting?: boolean;
  userId?: string;
  onFailure?: (phase: string) => void;
}

function emptyProfiles(): ProfilesFile {
  return {
    version: PROFILES_FILE_VERSION,
    profiles: {},
    entries: [],
    searchProfiles: [],
    imageProfiles: [],
    videoProfiles: [],
    ttsProfiles: [],
  };
}

function loadProfiles(opts: LoadProfilesOptions = {}): ProfilesFile {
  const uid = opts.userId ?? getActiveUserId();
  let failureCode = 'profiles_read_failed';
  try {
    const raw = fs.readFileSync(userAuthProfilesFile(uid), 'utf-8');
    // Decrypt current Hosted/Open fallback payloads, or the previous crypto-vault whole-file
    // format. Plain JSON is also accepted as a one-shot migration input.
    failureCode = 'profiles_decrypt_failed';
    const { json, needsRewrite } = decryptProfilesPayload(raw, uid);
    let shouldRewrite = needsRewrite;
    failureCode = 'profiles_json_invalid';
    const data = JSON.parse(json) as Partial<ProfilesFile>;
    failureCode = 'profiles_schema_invalid';
    if (data && typeof data === 'object' && !Array.isArray(data) && data.profiles && typeof data.profiles === 'object' && !Array.isArray(data.profiles)) {
      const profiles: Record<string, StoredProfile> = {};
      for (const [id, p] of Object.entries(data.profiles)) {
        const prof = p as any;
        if (!prof || typeof prof !== 'object' || !prof.provider || !prof.type) continue;
        const normalizedProfile = { ...prof };
        if (
          Number((data as any).version) < 6
          && normalizedProfile.provider === CUSTOM_MODEL_PROVIDER
          && normalizedProfile.type === 'api_key'
          && normalizedProfile.maxTokens === 8_192
        ) {
          delete normalizedProfile.maxTokens;
          shouldRewrite = true;
        }
        const label = prof.label || id.split(':').slice(1).join(':') || 'default';
        profiles[id] = {
          ...normalizedProfile,
          label,
          createdAt: typeof prof.createdAt === 'number' ? prof.createdAt : Date.now(),
          lastUsed: typeof prof.lastUsed === 'number' ? prof.lastUsed : 0,
        } as StoredProfile;
      }
      const entries: Entry[] = [];
      const thinkingByProvider: Record<string, ModelThinkingLevel> = Object.create(null);
      for (const [scope, level] of Object.entries(data.thinkingByProvider ?? {})) {
        if (isModelThinkingLevel(level)) thinkingByProvider[scope] = level;
      }
      const seenEntryKeys = new Set<string>();
      if (Array.isArray(data.entries)) {
        for (const e of data.entries as any[]) {
          if (!e || !e.entryId || !e.provider || !e.model || !e.profileId) continue;
          const provider = String(e.provider);
          const upgraded = resolveModelUpgrade(provider, String(e.model));
          if (upgraded.upgraded) {
            shouldRewrite = true;
            log.info('upgraded saved model entry', {
              provider,
              from: upgraded.previousModelId,
              to: upgraded.modelId,
            });
          }
          const entry: Entry = {
            entryId: String(e.entryId),
            provider,
            model: upgraded.modelId,
            profileId: String(e.profileId),
            lastUsed: typeof e.lastUsed === 'number' ? e.lastUsed : 0,
            createdAt: typeof e.createdAt === 'number' ? e.createdAt : Date.now(),
          };
          const key = `${entry.provider}::${entry.model}::${entry.profileId}`;
          if (seenEntryKeys.has(key)) {
            shouldRewrite = true;
            continue;
          }
          seenEntryKeys.add(key);
          entries.push(entry);
          if (e.thinking !== undefined) {
            shouldRewrite = true;
            const scope = entryThinkingScope(entry, profiles);
            if (scope && e.thinking?.model === String(e.model) && isModelThinkingLevel(e.thinking.level)) {
              thinkingByProvider[scope] ??= e.thinking.level;
            }
          }
        }
      }
      const searchProfiles = parseSearchProfilesArray((data as any).searchProfiles);
      const imageProfiles = parseImageProfilesArray((data as any).imageProfiles);
      const videoProfiles = parseVideoProfilesArray((data as any).videoProfiles);
      const ttsProfiles = parseTtsProfilesArray((data as any).ttsProfiles);
      let orkasApiCredential = parseOrkasApiCredential((data as any).orkasApiCredential);
      if (!orkasApiCredential) {
        const legacyKeys = new Set<string>();
        for (const profile of Object.values(profiles)) {
          if (profile.provider === ORKAS_API_PROVIDER && profile.type === 'api_key' && profile.key) {
            legacyKeys.add(profile.key);
          }
        }
        for (const profile of [...searchProfiles, ...imageProfiles, ...videoProfiles, ...ttsProfiles]) {
          if (profile.provider === ORKAS_API_PROVIDER && profile.apiKey) legacyKeys.add(profile.apiKey);
        }
        if (legacyKeys.size === 1) {
          const [key] = legacyKeys;
          orkasApiCredential = {
            key,
            keyId: '',
            name: '',
            prefix: maskKey(key),
            scopes: [],
            expiresAt: 0,
            ownerRef: '',
            updatedAt: Date.now(),
          };
          shouldRewrite = true;
        }
      }
      const store: ProfilesFile = {
        version: PROFILES_FILE_VERSION,
        ...(data.agentModels && typeof data.agentModels === 'object' && !Array.isArray(data.agentModels)
          ? { agentModels: Object.assign(Object.create(null), data.agentModels) } : {}),
        profiles,
        entries,
        ...(Object.keys(thinkingByProvider).length ? { thinkingByProvider } : {}),
        searchProfiles,
        imageProfiles,
        videoProfiles,
        ttsProfiles,
        ...(orkasApiCredential ? { orkasApiCredential } : {}),
        ...(data.orkasApiMaxInitialized === true ? { orkasApiMaxInitialized: true } : {}),
      };
      if (upgradeOrkasApiQuickSetup(store)) shouldRewrite = true;
      if (pruneAgentModels(store)) shouldRewrite = true;
      if (shouldRewrite || Number((data as any).version) !== PROFILES_FILE_VERSION) {
        try { saveProfiles(store, uid); }
        catch (err) {
          // Migration is best-effort: a valid parsed store remains usable when disk writes fail.
          log.warn('auth profiles migration rewrite failed; using parsed store', { error: logErrorSummary(err) });
        }
      }
      return store;
    }
    throw new Error('auth-profiles schema invalid');
  } catch (err) {
    const missing = failureCode === 'profiles_read_failed' && (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    if (!missing) {
      opts.onFailure?.(failureCode);
      if (!opts.onFailure) log.warn('failed to load profiles store', { error: logErrorSummary(err), phase: failureCode });
      if (opts.throwOnInvalidExisting) throw err;
    }
  }
  return emptyProfiles();
}

/**
 * Async model inventory/selection reads retry only the native read phase.
 * Each attempt performs the original read/decode/migration in one synchronous
 * turn, so a rewrite cannot publish a stale snapshot across a retry wait.
 * Strict mutation keeps its own contract.
 */
async function loadProfilesWithRetry(userId?: string): Promise<ProfilesFile> {
  if (!userId && !hasActiveUser()) return emptyProfiles();
  const owner = userId ?? getActiveUserId();
  let failurePhase = '';
  try {
    const store = await retryFileRead(() => {
      failurePhase = '';
      return loadProfiles({
        userId: owner,
        throwOnInvalidExisting: true,
        onFailure: phase => { failurePhase = phase; },
      });
    }, {
      beforeAttempt: () => assertActiveAuthOwner(owner),
      isReadFailure: () => failurePhase === 'profiles_read_failed',
    });
    assertActiveAuthOwner(owner);
    return store;
  } catch (error) {
    assertActiveAuthOwner(owner);
    log.warn('model configuration unavailable', { error: logErrorSummary(error), phase: failurePhase });
    throw Object.assign(new Error(t('errors.model_config_read_failed')), { code: 'MODEL_CONFIG_READ_FAILED' });
  }
}

function parseOrkasApiCredential(raw: unknown): OrkasApiCredential | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const key = typeof value.key === 'string' ? value.key.trim() : '';
  if (!key) return undefined;
  return {
    key,
    keyId: typeof value.keyId === 'string' ? value.keyId : '',
    name: typeof value.name === 'string' ? value.name : '',
    prefix: typeof value.prefix === 'string' && value.prefix ? value.prefix : maskKey(key),
    scopes: Array.isArray(value.scopes)
      ? value.scopes.filter((scope): scope is string => typeof scope === 'string')
      : [],
    expiresAt: typeof value.expiresAt === 'number' ? value.expiresAt : 0,
    ownerRef: typeof value.ownerRef === 'string' ? value.ownerRef : '',
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
  };
}

function parseSearchProfilesArray(arr: unknown): SearchProfile[] {
  if (!Array.isArray(arr)) return [];
  const out: SearchProfile[] = [];
  for (const raw of arr) {
    const p = raw as any;
    if (!p || typeof p !== 'object' || !p.id || !p.provider || !p.apiKey) continue;
    out.push({
      id: String(p.id),
      provider: String(p.provider),
      apiKey: String(p.apiKey),
      label: String(p.label || 'default'),
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
      extras: p.extras && typeof p.extras === 'object'
        ? Object.fromEntries(Object.entries(p.extras).map(([k, v]) => [String(k), String(v)]))
        : undefined,
    });
  }
  return out;
}

function parseImageProfilesArray(arr: unknown): ImageProfile[] {
  if (!Array.isArray(arr)) return [];
  const out: ImageProfile[] = [];
  for (const raw of arr) {
    const p = raw as any;
    if (!p || typeof p !== 'object' || !p.id || !p.provider || !p.apiKey) continue;
    out.push({
      id: String(p.id),
      provider: String(p.provider),
      ...(p.model ? { model: String(p.model) } : {}),
      apiKey: String(p.apiKey),
      label: String(p.label || 'default'),
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
    });
  }
  return out;
}

function parseVideoProfilesArray(arr: unknown): VideoProfile[] {
  if (!Array.isArray(arr)) return [];
  const out: VideoProfile[] = [];
  for (const raw of arr) {
    const p = raw as any;
    if (!p || typeof p !== 'object' || !p.id || !p.provider || !p.model || !p.apiKey) continue;
    out.push({
      id: String(p.id),
      provider: String(p.provider),
      model: String(p.model),
      apiKey: String(p.apiKey),
      label: String(p.label || 'default'),
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
      ...(typeof p.workspaceId === 'string' ? { workspaceId: p.workspaceId } : {}),
      ...(typeof p.region === 'string' ? { region: p.region } : {}),
      ...(p.apiSite === 'cn' || p.apiSite === 'global' ? { apiSite: p.apiSite } : {}),
    });
  }
  return out;
}

function parseTtsProfilesArray(arr: unknown): TtsProfile[] {
  if (!Array.isArray(arr)) return [];
  const out: TtsProfile[] = [];
  for (const raw of arr) {
    const p = raw as any;
    if (!p || typeof p !== 'object' || !p.id || !p.apiKey) continue;
    const provider = String(p.provider || 'custom');
    if (provider === 'orkas-voice') continue;
    if (provider !== 'doubao' && !p.baseUrl) continue;
    if (provider !== 'doubao' && !p.model) continue;
    out.push({
      id: String(p.id),
      provider,
      baseUrl: String(p.baseUrl || ''),
      model: String(p.model || ''),
      apiKey: String(p.apiKey),
      ...(p.resourceId ? { resourceId: String(p.resourceId) } : {}),
      ...(p.workspaceId ? { workspaceId: String(p.workspaceId) } : {}),
      ...(p.voice ? { voice: String(p.voice) } : {}),
      ...(p.format ? { format: String(p.format) } : {}),
      label: String(p.label || 'default'),
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
    });
  }
  return out;
}

// ── Search / Image / Video / TTS profiles store IO (low-level) ────────────
//
// These helpers expose the new top-level fields so feature modules
// (`features/search_auth.ts`, `features/image_auth.ts`, `features/video_auth.ts`,
// `features/tts_auth.ts`) can manage them
// without re-implementing the load/save round-trip. Live in auth.ts so
// the entire `auth-profiles.json` file has a single owner.

export function loadSearchProfiles(): SearchProfile[] {
  return loadProfiles().searchProfiles || [];
}

export function saveSearchProfiles(list: SearchProfile[]): void {
  const store = loadProfiles({ throwOnInvalidExisting: true });
  store.searchProfiles = [...list];
  saveProfiles(store);
}

export function loadImageProfiles(): ImageProfile[] {
  return loadProfiles().imageProfiles || [];
}

export function saveImageProfiles(list: ImageProfile[]): void {
  const store = loadProfiles({ throwOnInvalidExisting: true });
  store.imageProfiles = [...list];
  saveProfiles(store);
}

export function loadVideoProfiles(): VideoProfile[] {
  return loadProfiles().videoProfiles || [];
}

export function saveVideoProfiles(list: VideoProfile[]): void {
  const store = loadProfiles({ throwOnInvalidExisting: true });
  store.videoProfiles = [...list];
  saveProfiles(store);
}

export function loadTtsProfiles(): TtsProfile[] {
  return loadProfiles().ttsProfiles || [];
}

export function saveTtsProfiles(list: TtsProfile[]): void {
  const store = loadProfiles({ throwOnInvalidExisting: true });
  store.ttsProfiles = [...list];
  saveProfiles(store);
}

function nextOrkasServiceProfileId(prefix: 's' | 'img' | 'vid' | 'tts'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function updateOrAppendOrkasServiceProfile<T extends { provider: string; apiKey: string }>(
  list: T[],
  create: () => T,
  update: (profile: T) => T,
): T[] {
  let found = false;
  const updated = list.map((profile) => {
    if (profile.provider !== ORKAS_API_PROVIDER) return profile;
    found = true;
    return update(profile);
  });
  if (!found) updated.push(create());
  return updated;
}

function upgradeOrkasApiQuickSetup(store: ProfilesFile): boolean {
  if (store.orkasApiMaxInitialized || !store.orkasApiCredential?.key) return false;
  const rows = store.entries.filter(row => row.provider === ORKAS_API_PROVIDER);
  if (!rows.length) return false;
  store.orkasApiMaxInitialized = true;
  const { profileId } = rows[0];
  const profile = store.profiles[profileId];
  if (profile?.type === 'api_key' && profile.provider === ORKAS_API_PROVIDER
    && profile.key === store.orkasApiCredential.key && rows.length === 2
    && rows.every(row => row.profileId === profileId)
    && rows.some(row => row.model === 'orkas-llm-1.5')
    && rows.some(row => row.model === 'orkas-llm-1.5-pro')) {
    // Append only. The active public catalog still controls selection and rotation.
    store.entries.push({ entryId: nextEntryId(), provider: ORKAS_API_PROVIDER,
      model: ORKAS_API_MAX_MODEL, profileId, lastUsed: 0, createdAt: Date.now() });
  }
  return true;
}

/** Configure every public Orkas API surface using the same user-supplied key.
 * The data remains in the existing five profile collections; this function
 * only batches their normal auth-profiles.json write. Existing provider order
 * is preserved, and newly-created Orkas rows are appended as fallbacks. */
export function configureAllOrkasApiServices(rawApiKey: string): { configured: true } {
  const apiKey = String(rawApiKey || '').trim();
  if (!apiKey) throw new Error('api key required');
  if (!isBearerTokenHeaderSafe(apiKey)) throw new Error('api key contains invalid characters');

  const store = loadProfiles({ throwOnInvalidExisting: true });
  const now = Date.now();
  const existingProfileEntries = Object.entries(store.profiles)
    .filter(([, profile]) => profile.provider === ORKAS_API_PROVIDER);
  let chatProfileId = existingProfileEntries[0]?.[0] || '';

  for (const [profileId, profile] of existingProfileEntries) {
    if (profile.type !== 'api_key') continue;
    store.profiles[profileId] = { ...profile, key: apiKey, lastUsed: 0 };
  }
  if (!chatProfileId || store.profiles[chatProfileId]?.type !== 'api_key') {
    chatProfileId = makeProfileId(ORKAS_API_PROVIDER, 'default');
    const existing = store.profiles[chatProfileId];
    store.profiles[chatProfileId] = {
      type: 'api_key',
      provider: ORKAS_API_PROVIDER,
      label: 'default',
      key: apiKey,
      createdAt: existing?.createdAt ?? now,
      lastUsed: 0,
    };
  }
  store.orkasApiMaxInitialized = true;
  for (const model of curatedModelsFor(ORKAS_API_PROVIDER)) {
    if (!ORKAS_API_LLM_MODELS.some(row => row.id === model.id)) continue;
    if (store.entries.some((entry) => (
      entry.provider === ORKAS_API_PROVIDER
      && entry.model === model.id
    ))) continue;
    store.entries.push({
      entryId: nextEntryId(),
      provider: ORKAS_API_PROVIDER,
      model: model.id,
      profileId: chatProfileId,
      lastUsed: 0,
      createdAt: now,
    });
  }

  store.searchProfiles = updateOrAppendOrkasServiceProfile(
    store.searchProfiles || [],
    () => ({
      id: nextOrkasServiceProfileId('s'),
      provider: ORKAS_API_PROVIDER,
      apiKey,
      label: 'Orkas',
      createdAt: now,
    }),
    (profile) => ({ ...profile, apiKey }),
  );
  store.imageProfiles = updateOrAppendOrkasServiceProfile(
    store.imageProfiles || [],
    () => ({
      id: nextOrkasServiceProfileId('img'),
      provider: ORKAS_API_PROVIDER,
      model: ORKAS_API_IMAGE_MODEL,
      apiKey,
      label: 'Orkas',
      createdAt: now,
    }),
    (profile) => ({ ...profile, model: ORKAS_API_IMAGE_MODEL, apiKey }),
  );
  store.videoProfiles = updateOrAppendOrkasServiceProfile(
    store.videoProfiles || [],
    () => ({
      id: nextOrkasServiceProfileId('vid'),
      provider: ORKAS_API_PROVIDER,
      model: ORKAS_API_VIDEO_MODEL,
      apiKey,
      label: 'Orkas',
      createdAt: now,
    }),
    (profile) => ({ ...profile, model: ORKAS_API_VIDEO_MODEL, apiKey }),
  );
  store.ttsProfiles = updateOrAppendOrkasServiceProfile(
    store.ttsProfiles || [],
    () => ({
      id: nextOrkasServiceProfileId('tts'),
      provider: ORKAS_API_PROVIDER,
      baseUrl: ORKAS_API_BASE_URL,
      model: ORKAS_API_TTS_MODEL,
      apiKey,
      voice: ORKAS_API_DEFAULT_VOICE,
      format: 'mp3',
      label: 'Orkas',
      createdAt: now,
    }),
    (profile) => ({
      ...profile,
      baseUrl: ORKAS_API_BASE_URL,
      model: ORKAS_API_TTS_MODEL,
      apiKey,
    }),
  );
  const existingCredential = store.orkasApiCredential;
  store.orkasApiCredential = {
    key: apiKey,
    keyId: existingCredential?.key === apiKey ? existingCredential.keyId : '',
    name: existingCredential?.key === apiKey ? existingCredential.name : '',
    prefix: existingCredential?.key === apiKey ? existingCredential.prefix : maskKey(apiKey),
    scopes: existingCredential?.key === apiKey ? existingCredential.scopes : [],
    expiresAt: existingCredential?.key === apiKey ? existingCredential.expiresAt : 0,
    ownerRef: existingCredential?.key === apiKey ? existingCredential.ownerRef : '',
    updatedAt: now,
  };

  saveProfiles(store);
  for (const [profileId] of existingProfileEntries) clearCooldown(profileId);
  clearCooldown(chatProfileId);
  invalidateCoreAgentRunner();
  return { configured: true };
}

function orkasApiCredentialError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function getOrkasApiKey(): string {
  return loadProfiles().orkasApiCredential?.key || '';
}

export function getOrkasApiCredentialStatus(): OrkasApiCredentialStatus {
  const credential = loadProfiles().orkasApiCredential;
  if (!credential?.key) {
    return {
      configured: false,
      keyMasked: '',
      keyId: '',
      name: '',
      scopes: [],
      expiresAt: 0,
      updatedAt: 0,
    };
  }
  return {
    configured: true,
    keyMasked: credential.prefix || maskKey(credential.key),
    keyId: credential.keyId,
    name: credential.name,
    scopes: [...credential.scopes],
    expiresAt: credential.expiresAt,
    updatedAt: credential.updatedAt,
  };
}

/** Prepare a local credential; authentication happens only when a service is used. */
export function prepareOrkasApiCredential(rawApiKey: string): OrkasApiCredential {
  const apiKey = String(rawApiKey || '').trim();
  if (!apiKey) throw orkasApiCredentialError('api_key_required', 'api key required');
  if (!isBearerTokenHeaderSafe(apiKey)) {
    throw orkasApiCredentialError('invalid_api_key', 'api key contains invalid characters');
  }
  return {
    key: apiKey,
    keyId: '',
    name: '',
    prefix: maskKey(apiKey),
    scopes: [],
    expiresAt: 0,
    ownerRef: '',
    updatedAt: Date.now(),
  };
}

export function saveOrkasApiCredential(credential: OrkasApiCredential): OrkasApiCredentialStatus {
  configureAllOrkasApiServices(credential.key);
  return getOrkasApiCredentialStatus();
}

export function removeOrkasApiCredential(): { removed: boolean } {
  const store = loadProfiles({ throwOnInvalidExisting: true });
  const removed = !!store.orkasApiCredential
    || Object.values(store.profiles).some((profile) => profile.provider === ORKAS_API_PROVIDER)
    || (store.searchProfiles || []).some((profile) => profile.provider === ORKAS_API_PROVIDER)
    || (store.imageProfiles || []).some((profile) => profile.provider === ORKAS_API_PROVIDER)
    || (store.videoProfiles || []).some((profile) => profile.provider === ORKAS_API_PROVIDER)
    || (store.ttsProfiles || []).some((profile) => profile.provider === ORKAS_API_PROVIDER);
  const removedProfileIds = new Set(
    Object.entries(store.profiles)
      .filter(([, profile]) => profile.provider === ORKAS_API_PROVIDER)
      .map(([profileId]) => profileId),
  );
  for (const profileId of removedProfileIds) {
    delete store.profiles[profileId];
    clearCooldown(profileId);
  }
  store.entries = store.entries.filter((entry) => (
    entry.provider !== ORKAS_API_PROVIDER && !removedProfileIds.has(entry.profileId)
  ));
  store.searchProfiles = (store.searchProfiles || []).filter((profile) => profile.provider !== ORKAS_API_PROVIDER);
  store.imageProfiles = (store.imageProfiles || []).filter((profile) => profile.provider !== ORKAS_API_PROVIDER);
  store.videoProfiles = (store.videoProfiles || []).filter((profile) => profile.provider !== ORKAS_API_PROVIDER);
  store.ttsProfiles = (store.ttsProfiles || []).filter((profile) => profile.provider !== ORKAS_API_PROVIDER);
  delete store.orkasApiCredential;
  delete store.orkasApiMaxInitialized;
  if (removed) {
    saveProfiles(store);
    invalidateCoreAgentRunner();
  }
  return { removed };
}

function saveProfiles(store: ProfilesFile, userId?: string): void {
  pruneAgentModels(store);
  const localId = userId ?? getActiveUserId();
  const target = userAuthProfilesFile(localId);
  const targetDir = path.dirname(target);
  const tmp = `${target}.tmp`;
  const json = JSON.stringify(store, null, 2);
  const out = localSecrets.encryptLocalSecret(authSecretContext(localId), json);
  // Capture one account and atomically publish its complete encrypted store.
  // Retry a disappearing directory/temp path once; preserve the original on failure.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      ensureAuthDir(targetDir);
      fs.writeFileSync(tmp, out, { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || attempt > 0) throw err;
    }
  }
}

function isStoredProfileBlocked(profile: StoredProfile | undefined): boolean {
  return !!profile && !isModelProviderAllowed(profile.provider);
}

function isStoredProfileAllowed(profile: StoredProfile | undefined): profile is StoredProfile {
  return !!profile && !isStoredProfileBlocked(profile);
}

function isEntryAllowed(store: ProfilesFile, entry: Entry): boolean {
  const prof = store.profiles[entry.profileId];
  return !!prof
    && isModelProviderAllowed(entry.provider, entry.model)
    && !isStoredProfileBlocked(prof)
    && (!providerUsesCustomOpenAIConfig(entry.provider) || (!!customRuntimeConfigFromProfile(prof) && !entryHasSmallCustomWindow(store, entry)))
    && isSelectableModel(entry.provider, entry.model);
}

function modelNotAvailableError(contextTooSmall = false): Error & { code: string } {
  const err = new Error(t(contextTooSmall ? 'errors.model_context_too_small' : 'errors.model_not_available',
    { minimum: MIN_NATIVE_MODEL_CONTEXT_WINDOW })) as Error & { code: string };
  err.code = 'MODEL_NOT_AVAILABLE';
  return err;
}

/** A configured SDK-backed model is usable only when pi-ai knows the exact id
 * or the public/configured catalog names an explicit template to clone.
 * Direct adapters build their own Model objects and remain independently
 * resolvable. */
function isRuntimeModelResolvable(
  catalog: CoreAgentModule | null,
  providerId: string,
  modelId: string,
  ignoreContextMinimum = false,
): boolean {
  if (!isSelectableModel(providerId, modelId)) return false;
  const external = isExternalApiProvider(providerId);
  const resolved = !external && catalog ? resolveConfiguredPiModel(catalog, providerId, modelId) : null;
  if (!external && !resolved) return false;
  const window = external
    ? curatedModelsFor(providerId).find(model => model.id === modelId)?.contextWindow
    : resolved?.model.contextWindow;
  return ignoreContextMinimum || !modelContextWindowBelowMinimum(window);
}

async function assertRuntimeSelectableModel(providerId: string, modelId: string): Promise<void> {
  if (!isSelectableModel(providerId, modelId)) throw modelNotAvailableError();
  const catalog = isExternalApiProvider(providerId) ? null : await ca();
  if (isRuntimeModelResolvable(catalog, providerId, modelId)) return;
  throw modelNotAvailableError(isRuntimeModelResolvable(catalog, providerId, modelId, true));
}

type RuntimeModelResolver = (providerId: string, modelId: string, ignoreContextMinimum?: boolean) => boolean;

async function buildRuntimeModelResolver(
  entries: readonly Pick<Entry, 'provider' | 'model'>[],
): Promise<RuntimeModelResolver> {
  const needsPiCatalog = entries.some((entry) => (
    isSelectableModel(entry.provider, entry.model)
    && !isExternalApiProvider(entry.provider)
  ));
  const catalog = needsPiCatalog ? await ca() : null;
  const resolutions = new Map<string, { allowed: boolean; exists: boolean }>();
  return (providerId, modelId, ignoreContextMinimum) => {
    const key = JSON.stringify([providerId, modelId]);
    let facts = resolutions.get(key);
    if (!facts) {
      const allowed = isRuntimeModelResolvable(catalog, providerId, modelId);
      facts = { allowed, exists: allowed || isRuntimeModelResolvable(catalog, providerId, modelId, true) };
      resolutions.set(key, facts);
    }
    return ignoreContextMinimum ? facts.exists : facts.allowed;
  };
}

function makeProfileId(provider: string, label: string): string {
  return `${provider}:${label}`;
}

function autoLabel(store: ProfilesFile, provider: string): string {
  const existing = Object.keys(store.profiles)
    .filter((id) => id.startsWith(provider + ':'))
    .map((id) => id.slice(provider.length + 1));
  if (!existing.includes('default')) return 'default';
  for (let i = 2; i < 100; i++) {
    const candidate = `account${i}`;
    if (!existing.includes(candidate)) return candidate;
  }
  return `account-${Date.now()}`;
}

function sanitizeLabel(input: string): string {
  const clean = String(input || '').trim().replace(/[^a-zA-Z0-9_\-]/g, '-').slice(0, 40);
  return clean || 'default';
}

function sanitizeCustomLabel(input: string): string {
  const clean = String(input || '').trim().replace(/[^\p{L}\p{N}_-]/gu, '-').slice(0, 40);
  return clean || 'default';
}

const CUSTOM_MODEL_PROVIDER = 'custom';
// Matches pi's custom-model default. The previous 32,768 reserved a quarter of
// the default window and was sent on every request (2026-11-28 review).
const DEFAULT_CUSTOM_MAX_TOKENS = 16_384;
const MAX_CUSTOM_TOKEN_LIMIT = 16_777_216;

function customConfigError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function normalizeCustomModelBaseUrl(
  raw: string,
  protocol: 'openai' | 'responses' | 'anthropic' = 'openai',
  normalizeEndpoint = true,
): string {
  const value = String(raw || '').trim();
  if (!value) throw customConfigError('CUSTOM_BASE_URL_REQUIRED', 'API base URL required');
  if (value.length > 2048) throw customConfigError('CUSTOM_BASE_URL_INVALID', 'API base URL is too long');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw customConfigError('CUSTOM_BASE_URL_INVALID', 'API base URL must be a valid http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw customConfigError('CUSTOM_BASE_URL_INVALID', 'API base URL must use http or https');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw customConfigError(
      'CUSTOM_BASE_URL_INVALID',
      'API base URL cannot include credentials, query parameters, or a fragment',
    );
  }
  if (protocol === 'anthropic') {
    // Stored Anthropic bases are already canonical. Repeated suffix removal
    // can consume a gateway prefix that itself ends in /v1.
    return normalizeEndpoint ? normalizeAnthropicBaseUrl(url.toString()) : url.toString().replace(/\/+$/, '');
  }
  if (protocol === 'responses') {
    if (normalizeEndpoint) url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/responses$/i, '') || '/';
    return url.toString().replace(/\/+$/, '');
  }
  const chatPathIndex = url.pathname.search(/\/chat(?:\/|$)/i);
  if (chatPathIndex >= 0) {
    url.pathname = url.pathname.slice(0, chatPathIndex).replace(/\/+$/, '') || '/';
  }
  return url.toString().replace(/\/+$/, '');
}

function normalizeCustomTokenLimit(
  raw: number | string | null | undefined,
  fallback: number,
  field: 'contextWindow' | 'maxTokens',
  contextMinimum = MIN_NATIVE_MODEL_CONTEXT_WINDOW,
): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
  const minimum = field === 'contextWindow' ? contextMinimum : 1;
  if (!Number.isInteger(value) || value < minimum || value > MAX_CUSTOM_TOKEN_LIMIT) {
    throw customConfigError(
      'CUSTOM_TOKEN_LIMIT_INVALID',
      `${field} must be an integer between ${minimum} and ${MAX_CUSTOM_TOKEN_LIMIT}`,
    );
  }
  return value;
}

function customRuntimeConfigFromProfile(
  profile: StoredProfile | undefined,
): CustomOpenAICompatibleRuntimeConfig | null {
  if (!profile || profile.type !== 'api_key' || profile.provider !== CUSTOM_MODEL_PROVIDER) return null;
  try {
    const protocol = profile.protocol === 'anthropic' ? 'anthropic' : profile.protocol === 'responses' ? 'responses' : 'openai';
    const baseUrl = normalizeCustomModelBaseUrl(profile.baseUrl || '', protocol, false);
    const contextWindow = normalizeCustomTokenLimit(
      profile.contextWindow,
      DEFAULT_CUSTOM_CONTEXT_WINDOW,
      'contextWindow',
      1_024,
    );
    const maxTokens = normalizeCustomTokenLimit(
      profile.maxTokens,
      DEFAULT_CUSTOM_MAX_TOKENS,
      'maxTokens',
    );
    if (maxTokens > contextWindow) return null;
    const reasoningEffort = ['low', 'medium', 'high'].includes(String(profile.reasoningEffort || ''))
      ? profile.reasoningEffort as 'low' | 'medium' | 'high'
      : undefined;
    return {
      protocol,
      baseUrl,
      contextWindow,
      ...(profile.contextWindowPinned === true || profile.contextWindowDiscovered === true
        ? { contextWindowPinned: true } : {}),
      maxTokens,
      ...(profile.supportsReasoning === true ? { supportsReasoning: true } : {}),
      ...(typeof profile.supportsVision === 'boolean'
        ? { supportsVision: profile.supportsVision }
        : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  } catch {
    return null;
  }
}

let _entryCounter = 0;
function nextEntryId(): string {
  _entryCounter = (_entryCounter + 1) % 100000;
  return `e-${Date.now().toString(36)}-${_entryCounter}`;
}

// ── Configured-model probe ───────────────────────────────────────────────

export interface AuthConfig { provider: string; model: string }

/**
 * True when the user has at least one saved (provider, model, credential)
 * entry, OR the dev-only `ANTHROPIC_API_KEY` env-var fallback is set. Any
 * LLM-driven feature should treat `configured === false` as "disabled
 * pending setup" and redirect the user to the settings page.
 */
export function hasConfiguredModel(): { configured: boolean } {
  return configuredModelState(loadProfiles());
}

export async function hasConfiguredModelAsync(): Promise<{ configured: boolean }> {
  const owner = hasActiveUser() ? getActiveUserId() : undefined;
  const store = await loadProfilesWithRetry(owner);
  if (owner) assertActiveAuthOwner(owner);
  return configuredModelState(store);
}

function configuredModelState(store: ProfilesFile): { configured: boolean } {
  if (store.entries.some((e) => isEntryAllowed(store, e))) return { configured: true };
  if (process.env.ANTHROPIC_API_KEY) return { configured: true };
  return { configured: false };
}

/** A provider wait applies to one model. A rejected key can affect every model on the profile. */
function entryCooldown(entry: Pick<Entry, 'provider' | 'model' | 'profileId'>): Readonly<CooldownEntry> | undefined {
  return getCooldown(modelCooldownId(entry.profileId, entry.provider, entry.model)) ?? getCooldown(entry.profileId);
}

type ConfiguredModelCooldown = CooldownEntry & { profileId: string };

export function getConfiguredModelCooldown(): ConfiguredModelCooldown | null {
  const store = loadProfiles();
  let best: ConfiguredModelCooldown | null = null;
  for (const entry of store.entries) {
    if (!isEntryAllowed(store, entry)) continue;
    if (!store.profiles[entry.profileId]) continue;
    const cooldown = entryCooldown(entry);
    if (!cooldown) continue;
    const current = { profileId: entry.profileId, ...cooldown };
    if (!best || current.cooledUntil < best.cooledUntil) best = current;
  }
  return best;
}

/** Read-only background gate; provider selection and cooldown policy stay unchanged. */
export function allConfiguredModelsCooledDown(): boolean {
  const store = loadProfiles();
  let configured = 0;
  for (const entry of store.entries) {
    if (!isEntryAllowed(store, entry)) continue;
    if (!store.profiles[entry.profileId]) continue;
    configured += 1;
    if (!entryCooldown(entry)) return false;
  }
  return configured > 0;
}

export function getConfiguredModelOAuthExpiredMessage(): string | null {
  const store = loadProfiles();
  const now = Date.now();
  for (const entry of store.entries) {
    if (!isEntryAllowed(store, entry)) continue;
    const prof = store.profiles[entry.profileId];
    if (!prof || prof.type !== 'oauth') continue;
    if (now < prof.expires) {
      clearOAuthRefreshFailure(entry.profileId);
      continue;
    }
    if (!oauthRefreshFailures.has(oauthProfileKey(getActiveUserId(), entry.profileId)) && prof.refresh) continue;
    return t('errors.model_oauth_expired', { provider: providerLabel(prof.provider) });
  }
  return null;
}

export async function getConfig(): Promise<AuthConfig> {
  // Default (provider, model) pair is `entries[0]` — the top of the priority
  // list. Credentials + model selection share one source of truth
  // (auth-profiles.json); there's no longer a fallback config.json.
  const owner = hasActiveUser() ? getActiveUserId() : undefined;
  const store = await loadProfilesWithRetry(owner);
  const runtimeResolvable = await buildRuntimeModelResolver(store.entries);
  const first = store.entries.find((entry) => (
    isEntryAllowed(store, entry) && runtimeResolvable(entry.provider, entry.model)
  ));
  if (owner) assertActiveAuthOwner(owner);
  if (first) return { provider: first.provider, model: first.model };
  return { provider: '', model: '' };
}

function invalidateCoreAgentRunner(): void {
  try {
    const key = require.resolve('../model/core-agent/runner');
    const mod = require.cache[key];
    if (mod && typeof (mod.exports as any)?.invalidateConfig === 'function') {
      (mod.exports as any).invalidateConfig();
    }
  } catch { /* module not loaded — no-op */ }
}

// ── Provider + credential listing ────────────────────────────────────────

export interface ProfileView {
  profileId: string;
  provider: string;
  label: string;
  type: 'api_key' | 'oauth';
  masked?: string;
  email?: string;
  expired?: boolean;
  createdAt: number;
  lastUsed: number;
}

export interface ProviderEntry {
  id: string;
  label: string;
  labelKey?: string;
  featured: boolean;
  supportsApiKey: boolean;
  supportsOAuth: boolean;
  customOpenAICompatible?: boolean;
  /** If OAuth on this provider actually logs in via a different pi-ai
   *  provider (e.g. `openai` → `openai-codex`), this carries the target id
   *  so the renderer can call `startOAuth(oauthProvider)` accordingly. */
  oauthProvider?: string;
  docsUrl?: string;
  /** Per-provider prerequisite note (see `CatalogEntry.subscriptionNote`).
   *  Renderer shows it as a warning-tinted hint on the card + the add-key
   *  form so users can verify they have the right kind of account. */
  subscriptionNote?: string;
  /** Cosmetic hint — renderer appends a "(Recommended)" suffix on the
   *  picker label. Source of truth is `CatalogEntry.recommended`. */
  recommended?: boolean;
  profiles: ProfileView[];
}

function profileToView(id: string, p: StoredProfile): ProfileView {
  const base = {
    profileId: id,
    provider: p.provider,
    label: p.label,
    type: p.type,
    email: p.email,
    createdAt: p.createdAt,
    lastUsed: p.lastUsed,
  };
  if (p.type === 'api_key') return { ...base, type: 'api_key', masked: maskKey(p.key) };
  return { ...base, type: 'oauth', expired: Date.now() >= p.expires };
}

/**
 * Provider catalog for the settings dropdown.
 *
 * The visible set is `VISIBLE_PROVIDERS` plus any provider for which the
 * user already has a saved profile (so nothing disappears mid-session).
 * OAuth-only backends like `openai-codex` are hidden and reached via the
 * `oauthProvider` field on their API-key-facing sibling.
 */
export async function listProviders(): Promise<{ providers: ProviderEntry[] }> {
  // Provider capabilities are product catalog data, not a reason to load the
  // full model runtime and OAuth implementation. OAuth capability is
  // versioned with the app; trusted client config may append declarative
  // OpenAI-compatible API-key providers. `startOAuth` validates/loads the
  // actual OAuth provider only after the user clicks OAuth. Uncurated model
  // discovery similarly remains in `listModels`.
  const oauthIds = new Set(OAUTH_PROVIDERS.filter((p) => p.supportsOAuth !== false).map((p) => p.id));

  const owner = hasActiveUser() ? getActiveUserId() : undefined;
  const store = await loadProfilesWithRetry(owner);
  const byProvider = new Map<string, ProfileView[]>();
  for (const [id, prof] of Object.entries(store.profiles)) {
    if (!isStoredProfileAllowed(prof)) continue;
    const list = byProvider.get(prof.provider) || [];
    list.push(profileToView(id, prof));
    byProvider.set(prof.provider, list);
  }

  // OAuth alias merge: profiles attached to an OAuth backend get folded
  // into the parent provider's card, so a user who logs in via OAuth on
  // the "MiniMax" card sees the resulting profile displayed on the
  // same card (instead of a surprise extra "MiniMax Subscription (CN)"
  // card appearing).
  for (const [parent, alias] of Object.entries(OAUTH_ALIAS_FOR)) {
    const aliasProfiles = byProvider.get(alias);
    if (aliasProfiles && aliasProfiles.length) {
      const merged = (byProvider.get(parent) || []).concat(aliasProfiles);
      byProvider.set(parent, merged);
      byProvider.delete(alias);
    }
  }

  // Visible set: whitelist + providers with saved profiles.
  const visible = new Set<string>([...VISIBLE_PROVIDERS, ...configuredOpenAICompatibleProviders().map(p => p.id)]);
  for (const pid of byProvider.keys()) {
    if (isModelProviderAllowed(pid)) visible.add(pid);
  }
  // Hide pi-ai providers that exist only as the OAuth back-end for
  // something in the whitelist (e.g. minimax-portal-cn is reached through
  // minimax-cn), unless the user already has a profile there that wasn't
  // captured by the alias merge above.
  for (const alias of Object.values(OAUTH_ALIAS_FOR)) {
    if (!byProvider.has(alias)) visible.delete(alias);
  }

  const sorted = sortProviderIds([...visible].filter((id) => isModelProviderAllowed(id)));
  const featuredIds = new Set(FEATURED_API_PROVIDERS.map((p) => p.id));
  // CATALOG rows with API-key setup metadata plus Orkas-side adapters are
  // API-capable. Preserve API-key capability for legacy saved providers so an
  // existing profile never becomes unmanageable merely because its provider
  // left the current visible catalog.
  const apiCapable = new Set<string>([
    ...FEATURED_API_PROVIDERS.map((p) => p.id),
    ...EXTERNAL_API_PROVIDERS,
    ...configuredOpenAICompatibleProviders().map((provider) => provider.id),
  ]);
  for (const [id, profiles] of byProvider) {
    if (profiles.some((profile) => profile.type === 'api_key')) apiCapable.add(id);
  }

  // OAuth-only providers (ChatGPT Codex, Gemini Code Assist, GitHub Copilot,
  // Google Antigravity) can't be authenticated with a raw API key — their
  // endpoints only accept OAuth access tokens. Force the API-key tile off.
  const oauthOnlyIds = new Set(['openai-codex', 'google-gemini-cli', 'google-antigravity', 'github-copilot']);

  const providers: ProviderEntry[] = sorted.map((id) => {
    const directOAuth = oauthIds.has(id);
    const aliasOAuth  = OAUTH_ALIAS_FOR[id];
    const supportsOAuth = directOAuth || (!!aliasOAuth && oauthIds.has(aliasOAuth));
    const supportsApiKey = (apiCapable.has(id) || isExternalApiProvider(id)) && !oauthOnlyIds.has(id);
    return {
      id,
      label: providerLabel(id),
      labelKey: providerLabelKey(id),
      featured: featuredIds.has(id),
      supportsApiKey,
      supportsOAuth,
      customOpenAICompatible: providerUsesCustomOpenAIConfig(id),
      oauthProvider: directOAuth ? id : (supportsOAuth ? aliasOAuth : undefined),
      docsUrl: providerDocsUrl(id),
      subscriptionNote: providerSubscriptionNote(id),
      recommended: providerRecommended(id),
      profiles: (byProvider.get(id) || []).sort((a, b) => a.label.localeCompare(b.label)),
    };
  });

  if (owner) assertActiveAuthOwner(owner);
  return { providers };
}

/**
 * Model list for a provider.
 *
 * The visible list is explicitly curated. SDK-backed rows are returned only
 * when the bundled runtime knows the id or can clone an explicit template;
 * direct adapters resolve their own model metadata.
 */
export async function listModels(providerId: string): Promise<{ models: { id: string; name: string }[] }> {
  const id = String(providerId || '').trim();
  if (!id) return { models: [] };
  if (!isVisibleProvider(id) || !isModelProviderAllowed(id)) return { models: [] };
  const allowed = (models: { id: string; name: string }[]) =>
    models.filter((m) => isModelProviderAllowed(id, m.id));
  const curated = curatedModelsFor(id);
  const policyAllowed = allowed(curated.filter(model => model.hiddenFromPicker !== true && !modelContextWindowBelowMinimum(model.contextWindow)));

  if (isExternalApiProvider(id) || policyAllowed.length === 0) {
    return { models: policyAllowed };
  }
  const catalog = await ca();
  return {
    models: policyAllowed.filter((model) => isRuntimeModelResolvable(catalog, id, model.id)),
  };
}

// ── Credential writes ────────────────────────────────────────────────────

// A request can still be using the old key when the replacement is saved.
// Only re-read the encrypted store if a key edit actually overlapped the run.
let apiKeyRevision = 0;
function savedApiKey(profileId: string): void {
  apiKeyRevision++;
  clearCooldown(profileId);
}

export async function addApiKey(
  providerId: string,
  apiKey: string,
  label?: string,
): Promise<{ profileId: string }> {
  const id = String(providerId || '').trim();
  const key = String(apiKey || '').trim();
  if (!id) throw new Error('provider required');
  if (!key) throw new Error('api key required');
  assertModelProviderAllowed(id);
  if (getConfiguredOpenAICompatibleProvider(id) && !isBearerTokenHeaderSafe(key)) {
    throw customConfigError('API_KEY_INVALID', 'Invalid API key for HTTP Authorization headers');
  }
  if (providerUsesCustomOpenAIConfig(id)) {
    throw customConfigError('CUSTOM_CONFIG_REQUIRED', 'Use the custom model configuration flow');
  }
  const store = loadProfiles({ throwOnInvalidExisting: true });
  const chosenLabel = label ? sanitizeLabel(label) : autoLabel(store, id);
  const profileId = makeProfileId(id, chosenLabel);
  const now = Date.now();
  const existing = store.profiles[profileId];
  store.profiles[profileId] = {
    type: 'api_key',
    provider: id,
    label: chosenLabel,
    key,
    email: (existing as ApiKeyProfile | undefined)?.email,
    createdAt: existing?.createdAt ?? now,
    lastUsed: 0,
  };
  saveProfiles(store);
  // User updated the key — their manual intervention overrides any auto
  // cooldown from a past failure. Clear it so the next chat request
  // actually tries this profile again instead of skipping it.
  savedApiKey(profileId);
  invalidateCoreAgentRunner();
  return { profileId };
}

export async function addApiKeyEntry(
  providerId: string,
  modelId: string,
  apiKey: string,
  label?: string,
): Promise<{ profileId: string; entryId: string }> {
  const userId = getActiveUserId();
  const id = String(providerId || '').trim();
  const model = resolveModelUpgrade(id, String(modelId || '').trim()).modelId;
  const key = String(apiKey || '').trim();
  if (!id) throw new Error('provider required');
  if (!model) throw new Error('model required');
  if (!key) throw new Error('api key required');
  assertModelProviderAllowed(id, model);
  if (getConfiguredOpenAICompatibleProvider(id) && !isBearerTokenHeaderSafe(key)) {
    throw customConfigError('API_KEY_INVALID', 'Invalid API key for HTTP Authorization headers');
  }
  if (providerUsesCustomOpenAIConfig(id)) {
    throw customConfigError('CUSTOM_CONFIG_REQUIRED', 'Use the custom model configuration flow');
  }
  await assertRuntimeSelectableModel(id, model);
  assertActiveAuthOwner(userId);

  const store = loadProfiles({ throwOnInvalidExisting: true, userId });
  const chosenLabel = label ? sanitizeLabel(label) : autoLabel(store, id);
  const profileId = makeProfileId(id, chosenLabel);
  const now = Date.now();
  const existingProfile = store.profiles[profileId];
  store.profiles[profileId] = {
    type: 'api_key',
    provider: id,
    label: chosenLabel,
    key,
    email: (existingProfile as ApiKeyProfile | undefined)?.email,
    createdAt: existingProfile?.createdAt ?? now,
    lastUsed: 0,
  };
  const existingEntry = store.entries.find((entry) => (
    entry.provider === id && entry.model === model && entry.profileId === profileId
  ));
  const entryId = existingEntry?.entryId || nextEntryId();
  if (!existingEntry) {
    store.entries.unshift({
      entryId,
      provider: id,
      model,
      profileId,
      lastUsed: 0,
      createdAt: now,
    });
  }
  saveProfiles(store, userId);
  savedApiKey(profileId);
  invalidateCoreAgentRunner();
  return { profileId, entryId };
}

export interface AddCustomModelEntryInput {
  label?: string;
  protocol?: 'openai' | 'responses' | 'anthropic' | string;
  baseUrl: string;
  model: string;
  apiKey: string;
  contextWindow?: number | string | null;
  maxTokens?: number | string | null;
  /** Internal capability metadata for a curated relay profile. */
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  reasoningEffort?: 'low' | 'medium' | 'high' | null;
}

export async function addCustomModelEntry(
  input: AddCustomModelEntryInput,
): Promise<{ profileId: string; entryId: string }> {
  const rawLabel = String(input?.label || '').trim();
  const model = String(input?.model || '').trim();
  const protocol = input?.protocol === 'anthropic' ? 'anthropic' : input?.protocol === 'responses' ? 'responses' : 'openai';
  const key = String(input?.apiKey || '').trim();
  if (!model) throw customConfigError('CUSTOM_MODEL_REQUIRED', 'Model ID required');
  if (!key) throw customConfigError('CUSTOM_API_KEY_REQUIRED', 'API key required');
  if (!isBearerTokenHeaderSafe(key)) {
    throw customConfigError(
      'CUSTOM_API_KEY_INVALID',
      'Invalid API key: it contains characters unsupported by HTTP Authorization headers',
    );
  }
  assertModelProviderAllowed(CUSTOM_MODEL_PROVIDER, model);
  if (!isSelectableModel(CUSTOM_MODEL_PROVIDER, model)) {
    throw customConfigError('CUSTOM_MODEL_INVALID', 'Model ID is invalid');
  }
  const baseUrl = normalizeCustomModelBaseUrl(input.baseUrl, protocol);
  const requestedWindow = typeof input.contextWindow === 'string' ? input.contextWindow.trim() : input.contextWindow;
  const contextWindow = normalizeCustomTokenLimit(
    requestedWindow,
    DEFAULT_CUSTOM_CONTEXT_WINDOW,
    'contextWindow',
  );
  const hasExplicitMaxTokens = input.maxTokens !== undefined
    && input.maxTokens !== null
    && !(typeof input.maxTokens === 'string' && input.maxTokens.trim() === '');
  const maxTokens = hasExplicitMaxTokens
    ? normalizeCustomTokenLimit(input.maxTokens, DEFAULT_CUSTOM_MAX_TOKENS, 'maxTokens')
    : undefined;
  const reasoningEffort = input.reasoningEffort == null
    ? undefined
    : String(input.reasoningEffort).trim().toLowerCase();
  if (reasoningEffort && !['low', 'medium', 'high'].includes(reasoningEffort)) {
    throw customConfigError(
      'CUSTOM_REASONING_EFFORT_INVALID',
      'reasoningEffort must be low, medium, or high',
    );
  }
  // Equal limits leave no input room: every request would fail admission.
  if ((maxTokens ?? DEFAULT_CUSTOM_MAX_TOKENS) >= contextWindow) {
    throw customConfigError(
      'CUSTOM_TOKEN_LIMIT_INVALID',
      'Maximum output tokens must be smaller than the context window',
    );
  }
  // Only the historical default needs a marker to distinguish an override.
  const pinContextWindow = contextWindow === DEFAULT_CUSTOM_CONTEXT_WINDOW
    && requestedWindow != null && requestedWindow !== '';

  const userId = getActiveUserId();
  const store = loadProfiles({ throwOnInvalidExisting: true, userId });
  const chosenLabel = rawLabel
    ? sanitizeCustomLabel(rawLabel)
    : autoLabel(store, CUSTOM_MODEL_PROVIDER);
  const profileId = makeProfileId(CUSTOM_MODEL_PROVIDER, chosenLabel);
  const now = Date.now();
  const existingProfile = store.profiles[profileId];
  const existingEntry = store.entries.find((entry) => (
    entry.provider === CUSTOM_MODEL_PROVIDER
    && entry.model === model
    && entry.profileId === profileId
  ));
  const entryId = existingEntry?.entryId || nextEntryId();
  store.profiles[profileId] = {
    type: 'api_key',
    provider: CUSTOM_MODEL_PROVIDER,
    label: chosenLabel,
    key,
    baseUrl,
    protocol,
    contextWindow,
    ...(pinContextWindow ? { contextWindowPinned: true } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(input.supportsReasoning === true ? { supportsReasoning: true } : {}),
    ...(typeof input.supportsVision === 'boolean'
      ? { supportsVision: input.supportsVision }
      : {}),
    ...(reasoningEffort
      ? { reasoningEffort: reasoningEffort as 'low' | 'medium' | 'high' }
      : {}),
    createdAt: existingProfile?.createdAt ?? now,
    lastUsed: 0,
  };
  store.entries = store.entries.filter((entry) => entry.profileId !== profileId);
  store.entries.unshift({
    entryId,
    provider: CUSTOM_MODEL_PROVIDER,
    model,
    profileId,
    lastUsed: 0,
    createdAt: existingEntry?.createdAt ?? now,
  });

  saveProfiles(store, userId);
  savedApiKey(profileId);
  invalidateCoreAgentRunner();
  return { profileId, entryId };
}

export async function removeCredential(profileId: string): Promise<{ removed: boolean }> {
  const id = String(profileId || '').trim();
  if (!id) throw new Error('profileId required');
  const store = loadProfiles({ throwOnInvalidExisting: true });
  if (!store.profiles[id]) return { removed: false };
  delete store.profiles[id];
  // Cascade: any entry referencing this profile is now dangling; drop those
  // entries too so the priority list doesn't silently skip a hole.
  store.entries = store.entries.filter((e) => e.profileId !== id);
  saveProfiles(store);
  invalidateCoreAgentRunner();
  return { removed: true };
}

export async function renameProfile(
  profileId: string,
  newLabel: string,
): Promise<{ profileId: string }> {
  const id = String(profileId || '').trim();
  const label = sanitizeLabel(newLabel);
  if (!id) throw new Error('profileId required');
  const store = loadProfiles({ throwOnInvalidExisting: true });
  const prof = store.profiles[id];
  if (!prof) throw new Error('profile not found');
  const newId = makeProfileId(prof.provider, label);
  if (newId === id) return { profileId: id };
  if (store.profiles[newId]) throw new Error(`label "${label}" already used for this provider`);
  delete store.profiles[id];
  store.profiles[newId] = { ...prof, label };
  // Update any entries referencing the old profile id.
  store.entries = store.entries.map((e) => e.profileId === id ? { ...e, profileId: newId } : e);
  saveProfiles(store);
  invalidateCoreAgentRunner();
  return { profileId: newId };
}

// ── Entries (priority list) ──────────────────────────────────────────────

export interface EntryView {
  entryId: string;
  provider: string;
  providerLabel: string;
  providerLabelKey?: string;
  model: string;
  modelName: string;
  modelEditable: boolean;
  modelAvailable: boolean;
  thinkingLevel?: ModelThinkingLevel;
  includedModels: string[];
  selectable?: boolean;
  availability?: 'available' | 'catalog_removed' | 'credential_missing' | 'context_too_small' | 'service_disabled';
  availabilityReason?: string;
  official?: boolean;
  recommended?: boolean;
  profileId: string;
  profileAvailable: boolean;
  profileLabel: string;
  profileType: 'api_key' | 'oauth';
  profileMasked?: string;
  oauthExpired?: boolean;
  createdAt: number;
  lastUsed: number;
}

function entryToView(
  e: Entry,
  store: ProfilesFile,
  modelNameLookup: (p: string, m: string) => string,
  runtimeResolvable = true,
  contextTooSmall = false,
  thinkingLevel?: ModelThinkingLevel,
): EntryView {
  const prof = store.profiles[e.profileId];
  const catalogModel = curatedModelsFor(e.provider).find((model) => model.id === e.model);
  const availability = contextTooSmall || entryHasSmallCustomWindow(store, e) ? 'context_too_small'
    : !isSelectableModel(e.provider, e.model) || !runtimeResolvable ? 'catalog_removed'
      : !isModelProviderAllowed(e.provider, e.model) ? 'service_disabled'
      : !prof || (providerUsesCustomOpenAIConfig(e.provider) && !customRuntimeConfigFromProfile(prof)) ? 'credential_missing' : 'available';
  const base = {
    selectable: availability === 'available',
    availability: availability as NonNullable<EntryView['availability']>,
    ...(availability === 'context_too_small' ? { availabilityReason: t('errors.model_context_too_small', { minimum: MIN_NATIVE_MODEL_CONTEXT_WINDOW }) } : {}),
    entryId: e.entryId,
    provider: e.provider,
    providerLabel: providerLabel(e.provider),
    providerLabelKey: providerLabelKey(e.provider),
    model: e.model,
    modelName: modelNameLookup(e.provider, e.model),
    modelEditable: e.provider !== ORKAS_API_PROVIDER && !providerUsesCustomOpenAIConfig(e.provider),
    modelAvailable: isSelectableModel(e.provider, e.model) && runtimeResolvable,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    includedModels: catalogModel?.includedModels ? [...catalogModel.includedModels] : [],
    ...(e.provider === ORKAS_API_PROVIDER && catalogModel ? { official: true } : {}),
    ...(catalogModel?.recommended ? { recommended: true } : {}),
    profileId: e.profileId,
    profileAvailable: !!prof,
    profileLabel: e.provider === ORKAS_API_PROVIDER
      ? 'Orkas'
      : (prof?.label || e.profileId.split(':').slice(1).join(':') || '(missing)'),
    profileType: (prof?.type as 'api_key' | 'oauth') || 'api_key',
    createdAt: e.createdAt,
    lastUsed: e.lastUsed,
  };
  if (prof?.type === 'api_key') return { ...base, profileMasked: maskKey(prof.key) };
  if (prof?.type === 'oauth')  return { ...base, oauthExpired: Date.now() >= prof.expires };
  return base;
}

/** Build a catalog-only (provider, modelId) → name lookup. Unavailable saved
 * ids deliberately render as their raw id without loading the runtime catalog:
 * runtime discovery is not an authorization source. */
async function buildModelNameLookup(_entries?: readonly Entry[]): Promise<(p: string, m: string) => string> {
  return (provider: string, modelId: string) => {
    const curated = curatedModelsFor(provider).find((m) => m.id === modelId);
    return curated?.name || modelId;
  };
}

/** Model-facing inventory: a deliberately smaller view than Settings' EntryView.
 * Never return profile ids/labels, masked keys, URL hosts or raw configuration. */
export async function getModelDiagnosticInventory(userId: string) {
  assertActiveAuthOwner(userId);
  const store = await loadProfilesWithRetry(userId);
  const resolver = await buildRuntimeModelResolver(store.entries);
  assertActiveAuthOwner(userId);

  const credentials = Object.values(store.profiles).flatMap(profile =>
    profile.type === 'api_key' ? [profile.key]
      : profile.type === 'oauth' ? [profile.access, profile.refresh] : []);
  const safeIdentifier = (value: string, limit: number): string => {
    // A custom identifier is user-entered. Protect accidentally pasted
    // credentials, including a credential belonging to a different entry.
    if (value.length > limit || credentials.some(secret => secret && value.includes(secret))) return '[redacted]';
    return sanitizeLogText(value).slice(0, limit);
  };
  const cap = 50;
  const first = store.entries.find(entry => isEntryAllowed(store, entry) && resolver(entry.provider, entry.model));
  const entries = store.entries.slice(0, cap).map((entry, index) => {
    const profile = store.profiles[entry.profileId];
    const custom = customRuntimeConfigFromProfile(profile);
    return {
      priority: index + 1,
      provider: safeIdentifier(entry.provider, 80),
      model: safeIdentifier(entry.model, 160),
      availability: entryToView(entry, store, (_provider, model) => model, resolver(entry.provider, entry.model),
        entryContextWindowTooSmall(store, entry, resolver)).availability,
      credentials_configured: profile?.type === 'api_key' ? !!profile.key
        : profile?.type === 'oauth' ? !!profile.access : !!profile,
      ...(profile?.type === 'oauth' ? { oauth_expired: Date.now() >= profile.expires } : {}),
      ...(custom ? { custom_config: {
        protocol: custom.protocol || 'openai',
        endpoint_scheme: new URL(custom.baseUrl).protocol.slice(0, -1),
        context_window: custom.contextWindow,
        max_output_tokens: custom.maxTokens,
      } } : {}),
    };
  });
  return {
    default_provider: first ? safeIdentifier(first.provider, 80) : null,
    default_model: first ? safeIdentifier(first.model, 160) : null,
    entry_count: store.entries.length,
    entries_truncated: store.entries.length > cap,
    entries,
  };
}




/** Read only the first eligible transport's metadata for idle code preparation.
 * Never refresh OAuth, resolve credentials, construct a client, or send a request. */
export async function getChatPreloadApi(): Promise<string | null> {
  if (!hasActiveUser()) return null;
  const uid = getActiveUserId();
  const store = loadProfiles();
  const allowed = store.entries.filter(entry => isEntryAllowed(store, entry) && !entryCooldown(entry));
  if (!allowed.length) return null;
  const resolvable = await buildRuntimeModelResolver(allowed);
  if (!isActiveAuthOwner(uid)) return null;
  const entry = allowed.find(entry => resolvable(entry.provider, entry.model));
  if (!entry) return null;
  if (isExternalApiProvider(entry.provider)) {
    const models = await import('../model/core-agent/external-providers');
    if (!isActiveAuthOwner(uid)) return null;
    if (entry.provider === ORKAS_API_PROVIDER) return models.buildOrkasApiModel(entry.model).api;
    if (entry.provider === 'moonshot') return models.buildMoonshotModel(entry.model).api;
    if (entry.provider === 'deepseek') return models.buildDeepSeekModel(entry.model).api;
    if (entry.provider === 'doubao') return models.buildDoubaoModel(entry.model).api;
    const configured = models.buildConfiguredOpenAICompatibleModel(entry.provider, entry.model);
    if (configured) return configured.api;
    const config = customRuntimeConfigFromProfile(store.profiles[entry.profileId]);
    if (!config) return null;
    return (config.protocol === 'anthropic'
      ? models.buildCustomAnthropicModel(entry.model, config)
      : config.protocol === 'responses' ? models.buildCustomResponsesModel(entry.model, config)
        : models.buildCustomOpenAICompatibleModel(entry.model, config)).api;
  }
  const catalog = await ca();
  if (!isActiveAuthOwner(uid)) return null;
  return resolveConfiguredPiModel(catalog, entry.provider, entry.model)?.model.api ?? null;
}

async function entryThinkingLevels(entry: Entry, store: ProfilesFile, userId?: string): Promise<readonly ModelThinkingLevel[]> {
  if (entry.provider === ORKAS_API_PROVIDER) return [];
  if (providerUsesCustomOpenAIConfig(entry.provider)) {
    const profile = store.profiles[entry.profileId];
    const config = customRuntimeConfigFromProfile(profile);
    if (!config || profile?.type !== 'api_key') return [];
    const scope = { ...config, apiKey: profile.key, modelId: entry.model, userCacheKey: providerUserCacheKey(userId) };
    return (await resolveCustomThinkingModel(entry.model, config)).levels
      .filter(level => !customThinkingWasRejected(scope, level));
  }
  if (isExternalApiProvider(entry.provider)) {
    const { buildConfiguredOpenAICompatibleModel, buildDeepSeekModel, buildDoubaoModel, buildRuntimeMoonshotModel } = await import('../model/core-agent/external-providers');
    const model = entry.provider === 'moonshot' ? await buildRuntimeMoonshotModel(entry.model)
      : entry.provider === 'deepseek' ? buildDeepSeekModel(entry.model)
      : entry.provider === 'doubao' ? buildDoubaoModel(entry.model)
      : buildConfiguredOpenAICompatibleModel(entry.provider, entry.model);
    if (!model) return [];
    const thinkingLevelMap = entry.provider === 'deepseek' ? directDeepSeekThinkingMap(entry.model) : undefined;
    return modelThinkingLevels(thinkingLevelMap ? { ...model, thinkingLevelMap } : model);
  }
  const model = resolveConfiguredPiModel(await ca(), entry.provider, entry.model)?.model;
  return model ? modelThinkingLevels(model) : [];
}

function entryThinkingScope(entry: Entry, profiles: ProfilesFile['profiles']): string | undefined {
  if (entry.provider === ORKAS_API_PROVIDER) return undefined;
  if (!providerUsesCustomOpenAIConfig(entry.provider)) return `provider:${entry.provider}`;
  const config = customRuntimeConfigFromProfile(profiles[entry.profileId]);
  if (!config) return undefined;
  const provider = customThinkingProvider(config);
  if (provider) return `provider:${provider}`;
  const identity = `${config.protocol}:${config.baseUrl.replace(/\/+$/, '')}`;
  return `endpoint:${createHash('sha256').update(identity).digest('hex')}`;
}

function savedEntryThinking(entry: Entry, store: ProfilesFile): ModelThinkingLevel | undefined {
  if (!store.thinkingByProvider) return undefined;
  const scope = entryThinkingScope(entry, store.profiles);
  return scope ? store.thinkingByProvider[scope] : undefined;
}

async function effectiveEntryThinking(entry: Entry, store: ProfilesFile, userId?: string): Promise<ModelThinkingLevel | undefined> {
  const saved = savedEntryThinking(entry, store);
  return saved && (await entryThinkingLevels(entry, store, userId)).includes(saved) ? saved : undefined;
}

// Only persistent catalog and policy facts invalidate a choice. Credential
// refresh, cooldowns, context limits and provider outages are run-local.
function agentModelEntry(store: ProfilesFile, selection?: AgentModelSelection | null, candidate?: Entry): Entry | undefined {
  if (!selection || typeof selection.entryId !== 'string' || typeof selection.model !== 'string'
    || !selection.model || selection.model !== selection.model.trim()) return;
  const base = candidate ?? store.entries.find(item => item.entryId === selection.entryId);
  if (!base) return;
  const { provider } = base;
  const { model } = selection;
  if ((provider === ORKAS_API_PROVIDER || providerUsesCustomOpenAIConfig(provider)) && model !== base.model) return;
  if (!isSelectableModel(provider, model) || resolveModelUpgrade(provider, model).upgraded
    || !isModelProviderAllowed(provider, model)) return;
  return { ...base, model };
}

// Manual choices belong to the same encrypted local store as the configured entries.
function commitAgentModel(userId: string, store: ProfilesFile, agentId: string, choice: StoredAgentModel | null) {
  const agentModels = Object.assign(Object.create(null), store.agentModels);
  if (choice) agentModels[agentId] = choice;
  else delete agentModels[agentId];
  saveProfiles({ ...store, agentModels }, userId);
}

function pruneAgentModels(store: ProfilesFile): boolean {
  if (!store.agentModels) return false;
  let changed = false;
  for (const [id, selection] of Object.entries(store.agentModels)) {
    if (!agentModelEntry(store, selection)) {
      delete store.agentModels[id];
      changed = true;
    } else if (selection.thinkingLevel != null && !isModelThinkingLevel(selection.thinkingLevel)) {
      delete selection.thinkingLevel;
      changed = true;
    }
  }
  if (!Object.keys(store.agentModels).length) delete store.agentModels;
  return changed;
}

function agentModelName(entry: Entry): string {
  const name = curatedModelsFor(entry.provider).find(item => item.id === entry.model)?.name || entry.model;
  return name.split('·').map(part => part.trim()).filter(Boolean).pop() || entry.model;
}

// Match the composer's provider/account grouping. Seed each scope from the
// global preference once, then keep it private to this agent. A model's
// supported levels constrain the effective choice, not the saved preference.
function agentThinkingPreference(store: ProfilesFile, agentId: string, entry: Entry) {
  const previous = store.agentModels?.[agentId];
  const previousEntry = agentModelEntry(store, previous);
  const previousScope = previousEntry && entryThinkingScope(previousEntry, store.profiles);
  const scope = entryThinkingScope(entry, store.profiles);
  const otherThinking = { ...previous?.otherThinking };
  // Older bindings did not distinguish a missing level from Default.
  // Leave running turns intact and seed the level on the next selection.
  if (previousScope && previous?.thinkingLevel !== undefined) otherThinking[previousScope] = previous.thinkingLevel;
  const remembered = scope ? otherThinking[scope] : undefined;
  if (scope) delete otherThinking[scope];
  const level = remembered === null || isModelThinkingLevel(remembered)
    ? remembered : savedEntryThinking(entry, store);
  return { level, otherThinking };
}

async function agentModelThinking(entry: Entry, choice: AgentModelSelection, store: ProfilesFile, userId: string) {
  const level = choice.thinkingLevel;
  return isModelThinkingLevel(level) && (await entryThinkingLevels(entry, store, userId)).includes(level) ? level : undefined;
}

function clearMissingAgentModel(turn: AgentModelTurn): void {
  const { userId, agentId, selection } = turn;
  turn.selection = null;
  delete turn.selectedName;
  delete turn.selectedThinkingLevel;
  if (!selection || !isActiveAuthOwner(userId)) return;
  try {
    const store = loadProfiles({ userId, throwOnInvalidExisting: true });
    const models = store.agentModels;
    if (!models) return;
    const current = models[agentId];
    if (!current || current.entryId !== selection.entryId || current.model !== selection.model
      || current.thinkingLevel !== selection.thinkingLevel) return;
    delete models[agentId];
    saveProfiles(store, userId);
  } catch (err) {
    // Permission to try the next configured candidate is independent of
    // whether this account's local preference could be repaired on disk.
    log.warn('failed to clear missing agent model', { error: logErrorSummary(err) });
  }
}

export async function getAgentModel(userId: string, agentId: string) {
  assertActiveAuthOwner(userId);
  const store = await loadProfilesWithRetry(userId);
  const selection = store.agentModels?.[agentId];
  const entry = agentModelEntry(store, selection);
  if (!entry || !selection) return null;
  const thinkingLevel = await agentModelThinking(entry, selection, store, userId);
  assertActiveAuthOwner(userId);
  return { entryId: entry.entryId, model: entry.model, modelName: agentModelName(entry), thinkingLevel };
}

export async function setAgentModel(userId: string, agentId: string, selection: AgentModelSelection | null) {
  assertActiveAuthOwner(userId);
  if (typeof agentId !== 'string' || !agentId.trim() || agentId.length > 256) throw modelNotAvailableError();
  const store = loadProfiles({ userId, throwOnInvalidExisting: true });
  if (selection === null) {
    commitAgentModel(userId, store, agentId, null);
    return null;
  }
  const snapshot = JSON.stringify(store);
  const entry = agentModelEntry(store, selection);
  if (!entry || !isEntryAllowed(store, entry)) throw modelNotAvailableError();
  await assertRuntimeSelectableModel(entry.provider, entry.model);
  const { level, otherThinking } = agentThinkingPreference(store, agentId, entry);
  const requested = selection.thinkingLevel === undefined ? level : selection.thinkingLevel;
  const saved: StoredAgentModel = {
    entryId: entry.entryId, model: entry.model,
    thinkingLevel: requested ?? null,
    ...(Object.keys(otherThinking).length ? { otherThinking } : {}),
  };
  const thinkingLevel = await agentModelThinking(entry, saved, store, userId);
  if (selection.thinkingLevel != null && selection.thinkingLevel !== thinkingLevel) throw modelNotAvailableError();
  assertAuthStoreUnchanged(userId, snapshot);
  commitAgentModel(userId, store, agentId, saved);
  return { entryId: entry.entryId, model: entry.model, modelName: agentModelName(entry), thinkingLevel };
}

export async function getEntryThinking(userId: string, entryId: string, agentModel?: { agentId: string; model: string }) {
  assertActiveAuthOwner(userId);
  const store = await loadProfilesWithRetry(userId);
  const entry = agentModel
    ? agentModelEntry(store, { entryId, model: agentModel.model })
    : store.entries.find(item => item.entryId === entryId);
  if (!entry || !isEntryAllowed(store, entry)) throw modelNotAvailableError();
  const levels = await entryThinkingLevels(entry, store, userId);
  assertActiveAuthOwner(userId);
  const saved = agentModel
    ? agentThinkingPreference(store, agentModel.agentId, entry).level
    : savedEntryThinking(entry, store);
  return { model: entry.model, levels, level: saved && levels.includes(saved) ? saved : null };
}

export async function setEntryThinking(userId: string, entryId: string, model: string, level: unknown) {
  assertActiveAuthOwner(userId);
  const store = loadProfiles({ userId, throwOnInvalidExisting: true });
  const snapshot = JSON.stringify(store);
  const entry = store.entries.find(item => item.entryId === entryId);
  if (!entry || entry.model !== model || !isEntryAllowed(store, entry)) throw modelNotAvailableError();
  const scope = entryThinkingScope(entry, store.profiles);
  if (!scope) throw modelNotAvailableError();
  if (level !== null && (!isModelThinkingLevel(level) || !(await entryThinkingLevels(entry, store, userId)).includes(level))) {
    throw modelNotAvailableError();
  }
  const next = isModelThinkingLevel(level) ? level : null;
  store.thinkingByProvider ??= {};
  if (next) store.thinkingByProvider[scope] = next;
  else delete store.thinkingByProvider[scope];
  const updates = await Promise.all(store.entries
    .filter(item => entryThinkingScope(item, store.profiles) === scope)
    .map(async item => ({ entryId: item.entryId, model: item.model,
      level: item === entry ? next : (await effectiveEntryThinking(item, store, userId)) ?? null })));
  assertAuthStoreUnchanged(userId, snapshot);
  saveProfiles(store, userId);
  return { level: next, updates };
}

export async function listEntries(
  opts: { includeUnavailable?: boolean } = {},
): Promise<{ entries: EntryView[] }> {
  const owner = hasActiveUser() ? getActiveUserId() : undefined;
  const store = await loadProfilesWithRetry(owner);
  const runtimeResolvable = await buildRuntimeModelResolver(store.entries);
  const lookup = await buildModelNameLookup();
  const entries = await Promise.all(store.entries
      .filter(entry => entry.provider !== ORKAS_API_PROVIDER || entry.model !== ORKAS_API_MAX_MODEL
        || isSelectableModel(entry.provider, entry.model))
      .filter((entry) => (
        opts.includeUnavailable === true
        || (isEntryAllowed(store, entry) && runtimeResolvable(entry.provider, entry.model))
      ))
      .map(async (entry) => entryToView(
        entry, store, lookup, runtimeResolvable(entry.provider, entry.model),
        entryContextWindowTooSmall(store, entry, runtimeResolvable),
        await effectiveEntryThinking(entry, store, owner),
      )));
  if (owner) assertActiveAuthOwner(owner);
  return { entries };
}

/** Composer model list for the open-source build. Every visible row is a
 * locally configured, runtime-selectable entry, so it shares the same filter
 * as the normal rotation list returned by listEntries(). */
export async function listComposerEntries(): Promise<{ entries: EntryView[] }> {
  return listEntries();
}

export async function addEntry({
  provider,
  model,
  profileId,
}: { provider: string; model: string; profileId: string }): Promise<{ entryId: string }> {
  const userId = getActiveUserId();
  const p = String(provider || '').trim();
  const m = resolveModelUpgrade(p, String(model || '').trim()).modelId;
  const pid = String(profileId || '').trim();
  if (!p || !m || !pid) throw new Error('provider / model / profileId required');
  assertModelProviderAllowed(p, m);
  await assertRuntimeSelectableModel(p, m);
  assertActiveAuthOwner(userId);
  const store = loadProfiles({ throwOnInvalidExisting: true, userId });
  if (!store.profiles[pid]) throw new Error('profile not found');
  if (store.profiles[pid].provider !== p) throw new Error('profile does not belong to provider');

  // Deduplicate: if an entry with the same (provider, model, profileId)
  // already exists, don't create a second one. Returning the existing id
  // keeps the UI idempotent under double-click.
  const existing = store.entries.find((e) => e.provider === p && e.model === m && e.profileId === pid);
  if (existing) return { entryId: existing.entryId };

  const entryId = nextEntryId();
  const now = Date.now();
  store.entries.unshift({
    entryId,
    provider: p,
    model: m,
    profileId: pid,
    lastUsed: 0,
    createdAt: now,
  });
  saveProfiles(store, userId);
  invalidateCoreAgentRunner();
  return { entryId };
}

export async function updateEntryModel(entryId: string, model: string): Promise<{ entryId: string; model: string; thinkingLevel?: ModelThinkingLevel }> {
  const userId = getActiveUserId();
  const id = String(entryId || '').trim();
  const rawModel = String(model || '').trim();
  if (!id || !rawModel) throw new Error('entryId and model required');
  const store = loadProfiles({ throwOnInvalidExisting: true, userId });
  const snapshot = JSON.stringify(store);
  const target = store.entries.find((e) => e.entryId === id);
  if (!target) throw new Error('entry not found');
  const m = resolveModelUpgrade(target.provider, rawModel).modelId;
  if (providerUsesCustomOpenAIConfig(target.provider) && m !== target.model) {
    throw new Error('custom endpoint model is fixed');
  }
  assertModelProviderAllowed(target.provider, m);
  await assertRuntimeSelectableModel(target.provider, m);
  // Deduplicate: if another entry with the same (provider, model, profileId)
  // already exists, removing the target makes the priority list cleaner.
  const collision = store.entries.find(
    (e) => e.entryId !== id && e.provider === target.provider && e.model === m && e.profileId === target.profileId,
  );
  if (collision) throw new Error('same (provider, model, profile) entry already exists');
  target.model = m;
  const thinkingLevel = await effectiveEntryThinking(target, store, userId);
  assertAuthStoreUnchanged(userId, snapshot);
  saveProfiles(store, userId);
  invalidateCoreAgentRunner();
  return { entryId: id, model: m, ...(thinkingLevel ? { thinkingLevel } : {}) };
}

export async function removeEntry(entryId: string): Promise<{ removed: boolean }> {
  const id = String(entryId || '').trim();
  if (!id) throw new Error('entryId required');
  const store = loadProfiles({ throwOnInvalidExisting: true });
  const before = store.entries.length;
  store.entries = store.entries.filter((e) => e.entryId !== id);
  if (store.entries.length === before) return { removed: false };
  saveProfiles(store);
  invalidateCoreAgentRunner();
  return { removed: true };
}

export async function reorderEntries(orderedIds: string[]): Promise<{ entries: EntryView[] }> {
  if (!Array.isArray(orderedIds)) throw new Error('orderedIds must be an array');
  const userId = getActiveUserId();
  const store = loadProfiles({ throwOnInvalidExisting: true, userId });
  const snapshot = JSON.stringify(store);
  const runtimeResolvable = await buildRuntimeModelResolver(store.entries);
  assertAuthStoreUnchanged(userId, snapshot);
  const byId = new Map(store.entries.map((e) => [e.entryId, e]));
  const requested = new Set<string>();
  const reorderedSubset: Entry[] = [];
  for (const id of orderedIds) {
    const normalized = String(id);
    const e = byId.get(normalized);
    if (
      e
      && isEntryAllowed(store, e)
      && runtimeResolvable(e.provider, e.model)
      && !requested.has(normalized)
    ) {
      requested.add(normalized);
      reorderedSubset.push(e);
    }
  }
  let subsetIndex = 0;
  store.entries = store.entries.map((entry) => (
    requested.has(entry.entryId) ? reorderedSubset[subsetIndex++] : entry
  ));
  saveProfiles(store, userId);
  invalidateCoreAgentRunner();
  const lookup = await buildModelNameLookup();
  return {
    entries: await Promise.all(store.entries.map(async entry => entryToView(
      entry, store, lookup, runtimeResolvable(entry.provider, entry.model),
      entryContextWindowTooSmall(store, entry, runtimeResolvable),
      await effectiveEntryThinking(entry, store, userId),
    ))),
  };
}

/** Promote one configured entry to the active slot, optionally choosing a
 * different model for that same user-owned credential first. */
export async function selectEntry(
  entryId: string,
  requestedModel?: string,
): Promise<{ entries: EntryView[] }> {
  const userId = getActiveUserId();
  const id = String(entryId || '').trim();
  if (!id) throw new Error('entryId required');
  const store = loadProfiles({ throwOnInvalidExisting: true, userId });
  const snapshot = JSON.stringify(store);
  const selected = store.entries.find((entry) => entry.entryId === id);
  if (!selected) throw modelNotAvailableError();

  const rawModel = String(requestedModel || '').trim();
  if (rawModel && rawModel !== selected.model) {
    if (providerUsesCustomOpenAIConfig(selected.provider)) {
      throw new Error('custom endpoint model is fixed');
    }
    const model = resolveModelUpgrade(selected.provider, rawModel).modelId;
    assertModelProviderAllowed(selected.provider, model);
    await assertRuntimeSelectableModel(selected.provider, model);
    const collision = store.entries.find((entry) => (
      entry.entryId !== id
      && entry.provider === selected.provider
      && entry.model === model
      && entry.profileId === selected.profileId
    ));
    if (collision) throw new Error('same (provider, model, profile) entry already exists');
    selected.model = model;
  }
  const runtimeResolvable = await buildRuntimeModelResolver(store.entries);
  assertAuthStoreUnchanged(userId, snapshot);
  if (
    !isEntryAllowed(store, selected)
    || !runtimeResolvable(selected.provider, selected.model)
  ) throw modelNotAvailableError(entryContextWindowTooSmall(store, selected, runtimeResolvable));

  const runnable = store.entries.filter((entry) => (
    isEntryAllowed(store, entry) && runtimeResolvable(entry.provider, entry.model)
  ));
  const ordered = [selected, ...runnable.filter((entry) => entry.entryId !== id)];
  const runnableIds = new Set(runnable.map((entry) => entry.entryId));
  let orderedIndex = 0;
  store.entries = store.entries.map((entry) => (
    runnableIds.has(entry.entryId) ? ordered[orderedIndex++] : entry
  ));
  saveProfiles(store, userId);
  invalidateCoreAgentRunner();

  const lookup = await buildModelNameLookup();
  const entries = await Promise.all(store.entries.filter((entry) => (
    isEntryAllowed(store, entry) && runtimeResolvable(entry.provider, entry.model)
  )).map(async (entry) => entryToView(entry, store, lookup, true, false,
    await effectiveEntryThinking(entry, store, userId))));
  assertActiveAuthOwner(userId);
  return { entries };
}

// ── OAuth flow orchestration ─────────────────────────────────────────────

interface FlowPrompt { message: string; placeholder?: string; allowEmpty?: boolean }

type FlowStatus =
  | { kind: 'starting' }
  | { kind: 'awaiting_auth'; url: string; instructions?: string; usesCallbackServer?: boolean }
  | { kind: 'awaiting_input'; prompt: FlowPrompt }
  | { kind: 'progress'; message: string }
  | { kind: 'done'; profileId: string }
  | { kind: 'error'; error: string };

interface Flow {
  flowId: string;
  userId: string;
  provider: string;
  label: string;
  status: FlowStatus;
  /** Resolves pi-ai's late-stage `onPrompt` (server never received a callback). */
  pendingInputResolver?: (value: string) => void;
  /** Resolves pi-ai's early-stage `onManualCodeInput` race — raced against the
   *  browser-callback server. Lets users either authorize in the browser OR
   *  paste the code, whichever they prefer. */
  manualInputResolver?: (value: string) => void;
  abortController: AbortController;
}

const flows = new Map<string, Flow>();
let _flowCounter = 0;

function isActiveAuthOwner(userId: string): boolean {
  return hasActiveUser() && getActiveUserId() === userId;
}

function assertAuthStoreUnchanged(userId: string, snapshot: string): void {
  assertActiveAuthOwner(userId);
  const current = loadProfiles({ throwOnInvalidExisting: true, userId });
  if (JSON.stringify(current) !== snapshot) throw modelNotAvailableError();
}

function assertActiveAuthOwner(userId: string): void {
  if (!isActiveAuthOwner(userId)) throw modelNotAvailableError();
}

function isLiveOAuthFlow(flow: Flow): boolean {
  return flows.get(flow.flowId) === flow
    && !flow.abortController.signal.aborted
    && isActiveAuthOwner(flow.userId);
}

function ownedOAuthFlow(flowId: string): Flow | undefined {
  const flow = flows.get(flowId);
  return flow && isActiveAuthOwner(flow.userId) ? flow : undefined;
}

function nextFlowId(): string {
  _flowCounter = (_flowCounter + 1) % 100000;
  return `oauth-${Date.now().toString(36)}-${_flowCounter}`;
}

/**
 * Try to extract a user-friendly label from OAuth credentials.
 *
 * Precedence (first non-empty wins):
 *   1. Credential `email` field, if provider populates it (local-part only).
 *   2. JWT payload `email` / `https://api.openai.com/profile.email`
 *      (OpenAI Codex tokens carry this).
 *   3. `accountId` prefix (first 8 chars).
 *
 * Returns '' when nothing usable is found; caller falls back to autoLabel().
 */
function deriveOAuthLabel(creds: Record<string, unknown>): string {
  const directEmail = (creds as any).email;
  if (typeof directEmail === 'string' && directEmail.includes('@')) {
    return directEmail.split('@')[0];
  }
  const access = (creds as any).access;
  if (typeof access === 'string') {
    try {
      const parts = access.split('.');
      if (parts.length >= 2) {
        const padded = parts[1] + '='.repeat((4 - parts[1].length % 4) % 4);
        const b64 = padded.replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'));
        const profile = payload?.['https://api.openai.com/profile'];
        const email = profile?.email || payload?.email;
        if (typeof email === 'string' && email.includes('@')) {
          return email.split('@')[0];
        }
      }
    } catch { /* token wasn't a readable JWT */ }
  }
  const accountId = (creds as any).accountId;
  if (typeof accountId === 'string' && accountId.length) {
    return accountId.slice(0, 8);
  }
  return '';
}

/**
 * Open a user-clicked URL in its platform-native handler (browser, mail,
 * phone, etc.) instead of Electron's BrowserWindow. The validator is strict
 * because shell.openExternal delegates to OS applications.
 */
export function openExternalUrl(url: string): { ok: boolean; error?: string } {
  const raw = String(url || '').trim();
  if (!raw) return { ok: false, error: 'url required' };
  const target = safeExternalUserActionUrl(raw);
  if (!target) return { ok: false, error: 'url must be a safe external link' };
  // Electron's shell.openExternal is the official cross-platform API:
  // macOS uses open(1), Windows uses ShellExecuteW, Linux uses
  // xdg-open — supersedes our old hand-rolled shell commands (Windows
  // cmd's `start "" "url"` quoting was prone to breaking under exec()).
  shell.openExternal(target).catch((err: unknown) => {
    log.warn('openExternal failed:', (err as Error)?.message || String(err));
  });
  return { ok: true };
}

export async function startOAuth(
  providerId: string,
  label?: string,
): Promise<{ flowId: string; status: FlowStatus }> {
  const userId = getActiveUserId();
  const id = String(providerId || '').trim();
  if (!id) throw new Error('provider required');
  const oauth = await piOauth();
  const provider = await oauth.getOAuthProvider(id);
  assertActiveAuthOwner(userId);
  if (!provider) {
    const hint = _minimaxRegisterError && id.startsWith('minimax-portal')
      ? t('oauth.minimax.register_error_hint', { message: _minimaxRegisterError })
      : '';
    throw new Error(`provider "${id}" does not support OAuth${hint}`);
  }

  const flowId = nextFlowId();
  const chosenLabel = label ? sanitizeLabel(label) : autoLabel(loadProfiles({ throwOnInvalidExisting: true }), id);
  // Device-code style flows (MiniMax) don't bind a local port — the UI must
  // hide its "paste callback URL" input in that case.
  const usesCallbackServer = provider.usesCallbackServer !== false;
  const flow: Flow = {
    flowId,
    userId,
    provider: id,
    label: chosenLabel,
    status: { kind: 'starting' },
    abortController: new AbortController(),
  };
  flows.set(flowId, flow);

  provider
    .login({
      signal: flow.abortController.signal,
      onAuth: (info) => {
        if (!isLiveOAuthFlow(flow)) return;
        flow.status = {
          kind: 'awaiting_auth',
          url: info.url,
          instructions: info.instructions,
          usesCallbackServer,
        };
        // Auto-open the user's system default browser. If this fails the
        // renderer still shows the URL + "copy link" button as a fallback.
        openExternalUrl(info.url);
      },
      onDeviceCode: (info) => {
        if (!isLiveOAuthFlow(flow)) return;
        const details = [`Code: ${info.userCode}`];
        if (info.expiresInSeconds) details.push(`Expires in ${info.expiresInSeconds} seconds.`);
        flow.status = {
          kind: 'awaiting_auth',
          url: info.verificationUri,
          instructions: details.join('\n'),
          usesCallbackServer: false,
        };
        openExternalUrl(info.verificationUri);
      },
      onPrompt: async (prompt) => {
        if (!isLiveOAuthFlow(flow)) return '';
        flow.status = {
          kind: 'awaiting_input',
          prompt: {
            message: prompt.message,
            placeholder: prompt.placeholder,
            allowEmpty: prompt.allowEmpty,
          },
        };
        return new Promise<string>((resolve) => {
          flow.pendingInputResolver = (val) => {
            flow.pendingInputResolver = undefined;
            resolve(val);
          };
        });
      },
      // Race the browser-callback server against a manual-paste input. Two
      // benefits:
      //   1. The "paste" text box shows up in the UI alongside the URL,
      //      so users who run into a redirect problem (wrong browser,
      //      corporate proxy, stale port) can still finish by pasting the
      //      redirect URL they see after authorizing.
      //   2. Gives us a cancel handle — resolving this promise on cancel
      //      lets pi-ai drain out of `server.waitForCode()` and reach the
      //      `finally { server.close() }` block, so port 1455 gets freed
      //      instead of leaking.
      onManualCodeInput: () => !isLiveOAuthFlow(flow) ? Promise.resolve('') : new Promise<string>((resolve) => {
        flow.manualInputResolver = (val) => {
          flow.manualInputResolver = undefined;
          resolve(val);
        };
      }),
      onSelect: async (prompt) => {
        if (!isLiveOAuthFlow(flow)) return undefined;
        const selected = prompt.options[0];
        flow.status = {
          kind: 'progress',
          message: selected ? `${prompt.message} ${selected.label}` : prompt.message,
        };
        return selected?.id;
      },
      onProgress: (message) => {
        if (!isLiveOAuthFlow(flow)) return;
        flow.status = { kind: 'progress', message };
      },
    })
    .then((credentials) => {
      if (!isLiveOAuthFlow(flow)) {
        if (!flow.abortController.signal.aborted) flow.status = { kind: 'error', error: 'cancelled' };
        return;
      }
      const store = loadProfiles({ throwOnInvalidExisting: true });
      // Prefer a human-identifiable label from the token if the caller
      // didn't supply one — email local-part, then accountId prefix —
      // so multi-account rows don't all read "default".
      const derived = !label ? deriveOAuthLabel(credentials) : '';
      let finalLabel = derived ? sanitizeLabel(derived) : chosenLabel;
      if (store.profiles[makeProfileId(id, finalLabel)]) {
        finalLabel = `${finalLabel}-${Date.now().toString(36).slice(-4)}`;
      }
      const pid = makeProfileId(id, finalLabel);
      const now = Date.now();
      store.profiles[pid] = {
        type: 'oauth',
        provider: id,
        label: finalLabel,
        access: credentials.access,
        refresh: credentials.refresh,
        expires: credentials.expires,
        createdAt: now,
        lastUsed: 0,
        ...Object.fromEntries(
          Object.entries(credentials).filter(([k]) =>
            !['access', 'refresh', 'expires'].includes(k),
          ),
        ),
      };
      saveProfiles(store);
      invalidateCoreAgentRunner();
      flow.status = { kind: 'done', profileId: pid };
    })
    .catch((err: unknown) => {
      if (flow.abortController.signal.aborted) return;
      if (!isActiveAuthOwner(userId)) {
        flow.status = { kind: 'error', error: 'cancelled' };
        return;
      }
      // Upstream exceptions can contain token responses and redirect data.
      // An empty detail selects the Renderer's existing localized failure copy.
      log.warn('oauth authorization failed', { provider: id, error: logErrorSummary(err) });
      flow.status = { kind: 'error', error: '' };
    });

  return { flowId, status: flow.status };
}

export function pollOAuthFlow(flowId: string): { status: FlowStatus } {
  const flow = ownedOAuthFlow(flowId);
  if (!flow) return { status: { kind: 'error', error: 'unknown flow' } };
  return { status: flow.status };
}

export function submitOAuthInput(flowId: string, value: string): { ok: boolean } {
  const flow = ownedOAuthFlow(flowId);
  if (!flow) return { ok: false };
  const val = String(value ?? '');
  // Prefer the late-stage `onPrompt` resolver if active (bind failed), else
  // feed the early-stage `onManualCodeInput` race (bind succeeded — racing
  // against the browser callback).
  const resolver = flow.pendingInputResolver || flow.manualInputResolver;
  if (!resolver) return { ok: false };
  flow.status = { kind: 'progress', message: t('auth.progress.processing') };
  resolver(val);
  return { ok: true };
}

export function cancelOAuthFlow(flowId: string): { ok: boolean } {
  const flow = ownedOAuthFlow(flowId);
  if (!flow) return { ok: false };
  try { flow.abortController.abort(); } catch { /* noop */ }
  // Resolve both resolvers with empty string so pi-ai's flow drains out,
  // hits its `finally { server.close() }` and releases port 1455. Without
  // this a cancel mid-auth would leave the HTTP server bound and break
  // subsequent OAuth attempts.
  if (flow.pendingInputResolver) {
    try { flow.pendingInputResolver(''); } catch { /* noop */ }
  }
  if (flow.manualInputResolver) {
    try { flow.manualInputResolver(''); } catch { /* noop */ }
  }
  flow.status = { kind: 'error', error: 'cancelled' };
  setTimeout(() => flows.delete(flowId), 5000);
  return { ok: true };
}

// ── Chat entry picker (runner integration) ───────────────────────────────

/** Only a response for the current key may change its shared cooldown. */
export function isCurrentChatApiKey(userId: string | undefined, choice: ChatEntryChoice): boolean {
  if (!hasActiveUser() || (userId && !isActiveAuthOwner(userId))) return false;
  if (choice.apiKeyRevision === apiKeyRevision) return true;
  const current = loadProfiles({ userId }).profiles[choice.profileId];
  return current?.type === 'api_key' && current.key === choice.apiKey;
}

export interface ChatEntryChoice {
  onModelNotFound?: () => void;
  apiKeyRevision?: number;
  entryId: string;
  profileId: string;
  cooldownProbe?: true;
  provider: string;
  model: string;
  apiKey: string;
  customConfig?: CustomOpenAICompatibleRuntimeConfig;
  refreshApiKey?: (rejectedApiKey: string) => Promise<string | undefined>;
  thinkingLevel?: ModelThinkingLevel;
}

/**
 * Resolve the usable `apiKey` for an entry (returns undefined if the
 * profile is gone, the OAuth token expired and refresh fails, etc.).
 */
async function resolveEntryApiKey(store: ProfilesFile, entry: Entry, userId: string): Promise<string | undefined> {
  if (!isActiveAuthOwner(userId)) return undefined;
  const prof = store.profiles[entry.profileId];
  if (!prof || !isStoredProfileAllowed(prof)) return undefined;
  if (prof.type === 'api_key') return prof.key;
  if (Date.now() < prof.expires) {
    clearOAuthRefreshFailure(entry.profileId);
    return prof.access;
  }
  try {
    const refreshed = await refreshOAuthProfile(entry.profileId, userId);
    if (!isActiveAuthOwner(userId)) return undefined;
    if (!refreshed) rememberOAuthRefreshFailure(entry.profileId, prof, userId);
    return refreshed;
  } catch (err) {
    if (!isActiveAuthOwner(userId)) return undefined;
    rememberOAuthRefreshFailure(entry.profileId, prof, userId);
    log.warn('OAuth refresh failed', { profileId: entry.profileId, error: logErrorSummary(err) });
    return undefined;
  }
}

// ── Api-key-only entry listing (broader-API features) ───────────────────
//
// Image generation, TTS, embeddings, file management, etc. are HTTP
// endpoints that sit on each provider's broader API surface — NOT the
// chat-completions endpoint that OAuth tokens are scoped to. None of the
// OAuth surfaces we ship (Anthropic Pro/Max, OpenAI Codex, Gemini CLI,
// Antigravity, MiniMax Portal, GitHub Copilot) can reach these endpoints,
// either because the token scope excludes them or because the provider's
// ToS forbids re-use outside the OAuth app's own surface.
//
// Callers that need such an endpoint use this helper to scan only the
// api-key entries, then match the provider against their own capability
// table (e.g. `provider_catalog.IMAGE_GEN_BY_PROVIDER`).

export interface ApiKeyEntryChoice {
  entryId: string;
  profileId: string;
  provider: string;
  /** The user's chat model on this entry — exposed so callers can log
   *  what entry they picked. NOT what the broader-API feature dispatches
   *  to (image gen has its own fixed model id, etc.). */
  model: string;
  apiKey: string;
}

export function listApiKeyEntries(): ApiKeyEntryChoice[] {
  const store = loadProfiles();
  const out: ApiKeyEntryChoice[] = [];
  for (const e of store.entries) {
    const prof = store.profiles[e.profileId];
    if (!isEntryAllowed(store, e) || !isStoredProfileAllowed(prof)) continue;
    if (prof.type !== 'api_key') continue;
    out.push({
      entryId: e.entryId,
      profileId: e.profileId,
      provider: e.provider,
      model: e.model,
      apiKey: prof.key,
    });
  }
  return out;
}

/**
 * Bump `lastUsed` on a specific entry (re-reads the store to avoid
 * clobbering concurrent writes). Safe no-op if the entry disappeared.
 */
export function bumpEntryLastUsed(entryId: string): void {
  try {
    const fresh = loadProfiles({ throwOnInvalidExisting: true });
    const target = fresh.entries.find((e) => e.entryId === entryId);
    if (target) {
      target.lastUsed = Date.now();
      saveProfiles(fresh);
    }
  } catch (err) {
    // Usage bookkeeping is best-effort. Never overwrite an unreadable store,
    // and never fail an otherwise successful model run for this timestamp.
    log.warn('failed to persist model entry usage', { error: logErrorSummary(err) });
  }
}

/**
 * Return the ordered list of usable entries for the current chat request.
 * Entry order = user-controlled drag order in the settings UI (entries[0]
 * is the primary, the rest are fallbacks). Rotation goes **across** the
 * entire list — not just within a `(provider, model)` group. Primary 401
 * can fall back to a completely different provider+model if that's how
 * the user arranged their list.
 *
 * Credentials retain user order even when they share provider and model.
 *
 * Skips:
 *   - entries whose profile was deleted
 *   - entries whose OAuth expired without a working refresh
 *   - entries in the cooldown map (`profile-cooldown.ts`)
 *
 * Returns `[]` when no entry at all is usable.
 *
 * Does NOT bump `lastUsed` — that's the caller's job (rotating-provider
 * bumps the winning candidate via `onSuccess`).
 */
export async function pickChatEntryGroup(options: {
  agentModel?: AgentModelTurn;
  onSkippedAhead?: (entry: { provider: string; model: string; reason: CooldownEntry['kind'] | 'auth' }) => void;
  retryLocalCooldown?: boolean;
} = {}): Promise<ChatEntryChoice[]> {
  if (!hasActiveUser()) return [];
  const userId = getActiveUserId();
  const turn = options.agentModel;
  if (turn && turn.userId !== userId) return [];
  const revision = apiKeyRevision;
  let store: ProfilesFile;
  try {
    store = await loadProfilesWithRetry(userId);
  } catch (error) {
    if (!isActiveAuthOwner(userId)) return [];
    throw error;
  }
  if (!isActiveAuthOwner(userId)) return [];
  if (turn && turn.selection === undefined) turn.selection = store.agentModels?.[turn.agentId] ?? null;
  const pinned = agentModelEntry(store, turn?.selection);
  if (turn) {
    delete turn.selectedThinkingLevel;
    if (pinned) turn.selectedName = agentModelName(pinned);
    else delete turn.selectedName;
  }
  // Keep the global version as a fallback if the agent chose a different
  // version on the same account. Never retry an identical candidate.
  const ordered = pinned ? [pinned, ...store.entries.filter(entry =>
    entry.profileId !== pinned.profileId || entry.provider !== pinned.provider || entry.model !== pinned.model,
  )] : store.entries;
  if (!ordered.length) return [];
  const runtimeResolvable = await buildRuntimeModelResolver(ordered);
  if (!isActiveAuthOwner(userId)) return [];

  const choices: ChatEntryChoice[] = [];
  const locallyCooled: Entry[] = [];
  // One OAuth profile can back several model entries. Resolve it once per
  // picker pass so an expired profile performs one refresh-token exchange,
  // not one sequential exchange per configured model.
  const resolvedApiKeys = new Map<string, Promise<string | undefined>>();
  const skipAhead = (entry: Entry, reason: CooldownEntry['kind'] | 'auth'): void => {
    if (!choices.length) options.onSkippedAhead?.({ provider: entry.provider, model: entry.model, reason });
  };
  const resolveChoice = async (entry: Entry, cooldownProbe = false): Promise<void> => {
    let apiKeyPromise = resolvedApiKeys.get(entry.profileId);
    if (!apiKeyPromise) {
      apiKeyPromise = resolveEntryApiKey(store, entry, userId);
      resolvedApiKeys.set(entry.profileId, apiKeyPromise);
    }
    const apiKey = await apiKeyPromise;
    if (!isActiveAuthOwner(userId)) return;
    if (!apiKey) {
      skipAhead(entry, 'auth');
      return;
    }
    const customConfig = customRuntimeConfigFromProfile(store.profiles[entry.profileId]);
    const thinkingLevel = entry === pinned && turn?.selection
      ? await agentModelThinking(entry, turn.selection, store, userId)
      : await effectiveEntryThinking(entry, store, userId);
    if (entry === pinned && turn && thinkingLevel) turn.selectedThinkingLevel = thinkingLevel;
    if (!isActiveAuthOwner(userId)) return;
    choices.push({
      ...(entry === pinned && turn ? { onModelNotFound: () => clearMissingAgentModel(turn) } : {}),
      ...(store.profiles[entry.profileId]?.type === 'api_key' ? { apiKeyRevision: revision } : {}),
      entryId: entry.entryId,
      profileId: entry.profileId,
      ...(cooldownProbe ? { cooldownProbe: true as const } : {}),
      provider: entry.provider,
      model: entry.model,
      apiKey,
      ...(store.profiles[entry.profileId]?.type === 'oauth' ? {
        refreshApiKey: (rejectedApiKey: string) => refreshOAuthProfileAfterAuthFailure(entry.profileId, rejectedApiKey, userId),
      } : {}),
      ...(customConfig ? { customConfig } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    });
  };
  for (const entry of ordered) {
    if (!isEntryAllowed(store, entry)) {
      log.info(`skipping disabled provider/model ${entry.provider}/${entry.model}`);
      skipAhead(entry, 'unavailable');
      continue;
    }
    if (!runtimeResolvable(entry.provider, entry.model)) {
      log.info(`skipping unresolved provider/model ${entry.provider}/${entry.model}`);
      skipAhead(entry, 'unavailable');
      continue;
    }
    const cooldownId = entry.profileId;
    const cooldown = entryCooldown(entry);
    if (cooldown) {
      log.info(`skipping cooled-down model credential ${cooldownId}`);
      if (options.retryLocalCooldown && !cooldown.providerWait && cooldown.kind !== 'rate_limit') locallyCooled.push(entry);
      skipAhead(entry, cooldown.kind);
      continue;
    }
    await resolveChoice(entry);
    if (!isActiveAuthOwner(userId)) return [];
  }
  if (!choices.length) {
    for (const entry of locallyCooled) {
      const cooldown = entryCooldown(entry);
      if (cooldown?.providerWait || cooldown?.kind === 'rate_limit') continue;
      await resolveChoice(entry, true);
      if (!isActiveAuthOwner(userId)) return [];
    }
  }
  return choices;
}

/**
 * Pick the next chat entry respecting user priority. Thin wrapper over
 * `pickChatEntryGroup` that returns the top candidate (first group,
 * user order). Selection is read-only; completed requests own usage updates. Callers that
 * want rotation (runner.ts's chat path) use `pickChatEntryGroup` directly;
 * callers that only need one key (testConnection with provider-only mode)
 * keep using this.
 *
 * Returns null if no group has a usable candidate.
 */
export async function pickChatEntry(): Promise<ChatEntryChoice | null> {
  const group = await pickChatEntryGroup();
  if (group.length === 0) return null;
  return group[0];
}

/** Retained for one legacy caller (testConnection with a specific provider). */
export async function pickRotationKey(providerId: string): Promise<{
  profileId: string;
  provider: string;
  label: string;
  apiKey: string;
  customConfig?: CustomOpenAICompatibleRuntimeConfig;
} | null> {
  const id = String(providerId || '').trim();
  if (!id) return null;
  if (!isModelProviderAllowed(id)) return null;
  const userId = getActiveUserId();
  const store = loadProfiles({ throwOnInvalidExisting: true, userId });
  const candidates = Object.entries(store.profiles)
    .filter(([, p]) => p.provider === id)
    .sort(([, a], [, b]) => (a.lastUsed || 0) - (b.lastUsed || 0));
  for (const [pid, prof] of candidates) {
    if (isCooledDown(pid)) {
      log.info(`skipping cooled-down profile ${pid}`);
      continue;
    }
    let apiKey: string | undefined;
    if (prof.type === 'api_key') apiKey = prof.key;
    else if (Date.now() < prof.expires) apiKey = prof.access;
    else apiKey = await refreshOAuthProfile(pid, userId).catch(() => undefined);
    if (!isActiveAuthOwner(userId)) return null;
    if (!apiKey) continue;
    const customConfig = customRuntimeConfigFromProfile(prof);
    if (providerUsesCustomOpenAIConfig(id) && !customConfig) continue;
    const fresh = loadProfiles({ throwOnInvalidExisting: true, userId });
    const target = fresh.profiles[pid];
    if (target) { target.lastUsed = Date.now(); saveProfiles(fresh, userId); }
    return {
      profileId: pid,
      provider: id,
      label: prof.label,
      apiKey,
      ...(customConfig ? { customConfig } : {}),
    };
  }
  return null;
}

// A rotating credential is shared by chat and connection probes. Keep one
// exchange per exact owner/credential; reauthorization supersedes older grants.
const oauthRefreshInFlight = new Map<string, Promise<string | undefined>>();

function oauthCredentialFingerprint(prof: OAuthProfile): string {
  return createHash('sha256').update(JSON.stringify([
    prof.provider, prof.access, prof.refresh, prof.expires,
  ])).digest('hex');
}

function isSameOAuthCredential(target: StoredProfile | undefined, expected: OAuthProfile): target is OAuthProfile {
  return target?.type === 'oauth'
    && oauthCredentialFingerprint(target) === oauthCredentialFingerprint(expected);
}

function refreshOAuthProfile(profileId: string, userId = getActiveUserId()): Promise<string | undefined> {
  if (!isActiveAuthOwner(userId)) return Promise.resolve(undefined);
  const prof = loadProfiles({ userId }).profiles[profileId];
  if (!prof || prof.type !== 'oauth') return Promise.resolve(undefined);
  const key = JSON.stringify([userId, profileId, oauthCredentialFingerprint(prof)]);
  const existing = oauthRefreshInFlight.get(key);
  if (existing) return existing;
  const pending = performOAuthProfileRefresh(profileId, userId, prof);
  oauthRefreshInFlight.set(key, pending);
  const clearPending = () => {
    if (oauthRefreshInFlight.get(key) === pending) oauthRefreshInFlight.delete(key);
  };
  pending.then(clearPending, clearPending);
  return pending;
}

async function performOAuthProfileRefresh(
  profileId: string,
  userId: string,
  prof: OAuthProfile,
): Promise<string | undefined> {
  let oauth: PiOauthModule;
  try {
    oauth = await piOauth();
  } catch (err) {
    if (isActiveAuthOwner(userId)) rememberOAuthRefreshFailure(profileId, prof, userId);
    throw err;
  }
  const provider = await oauth.getOAuthProvider(prof.provider);
  if (!provider) {
    if (isActiveAuthOwner(userId)) rememberOAuthRefreshFailure(profileId, prof, userId);
    return undefined;
  }

  const creds = {
    access: prof.access,
    refresh: prof.refresh,
    expires: prof.expires,
    ...Object.fromEntries(
      Object.entries(prof).filter(([k]) =>
        !['type', 'provider', 'label', 'createdAt', 'lastUsed', 'email', 'access', 'refresh', 'expires'].includes(k),
      ),
    ),
  };
  if (!isActiveAuthOwner(userId)) return undefined;
  if (!isSameOAuthCredential(loadProfiles({ userId }).profiles[profileId], prof)) return undefined;
  let newCreds: any;
  try {
    newCreds = await oauth.refreshOAuthProviderWithTimeout(provider, creds as any);
  } catch (err) {
    if (isActiveAuthOwner(userId)) rememberOAuthRefreshFailure(profileId, prof, userId);
    throw err;
  }
  const fresh = loadProfiles({ throwOnInvalidExisting: true, userId });
  const target = fresh.profiles[profileId];
  // An admitted rotating grant still settles only to its original owner.
  // Removal or reauthorization must not be undone by its delayed response.
  if (!isSameOAuthCredential(target, prof)) return undefined;
  target.access = newCreds.access;
  target.refresh = newCreds.refresh;
  target.expires = newCreds.expires;
  for (const [k, v] of Object.entries(newCreds)) {
    if (!['access', 'refresh', 'expires'].includes(k)) {
      target[k] = v;
    }
  }
  saveProfiles(fresh, userId);
  if (isActiveAuthOwner(userId)) clearOAuthRefreshFailure(profileId);
  return provider.getApiKey(newCreds);
}

// ── Test connection ──────────────────────────────────────────────────────

export interface TestConnectionResult {
  ok: boolean;
  error?: string;
  durationMs?: number;
  model?: string;
  profileId?: string;
}

function sanitizeConnectionError(
  err: unknown,
  sensitive: { apiKey?: string; customConfig?: CustomOpenAICompatibleRuntimeConfig },
): string {
  let message = (err as Error)?.message || String(err);
  for (const [value, replacement] of [
    [sensitive.apiKey, '[credential]'],
    [sensitive.customConfig?.baseUrl, '[custom endpoint]'],
  ] as const) {
    const literal = String(value || '');
    if (literal) message = message.split(literal).join(replacement);
  }
  return sanitizeLogTextForUpload(message);
}

function userVisibleConnectionError(
  err: unknown,
  providerId: string,
  sensitive: Parameters<typeof sanitizeConnectionError>[1],
): string {
  const label = providerLabel(providerId);
  const heading = providerHttpErrorLabel(label, providerErrorFacts(err).status);
  if (heading) {
    const detail = providerRejectionDetail(err);
    return detail ? `${heading}\n${sanitizeConnectionError(detail, sensitive)}` : heading;
  }
  return formatUserVisibleModelError(sanitizeConnectionError(err, sensitive), {
    providerLabel: label,
  });
}

function connectionProbeParams(model: string): CompletionParams {
  return {
    model,
    systemPrompt: 'You are a connectivity probe; reply with a single word.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    maxTokens: 1,
  };
}

function isConnectionFirstResponse(event: StreamEvent): boolean {
  if (event.type === 'text_delta') return !!event.text.trim();
  if (event.type === 'thinking_delta') {
    return event.chars > 0 || !!event.text?.trim();
  }
  return false;
}

async function measureConnectionFirstResponse(
  provider: LLMProvider,
  params: CompletionParams,
  startedAt: number,
): Promise<number> {
  const controller = new AbortController();
  const iterator = provider.stream({ ...params, signal: controller.signal })[Symbol.asyncIterator]();
  try {
    while (true) {
      const step = await iterator.next();
      if (step.done) break;
      if (step.value.type === 'error') throw step.value.error;
      if (isConnectionFirstResponse(step.value)) {
        return Math.max(0, Date.now() - startedAt);
      }
    }
    throw new Error('connection test returned no model response');
  } finally {
    controller.abort();
    try {
      await iterator.return?.();
    } catch {
      // The first response already settled the probe. Abort/return errors are
      // expected cleanup noise and must not replace that result.
    }
  }
}

// Keep existing model-less probes independent of the bundled picker order.
const BUNDLED_CONNECTION_PROBE_MODELS = new Map([
  ['anthropic', 'claude-opus-5-5'],
  ['openrouter', 'anthropic/claude-opus-5.5'],
  ['google', 'gemini-3.8-flash'],
  ['openai', 'gpt-6-astra'],
  ['openai-codex', 'gpt-6-astra'],
]);

export async function testConnection(
  providerId: string,
  modelId?: string,
  profileId?: string,
): Promise<TestConnectionResult> {
  const pid = String(providerId || '').trim();
  if (!pid) return { ok: false, error: 'provider required' };
  const upgradedInputModel = modelId ? resolveModelUpgrade(pid, String(modelId).trim()).modelId : '';
  const bundledProbe = BUNDLED_CONNECTION_PROBE_MODELS.get(pid);
  const selectedModel = upgradedInputModel || (bundledProbe && !hasServerProviderModelList(pid)
    ? bundledProbe
    : curatedModelsFor(pid)[0]?.id) || '';
  if (!isModelProviderAllowed(pid, selectedModel || undefined)) {
    return { ok: false, error: 'DeepSeek is disabled in this build' };
  }
  if (!selectedModel || !isSelectableModel(pid, selectedModel)) {
    return { ok: false, error: t('errors.model_not_available') };
  }
  const userId = getActiveUserId();
  const mod = await ca();
  if (!isActiveAuthOwner(userId)) return { ok: false, error: t('errors.model_not_available') };
  const resolvedModel = isExternalApiProvider(pid)
    ? null
    : resolveConfiguredPiModel(mod, pid, selectedModel);
  if (!isExternalApiProvider(pid) && !resolvedModel) {
    return { ok: false, error: t('errors.model_not_available') };
  }

  let chosenProfileId: string | undefined = profileId;
  let apiKey: string | undefined;
  let customConfig: CustomOpenAICompatibleRuntimeConfig | undefined;

  if (chosenProfileId) {
    const store = loadProfiles({ userId });
    const prof = store.profiles[chosenProfileId];
    if (!prof || prof.provider !== pid) return { ok: false, error: 'profile not found' };
    if (prof.type === 'api_key') apiKey = prof.key;
    else if (Date.now() < prof.expires) apiKey = prof.access;
    else apiKey = await refreshOAuthProfile(chosenProfileId, userId).catch(() => undefined);
    customConfig = customRuntimeConfigFromProfile(prof) || undefined;
  } else {
    const choice = await pickRotationKey(pid);
    if (choice) {
      apiKey = choice.apiKey;
      chosenProfileId = choice.profileId;
      customConfig = choice.customConfig;
    }
  }

  if (!isActiveAuthOwner(userId)) return { ok: false, error: t('errors.model_not_available') };
  if (!apiKey) return { ok: false, error: 'no credential stored for this provider', profileId: chosenProfileId };
  if (providerUsesCustomOpenAIConfig(pid) && !customConfig) {
    return { ok: false, error: 'custom model configuration is incomplete', profileId: chosenProfileId };
  }

  // Orkas-side external providers bypass pi-ai's catalog — route directly
  // to their factory so we don't hit the "provider has no models registered"
  // guard below (which relies on pi-ai's listPiModels).
  if (isExternalApiProvider(pid)) {
    const modelForTest = selectedModel;
    const t0 = Date.now();
    try {
      const ext = await import('../model/core-agent/external-providers');
      if (!isActiveAuthOwner(userId)) return { ok: false, error: t('errors.model_not_available') };
      let provider;
      let probeModel = modelForTest;
      if (pid === 'moonshot') {
        provider = await ext.createMoonshotProvider({ apiKey, modelId: probeModel });
      } else if (pid === ORKAS_API_PROVIDER) {
        provider = await ext.createOrkasApiProvider({ apiKey, modelId: probeModel });
      } else if (pid === 'deepseek') {
        provider = await ext.createDeepSeekProvider({ apiKey, modelId: probeModel });
      } else if (pid === 'doubao') {
        provider = await ext.createDoubaoProvider({ apiKey, modelId: probeModel });
      } else if (pid === CUSTOM_MODEL_PROVIDER && customConfig) {
        provider = await ext.createCustomOpenAICompatibleProvider({
          apiKey,
          modelId: probeModel,
          ...customConfig,
        });
      } else {
        provider = await ext.createConfiguredOpenAICompatibleProvider({ providerId: pid, apiKey, modelId: probeModel });
      }
      if (!isActiveAuthOwner(userId)) return { ok: false, error: t('errors.model_not_available') };
      const durationMs = await measureConnectionFirstResponse(provider, connectionProbeParams(probeModel), t0);
      if (chosenProfileId && isActiveAuthOwner(userId)) clearCooldown(chosenProfileId);
      return { ok: true, durationMs, model: probeModel, profileId: chosenProfileId };
    } catch (err) {
      log.warn('testConnection failed (external provider)', {
        provider: pid,
        model: modelForTest,
        durationMs: Date.now() - t0,
        error: logErrorSummary(err, { closed: true }),
      });
      return {
        ok: false,
        error: userVisibleConnectionError(err, pid, { apiKey, customConfig }),
        durationMs: Date.now() - t0,
        profileId: chosenProfileId,
      };
    }
  }

  // pi-ai's `getModel()` returns undefined (doesn't throw) for unknown model
  // IDs, which trips an NPE inside core-agent's `resolveModel`. Guard here
  // so we surface a clean "model not found" instead of "Cannot read
  // properties of undefined".
  const requestedModel = selectedModel;
  if (resolvedModel?.isConfiguredFallback) {
    log.info('using configured model fallback for connection test', {
      provider: pid,
      model: requestedModel,
      templateProvider: resolvedModel.catalogProviderId,
      templateModel: resolvedModel.templateModelId,
    });
  }
  const t0 = Date.now();
  try {
    const provider = mod.createPiProvider({
      provider: pid,
      ...(resolvedModel?.needsCustomModel
        ? { customModel: resolvedModel.model }
        : { model: requestedModel }),
      apiKey,
    });
    const durationMs = await measureConnectionFirstResponse(provider, connectionProbeParams(requestedModel), t0);
    if (chosenProfileId && isActiveAuthOwner(userId)) clearCooldown(chosenProfileId);
    return { ok: true, durationMs, model: requestedModel, profileId: chosenProfileId };
  } catch (err) {
    return {
      ok: false,
      error: userVisibleConnectionError(err, pid, { apiKey }),
      durationMs: Date.now() - t0,
      profileId: chosenProfileId,
    };
  }
}

// ── Legacy aliases ───────────────────────────────────────────────────────
export const saveApiKey = (providerId: string, apiKey: string, label?: string) =>
  addApiKey(providerId, apiKey, label);

const oauthRefreshFailures = new Set<string>();
function oauthProfileKey(userId: string, profileId: string): string {
  return JSON.stringify([userId, profileId]);
}
function rememberOAuthRefreshFailure(profileId: string, prof: OAuthProfile, userId = getActiveUserId()): void {
  if (!profileId || Date.now() < prof.expires) return;
  // A superseded grant is not a failed attempt for its replacement credential.
  if (!isSameOAuthCredential(loadProfiles({ userId }).profiles[profileId], prof)) return;
  oauthRefreshFailures.add(oauthProfileKey(userId, profileId));
}
function clearOAuthRefreshFailure(profileId: string, userId = getActiveUserId()): void {
  if (profileId) oauthRefreshFailures.delete(oauthProfileKey(userId, profileId));
}

/** Saved entries remain visible for credential/catalog remediation. */
export async function listSettingsEntries(): Promise<{ entries: EntryView[] }> {
  return listEntries({ includeUnavailable: true });
}

function entryHasSmallCustomWindow(store: ProfilesFile, entry: Entry): boolean {
  if (!providerUsesCustomOpenAIConfig(entry.provider)) return false;
  const profile = store.profiles[entry.profileId];
  if (!profile || profile.type !== 'api_key') return false;
  try {
    const window = normalizeCustomTokenLimit(profile.contextWindow, DEFAULT_CUSTOM_CONTEXT_WINDOW, 'contextWindow', 1_024);
    return modelContextWindowBelowMinimum(window);
  } catch { return false; }
}

function entryContextWindowTooSmall(store: ProfilesFile, entry: Entry, resolver: RuntimeModelResolver): boolean {
  return entryHasSmallCustomWindow(store, entry)
    || (resolver(entry.provider, entry.model, true) && !resolver(entry.provider, entry.model));
}

export function getConfiguredModelContextWindowMessage(): string | null {
  const store = loadProfiles();
  const visible = store.entries.filter(entry => isModelProviderAllowed(entry.provider, entry.model) && !isStoredProfileBlocked(store.profiles[entry.profileId]));
  return visible.length > 0 && visible.every(entry => entryHasSmallCustomWindow(store, entry))
    ? t('errors.model_context_too_small', { minimum: MIN_NATIVE_MODEL_CONTEXT_WINDOW }) : null;
}

/** Only currently executable configured credentials are rotation candidates. */
export async function listRotationEntries(): Promise<{ entries: EntryView[] }> { return listEntries(); }

function oauthCredentialsFromProfile(prof: OAuthProfile): Record<string, unknown> {
  return {
    access: prof.access,
    refresh: prof.refresh,
    expires: prof.expires,
    ...Object.fromEntries(
      Object.entries(prof).filter(([k]) =>
        !['type', 'provider', 'label', 'createdAt', 'lastUsed', 'email', 'access', 'refresh', 'expires'].includes(k),
      ),
    ),
  };
}

async function refreshOAuthProfileAfterAuthFailure(
  profileId: string,
  rejectedApiKey: string,
  userId: string,
): Promise<string | undefined> {
  if (!isActiveAuthOwner(userId)) return undefined;
  const store = loadProfiles({ userId });
  const prof = store.profiles[profileId];
  if (!prof || prof.type !== 'oauth') return undefined;
  try {
    const oauth = await piOauth();
    const provider = await oauth.getOAuthProvider(prof.provider);
    if (!isActiveAuthOwner(userId)) return undefined;
    if (!isSameOAuthCredential(loadProfiles({ userId }).profiles[profileId], prof)) return undefined;
    const currentApiKey = provider?.getApiKey(oauthCredentialsFromProfile(prof) as any);
    if (currentApiKey && currentApiKey !== rejectedApiKey) {
      clearOAuthRefreshFailure(profileId, userId);
      return currentApiKey;
    }
  } catch {
    // The real refresh call below owns failure recording and propagation.
  }
  return refreshOAuthProfile(profileId, userId);
}
