/**
 * Provider catalog — the single place to curate which providers the settings
 * page offers. Provider model defaults live in features/client_config.ts and
 * are registered through the central client-config manager.
 *
 * ## Layout
 *
 *   CATALOG          — ordered list of visible providers (one entry per
 *                      provider card). This is the source of truth; every
 *                      other export is derived from it.
 *   CURATED_MODELS   — default per-provider model whitelist shown in the
 *                      model dropdown. Can be overridden by model-catalog JSON.
 *   EXTRA_LABELS     — friendly labels for providers that aren't in
 *                      CATALOG but may show up via legacy saved profiles.
 *
 * ## Selection policy
 *
 * Prefer retaining useful stable choices across the three newest version
 * generations. Maintain the curated catalog explicitly and preserve saved
 * selections.
 * When refreshing a vendor's built-in picker, order stable models by version
 * descending, using the vendor's stable release date for same-generation
 * named tiers. Keep older choices when they cover a distinct capability or
 * price tier. Keep previews, experiments, and dated snapshots out of new
 * picks when a stable model covers the same use. Hide superseded choices with
 * hiddenFromPicker while retaining saved ids. Before removing or migrating
 * a saved model id, verify the provider's deprecation or shutdown and obtain
 * approval for a compatible same-route replacement.
 * Offer the same curated stable model choices for a vendor across built-in
 * API-key, OAuth, and relay routes wherever each route supports the model.
 * Keep route-specific IDs, protocols, and limits, and allow differences
 * where upstream availability differs. Preserve existing defaults and saved
 * choices when adding model options.
 * Runtime SDK discovery never makes an unlisted provider/model selectable.
 *
 * Runtime override:
 *   Server remote-config can override model_catalog; the desktop cache is
 *   last-known-good only, not a local source of truth.
 *
 * ## OAuth
 *
 * OAuth capability is part of the shipped product catalog. The implementation
 * module is still validated and loaded only when the user starts an OAuth
 * flow. `oauthOnly: true` tells the UI not to offer the API-key path.
 */

import {
  DEFAULT_IMAGE_GEN_BY_PROVIDER,
  DEFAULT_PROVIDER_MODELS,
  type ImageGenCapability as ConfigImageGenCapability,
  type ProviderModelEntry,
  getConfiguredImageGenCapability,
  getConfiguredProviderModels,
  type OpenAICompatibleProviderConfig,
  getConfiguredOpenAICompatibleProviders as getConfiguredOpenAICompatibleProviderConfigs,
  getConfiguredOpenAICompatibleProvider as getConfiguredOpenAICompatibleProviderConfig,
} from '../features/client_config';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
  ORKAS_API_IMAGE_MODEL,
  ORKAS_API_KEYS_URL,
  ORKAS_API_LLM_MODELS,
  ORKAS_API_PROVIDER,
} from '../features/orkas_api';

// ── Catalog entry shape ─────────────────────────────────────────────────

export interface CatalogEntry {
  id: string;                 // pi-ai provider id (matches listPiProviders())
  label: string;              // display label
  labelKey?: string;          // renderer i18n key for localized generic labels
  docsUrl?: string;           // where to create an API key (shown in the add-key form)
  region?: 'cn';              // 'cn' marks providers whose primary endpoint is in China
  oauthOnly?: boolean;        // if true, hide the API-key path entirely
  managedByOrkas?: boolean;   // if true, Orkas Server brokers the model; no user API key is needed
  customOpenAICompatible?: boolean; // user supplies base URL + model metadata
  /** Per-provider prerequisite note shown on the card + the add-key form.
   *  Used when the same "brand" has two independent billing/auth surfaces
   *  (e.g. Moonshot pay-as-you-go open platform vs. Kimi Coding Plan
   *  monthly subscription) so users
   *  can tell which one they have before wasting a key. Keep it short —
   *  one sentence max, UI shows it with a warning-style accent.
   *
   *  **Value is an i18n key** (e.g. `provider.moonshot.note_paygo`), not raw
   *  text. Renderer resolves via `t()` so the hint follows UI language. */
  subscriptionNote?: string;
  /** Mark a provider as the recommended default. UI shows a "Recommended"
   *  suffix on the picker label. Purely cosmetic — does not change selection
   *  defaults or routing. */
  recommended?: boolean;
}

// ── Ordered catalog (dropdown order = array order) ──────────────────────
//
// Group 0: optional/direct provider. Production builds hide DeepSeek by
// default via provider_policy.ts; dev builds keep it for local testing.
// Group 1: global frontier labs (Anthropic, OpenAI, Google)
// Group 2: China mainstream (Zhipu GLM, Moonshot Kimi, MiniMax)
// Group 3: aggregators (OpenRouter)

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: ORKAS_API_PROVIDER,
    label: 'Orkas',
    docsUrl: ORKAS_API_KEYS_URL,
    recommended: true,
  },
  // DeepSeek direct (not in pi-ai 0.68.1; routed through the
  // openai-completions adapter in external-providers.ts).
  { id: 'deepseek',     label: 'DeepSeek',      docsUrl: 'https://platform.deepseek.com/api_keys' },

  { id: 'openai-codex', label: 'OpenAI Codex',  oauthOnly: true },
  { id: 'openai',       label: 'OpenAI',        docsUrl: 'https://platform.openai.com/api-keys' },
  { id: 'google',       label: 'Google Gemini', docsUrl: 'https://aistudio.google.com/app/apikey' },
  { id: 'anthropic',    label: 'Anthropic',     docsUrl: 'https://console.anthropic.com/settings/keys' },

  { id: 'zai',                label: 'Zhipu GLM',     docsUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',      region: 'cn' },
  // Moonshot has two independently-billed endpoints:
  //   - `moonshot` → https://api.moonshot.cn/v1 (OpenAI-compatible,
  //     pay-as-you-go open platform).
  //   - `kimi-coding` → https://api.kimi.com/coding/v1 (OpenAI-compatible,
  //     monthly subscription for Kimi Coding only).
  // Both bind to the same Moonshot account but have separate auth and
  // quota — a single key cannot be used on both. The UI shows them as
  // two separate cards, each with its own `subscriptionNote`.
  { id: 'moonshot',           label: 'Moonshot',      docsUrl: 'https://platform.moonshot.cn/console/api-keys',              region: 'cn',
    subscriptionNote: 'provider.moonshot.note_paygo' },
  { id: 'kimi-coding',        label: 'Moonshot Coding Plan', docsUrl: 'https://platform.moonshot.cn/console/api-keys',           region: 'cn',
    subscriptionNote: 'provider.kimi_coding.note_subscription' },
  // MiniMax has two surfaces: the API-key endpoint (minimax-cn) and the
  // OAuth "portal" endpoint. They're separate pi-ai provider ids with
  // different base URLs and auth modes, so they surface as separate cards.
  { id: 'minimax-portal',     label: 'MiniMax (Global)', oauthOnly: true, region: 'cn' },
  { id: 'minimax-portal-cn',  label: 'MiniMax (CN)',     oauthOnly: true, region: 'cn' },
  { id: 'minimax-cn',         label: 'MiniMax',       docsUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key', region: 'cn' },

  // Doubao / Volcengine Ark
  { id: 'doubao',             label: 'Doubao',  docsUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey', region: 'cn',
    subscriptionNote: '' },

  { id: 'openrouter',         label: 'OpenRouter',    docsUrl: 'https://openrouter.ai/keys' },
  {
    id: 'custom',
    label: 'Custom',
    labelKey: 'provider.custom.label',
    customOpenAICompatible: true,
  },
];

// ── Curated model lists ─────────────────────────────────────────────────
//
// The bundled source of truth for the public model dropdown.
// Keep curated display order within each vendor and route.
// Ids must match pi-ai's `listPiModels(provider)` exactly.
//
// Providers without an entry here expose no selectable chat models.

export const CURATED_MODELS: Readonly<Record<string, readonly ProviderModelEntry[]>> = {
  ...DEFAULT_PROVIDER_MODELS,
  [ORKAS_API_PROVIDER]: ORKAS_API_LLM_MODELS,
};

export function curatedModelsFor(providerId: string): ProviderModelEntry[] {
  const configured = getConfiguredProviderModels(providerId);
  const list = configured?.models || CURATED_MODELS[providerId];
  return list ? list.map((model) => ({
    ...model,
    ...(model.includedModels ? { includedModels: [...model.includedModels] } : {}),
  })) : [];
}

/** Product boundary for image blocks in one chat-model request. Attachment
 * storage may keep more files over the life of a conversation, but a single
 * composer turn currently accepts at most 20 attachments. */
export const MAX_MODEL_INPUT_IMAGES = 20;
export const DEFAULT_MODEL_INPUT_IMAGE_LIMIT = MAX_MODEL_INPUT_IMAGES;

/**
 * Resolve the image count for one concrete provider/model candidate.
 *
 * Model protocol metadata is authoritative for whether images are supported
 * at all. The remotely configurable catalog may then declare the provider's
 * exact per-request count. Multimodal models without a declared provider
 * limit use the Orkas product boundary of 20 images per request.
 */
export function modelInputImageLimit(
  providerId: string,
  modelId: string,
  model: Pick<Model<Api>, 'id' | 'input'> | null | undefined,
): number {
  if (!model?.input?.includes('image')) return 0;
  const configured = curatedModelsFor(providerId)
    .find((entry) => entry.id === modelId || entry.id === model.id);
  const raw = configured?.maxInputImages;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return DEFAULT_MODEL_INPUT_IMAGE_LIMIT;
  }
  return Math.min(MAX_MODEL_INPUT_IMAGES, Math.max(0, Math.trunc(raw)));
}

/**
 * pi-ai catalog aliases for provider ids that are runtime surfaces, not raw
 * catalog provider ids. The model metadata is still valid because the alias
 * points to the same API protocol and base URL family.
 */
export const PI_MODEL_PROVIDER_ALIAS: Readonly<Record<string, string>> = {
  'minimax-portal-cn': 'minimax-cn',
  'minimax-portal':    'minimax',
};

const PI_MODEL_TEMPLATE_ALIAS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'kimi-coding': {
    k2p7: 'kimi-for-coding',
    k2p6: 'kimi-for-coding',
  },
};

const PI_MODEL_TEMPLATE_ALIAS_LABEL: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'kimi-coding': {
    k2p7: 'Kimi K2.7 Code',
    k2p6: 'Kimi K2.6',
  },
};

// pi-ai 1.11 removed this direct Z.ai entry. Keep its last shipped request
// metadata while the model is selectable, including the GLM-5.1 upgrade alias.
const ZAI_GLM_52_COMPAT_MODEL: Model<'openai-completions'> = {
  id: 'glm-5.2',
  name: 'GLM-5.2',
  api: 'openai-completions',
  provider: 'zai',
  baseUrl: 'https://api.z.ai/api/coding/paas/v4',
  reasoning: true,
  input: ['text'],
  cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 131_072,
  thinkingLevelMap: { off: 'none', minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: 'max' },
  compat: {
    supportsStore: false,
    supportsReasoningEffort: true,
    maxTokensField: 'max_tokens',
    thinkingFormat: 'zai',
    supportsStrictMode: true,
    zaiToolStream: true,
  },
  type: 'chat',
};

const MODEL_UPGRADE_ALIAS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  anthropic: {
    'claude-opus-4-7': 'claude-opus-5',
    'claude-opus-4-8': 'claude-opus-5',
    'claude-sonnet-5': 'claude-fable-5',
  },
  'openai-codex': {
    'gpt-5.6-luna': 'gpt-5.6-terra',
    'gpt-5.5': 'gpt-5.6-sol',
    'gpt-5.4': 'gpt-5.6-sol',
  },
  openai: {
    'gpt-5.6-luna': 'gpt-5.6-terra',
    'gpt-5.5': 'gpt-5.6-sol',
    'gpt-5.4': 'gpt-5.6-sol',
  },
  google: {
    'gemini-3-flash-preview': 'gemini-3.8-flash',
    'gemini-3.5-flash': 'gemini-3.8-flash',
    'gemini-3.6-flash': 'gemini-3.8-flash',
    'gemini-3-pro-preview': 'gemini-3.8-flash',
    'gemini-3.1-pro-preview': 'gemini-3.8-flash',
    'gemini-3.1-flash-lite-preview': 'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite': 'gemini-3.5-flash-lite',
  },
  moonshot: {
    'kimi-k2.5': 'kimi-k2.7-code',
  },
  'kimi-coding': {
    k2p6: 'k2p7',
    'kimi-k2-thinking': 'k2p7',
  },
  'minimax-cn': {
    'MiniMax-M2.7-highspeed': 'MiniMax-M3',
  },
  'minimax-portal': {
    'MiniMax-M2.7-highspeed': 'MiniMax-M3',
  },
  'minimax-portal-cn': {
    'MiniMax-M2.7-highspeed': 'MiniMax-M3',
  },
  doubao: {
    'doubao-seed-2-1-pro-260628': 'doubao-seed-2-1-pro-260915',
    'doubao-seed-2-0-lite-260215': 'doubao-seed-2-0-lite-260428',
  },
  zai: {
    'glm-5.1': 'glm-5.2',
  },
  openrouter: {
    'anthropic/claude-opus-4.7': 'anthropic/claude-opus-5',
    'anthropic/claude-opus-4.8': 'anthropic/claude-opus-5',
    'anthropic/claude-sonnet-5': 'anthropic/claude-fable-5',
    'openai/gpt-5.5': 'openai/gpt-5.6-sol',
    'openai/gpt-5.4': 'openai/gpt-5.6-sol',
    'openai/gpt-5.6-luna': 'openai/gpt-5.6-terra',
    'google/gemini-3-flash-preview': 'google/gemini-3.8-flash',
    'google/gemini-3.5-flash': 'google/gemini-3.8-flash',
    'google/gemini-3.6-flash': 'google/gemini-3.8-flash',
    'google/gemini-3-pro-preview': 'google/gemini-3.8-flash',
    'google/gemini-3.1-pro-preview': 'google/gemini-3.8-flash',
    'google/gemini-3.1-flash-lite-preview': 'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite': 'google/gemini-3.5-flash-lite',
    'deepseek/deepseek-v4-flash': 'deepseek/deepseek-v4-flash-0731',
    'moonshotai/kimi-k2.5': 'moonshotai/kimi-k3',
    'moonshotai/kimi-k2.6': 'moonshotai/kimi-k3',
    'moonshotai/kimi-k2.7-code': 'moonshotai/kimi-k3',
    'qwen/qwen3-max': 'qwen/qwen3.8-max-0902',
    'qwen/qwen3-coder': 'qwen/qwen3.8-max-0902',
    'qwen/qwen3-coder-next': 'qwen/qwen3.8-max-0902',
    'qwen/qwen3.7-max': 'qwen/qwen3.8-max-0902',
    'qwen/qwen3.7-flash': 'qwen/qwen3.8-flash',
    'z-ai/glm-5.1': 'z-ai/glm-5.2',
    'minimax/minimax-m2.7': 'minimax/minimax-m3',
  },
};

export interface ModelUpgradeResolution {
  providerId: string;
  modelId: string;
  previousModelId: string;
  upgraded: boolean;
}

function isModelInSelectionList(providerId: string, modelId: string): boolean {
  return curatedModelsFor(providerId).some((m) => m.id === modelId);
}

/** OpenRouter is a relay over a large, fast-moving catalog. Its public model
 * ids are deliberately accepted outside our small shortcut list; the list is
 * navigation, not an authorization boundary. Keep validation shape-only so
 * aliases such as `:free` and newly released vendor slugs remain usable. */
function isValidOpenRouterModelId(modelId: string): boolean {
  return modelId.length > 0
    && modelId.length <= 200
    && !/[\s\u0000-\u001f\u007f]/.test(modelId);
}

export function resolveModelUpgrade(providerId: string, modelId: string): ModelUpgradeResolution {
  const requestedProviderId = String(providerId || '').trim();
  const requestedModelId = String(modelId || '').trim();
  let upgradedModelId = requestedModelId;
  if (requestedModelId && !isModelInSelectionList(requestedProviderId, requestedModelId)) {
    const aliasTarget = MODEL_UPGRADE_ALIAS[requestedProviderId]?.[requestedModelId];
    if (aliasTarget && isModelInSelectionList(requestedProviderId, aliasTarget)) {
      upgradedModelId = aliasTarget;
    }
  }
  return {
    providerId: requestedProviderId,
    modelId: upgradedModelId,
    previousModelId: requestedModelId,
    upgraded: !!requestedModelId && upgradedModelId !== requestedModelId,
  };
}

/**
 * Return whether a provider/model pair belongs to the current user-facing
 * chat-model catalog. This is the single whitelist shared by Settings,
 * persisted-entry recovery, connection tests, and runtime routing.
 *
 * Explicit upgrade aliases are resolved first so a known retired id can be
 * migrated to its catalog replacement. OpenRouter is the intentional
 * exception: it accepts validated user-entered ids because its upstream
 * catalog is much larger and changes faster than our shortcut list.
 */
export function isSelectableModel(providerId: string, modelId: string): boolean {
  const provider = String(providerId || '').trim();
  const requested = String(modelId || '').trim();
  if (!provider || !requested || !isKnownModelProvider(provider)) return false;
  if (provider === 'custom') {
    return requested.length <= 200 && !/[\u0000-\u001f\u007f]/.test(requested);
  }
  const resolved = resolveModelUpgrade(provider, requested);
  if (provider === 'openrouter') return isValidOpenRouterModelId(resolved.modelId);
  return isModelInSelectionList(provider, resolved.modelId);
}

export interface PiModelCatalogLike {
  getPiModel(provider: string, modelId: string): Model<Api> | undefined;
}

export interface ConfiguredPiModelResolution {
  model: Model<Api>;
  requestedProviderId: string;
  requestedModelId: string;
  catalogProviderId: string;
  templateModelId: string;
  isConfiguredFallback: boolean;
  needsCustomModel: boolean;
}

function safeGetPiModel(
  catalog: PiModelCatalogLike,
  providerId: string,
  modelId: string,
): Model<Api> | undefined {
  try {
    return catalog.getPiModel(providerId, modelId);
  } catch {
    return undefined;
  }
}

function cloneModelWithId(
  template: Model<Api>,
  id: string,
  name: string,
  overrides?: Pick<
    ProviderModelEntry,
    'contextWindow' | 'maxTokens' | 'supportsVision' | 'maxInputImages'
  >,
): Model<Api> {
  const cloned = {
    ...template,
    id,
    name,
    input: [...template.input],
    cost: { ...template.cost },
    ...(template.headers ? { headers: { ...template.headers } } : {}),
    ...(template.thinkingLevelMap ? { thinkingLevelMap: { ...template.thinkingLevelMap as object } } : {}),
  };
  return applyConfiguredModelOverrides(cloned, overrides);
}

/** Keep the shipped Flash request controls when SDK discovery replaces the
 * compatibility template. Minimal maps to the lowest supported effort and
 * temperature remains provider-owned; native pricing and input limits survive.
 * https://platform.minimax.io/docs/api-reference/text-anthropic-api
 */
function applyMinimaxFlashControls(model: Model<Api>, providerId: string): Model<Api> {
  if (!['minimax-cn', 'minimax-portal', 'minimax-portal-cn'].includes(providerId)
    || model.id !== 'MiniMax-M3.1-Flash' || model.api !== 'anthropic-messages') return model;
  return {
    ...model,
    thinkingLevelMap: { ...model.thinkingLevelMap as object, off: null, minimal: 'low' },
    compat: { ...model.compat, supportsTemperature: false },
  };
}

/** Older runtimes still use M3 as the regional transport template. */
function applyMinimaxFlashFallback(model: Model<Api>, providerId: string): Model<Api> {
  if (!['minimax-cn', 'minimax-portal', 'minimax-portal-cn'].includes(providerId)
    || model.id !== 'MiniMax-M3.1-Flash' || model.api !== 'anthropic-messages') return model;
  return applyMinimaxFlashControls({
    ...model,
    reasoning: true,
    cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
    thinkingLevelMap: { off: null, minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    compat: { ...model.compat, forceAdaptiveThinking: true },
  }, providerId);
}

function hasConfiguredModelOverrides(configured: ProviderModelEntry | undefined): boolean {
  return !!configured
    && (
      typeof configured.contextWindow === 'number'
      || typeof configured.maxTokens === 'number'
      || typeof configured.supportsVision === 'boolean'
      || typeof configured.maxInputImages === 'number'
    );
}

/**
 * Apply only an explicitly configured image capability. An omitted declaration
 * preserves pi-ai/provider protocol metadata byte-for-byte, which keeps older
 * Server catalogs backward compatible. `maxInputImages` remains a legacy
 * capability declaration: zero means text-only, any positive value means the
 * model accepts images (the actual product limit is resolved separately).
 */
export function modelInputFromConfiguredCapabilities(
  input: Model<Api>['input'],
  overrides?: Pick<ProviderModelEntry, 'supportsVision' | 'maxInputImages'>,
): Model<Api>['input'] {
  const declared = typeof overrides?.supportsVision === 'boolean'
    ? overrides.supportsVision
    : typeof overrides?.maxInputImages === 'number'
      ? overrides.maxInputImages > 0
      : undefined;
  if (declared === undefined) return input;
  if (!declared) return ['text'];
  const withText: Model<Api>['input'] = input.includes('text') ? input : ['text', ...input];
  return withText.includes('image') ? withText : [...withText, 'image'];
}

function applyConfiguredModelOverrides(
  model: Model<Api>,
  overrides?: Pick<
    ProviderModelEntry,
    'contextWindow' | 'maxTokens' | 'supportsVision' | 'maxInputImages'
  >,
): Model<Api> {
  if (!overrides) return model;
  const input = modelInputFromConfiguredCapabilities(model.input, overrides);
  return {
    ...model,
    ...(input !== model.input ? { input } : {}),
    ...(typeof overrides.contextWindow === 'number' && overrides.contextWindow > 0
      ? { contextWindow: overrides.contextWindow }
      : {}),
    ...(typeof overrides.maxTokens === 'number' && overrides.maxTokens > 0
      ? { maxTokens: overrides.maxTokens }
      : {}),
  };
}

function modelFamilyKey(modelId: string): string {
  return String(modelId || '')
    .toLowerCase()
    .replace(/^.+?\//, '')
    .replace(/[:._]+/g, '-')
    .split('-')
    .filter((part) => part && !/^\d/.test(part))
    .filter((part) => !/^(latest|preview|experimental|exp|early|beta|free)$/.test(part))
    .join('-');
}

/**
 * Resolve a model for runtime use.
 *
 * Server config may intentionally advertise a newly released model id before
 * pi-ai has shipped it. For those cases, clone metadata from a configured,
 * same-family model that pi-ai already knows and override only id/name. This
 * keeps provider protocol, base URL, context defaults and payload handling in
 * one place while letting model-version bumps ship via Server JSON.
 */
export function resolveConfiguredPiModel(
  catalog: PiModelCatalogLike,
  providerId: string,
  modelId: string,
): ConfiguredPiModelResolution | null {
  const requestedProviderId = String(providerId || '').trim();
  const requestedModelId = resolveModelUpgrade(requestedProviderId, modelId).modelId;
  if (!requestedProviderId || !requestedModelId) return null;

  const catalogProviderId = PI_MODEL_PROVIDER_ALIAS[requestedProviderId] || requestedProviderId;
  const configuredModels = curatedModelsFor(requestedProviderId);
  const configured = configuredModels.find((m) => m.id === requestedModelId);
  const exact = safeGetPiModel(catalog, catalogProviderId, requestedModelId);
  const preserved = !exact && configured && requestedProviderId === 'zai' && requestedModelId === ZAI_GLM_52_COMPAT_MODEL.id
    ? cloneModelWithId(ZAI_GLM_52_COMPAT_MODEL, requestedModelId, configured.name)
    : undefined;
  const model = exact || preserved;
  if (model) {
    return {
      model: applyMinimaxFlashControls(applyConfiguredModelOverrides(model, configured), requestedProviderId),
      requestedProviderId,
      requestedModelId,
      catalogProviderId,
      templateModelId: requestedModelId,
      isConfiguredFallback: !exact,
      needsCustomModel: !exact || catalogProviderId !== requestedProviderId || hasConfiguredModelOverrides(configured),
    };
  }

  const templateAlias = configured?.template || PI_MODEL_TEMPLATE_ALIAS[requestedProviderId]?.[requestedModelId];
  if (templateAlias) {
    const template = safeGetPiModel(catalog, catalogProviderId, templateAlias);
    if (template) {
      const name = configured?.name
        || PI_MODEL_TEMPLATE_ALIAS_LABEL[requestedProviderId]?.[requestedModelId]
        || requestedModelId;
      return {
        model: applyMinimaxFlashFallback(cloneModelWithId(template, requestedModelId, name, configured), requestedProviderId),
        requestedProviderId,
        requestedModelId,
        catalogProviderId,
        templateModelId: templateAlias,
        isConfiguredFallback: true,
        needsCustomModel: true,
      };
    }
  }

  // A manually entered OpenRouter slug may be newer than pi-ai's generated
  // catalog. Auto Router's output ceiling does not describe an unknown slug.
  // Preserve the existing text-only fallback and output limit; exact SDK
  // entries above retain their own image and token metadata.
  if (!configured && requestedProviderId === 'openrouter' && isValidOpenRouterModelId(requestedModelId)) {
    const template = safeGetPiModel(catalog, catalogProviderId, 'openrouter/auto');
    if (template) {
      return {
        model: {
          ...cloneModelWithId(template, requestedModelId, requestedModelId),
          input: ['text'],
          maxTokens: 4_096,
        },
        requestedProviderId,
        requestedModelId,
        catalogProviderId,
        templateModelId: 'openrouter/auto',
        isConfiguredFallback: true,
        needsCustomModel: true,
      };
    }
  }

  if (!configured) return null;

  const requestedFamily = modelFamilyKey(requestedModelId);
  const candidates = configuredModels
    .filter((m) => m.id !== requestedModelId)
    .filter((m) => requestedFamily && modelFamilyKey(m.id) === requestedFamily);

  for (const candidate of candidates) {
    const template = safeGetPiModel(catalog, catalogProviderId, candidate.id);
    if (!template) continue;
    return {
      model: cloneModelWithId(template, requestedModelId, configured.name || requestedModelId, configured),
      requestedProviderId,
      requestedModelId,
      catalogProviderId,
      templateModelId: candidate.id,
      isConfiguredFallback: true,
      needsCustomModel: true,
    };
  }

  return null;
}

/**
 * Map a resolved pi-ai model's window fields to a core-agent `models.catalog`
 * entry. The host (PC `buildRunner`) feeds this into `createConfig` so the
 * runner's compaction trigger uses the model's REAL context window — without
 * it, `config.models.catalog` is empty and the runner falls back to a 200K
 * window, compacting a 1M-window model at 0.8×200K=160K (G7). pi-ai's `Model`
 * carries `contextWindow` + `maxTokens`; the catalog field is `maxOutputTokens`.
 * Returns null when nothing is known (→ runner keeps its 200K fallback).
 */
export function modelCatalogEntryFromModel(
  model: { contextWindow?: number; maxTokens?: number } | null | undefined,
): { contextWindow?: number; maxOutputTokens?: number } | null {
  if (!model) return null;
  const entry: { contextWindow?: number; maxOutputTokens?: number } = {};
  if (typeof model.contextWindow === 'number' && model.contextWindow > 0) {
    entry.contextWindow = model.contextWindow;
  }
  if (typeof model.maxTokens === 'number' && model.maxTokens > 0 && !modelOutputLimitExceedsWindow(model)) {
    entry.maxOutputTokens = model.maxTokens;
  }
  return Object.keys(entry).length ? entry : null;
}

// ── Labels for providers outside CATALOG ────────────────────────────────
//
// Only hit when the user has a legacy saved profile for a provider that
// no longer appears in the dropdown. Add to CATALOG instead if you want
// the provider to be offered in the add-credential flow.

export const EXTRA_LABELS: Readonly<Record<string, string>> = {
  'amazon-bedrock':         'Amazon Bedrock',
  'azure-openai-responses': 'Azure OpenAI',
  'cerebras':               'Cerebras',
  'github-copilot':         'GitHub Copilot',
  'google-antigravity':     'Google Antigravity',
  'google-gemini-cli':      'Google Gemini CLI',
  'google-vertex':          'Google Vertex',
  'groq':                   'Groq',
  'huggingface':            'Hugging Face',
  'minimax':                'MiniMax (Global)',
  'mistral':                'Mistral',
  'opencode':               'OpenCode',
  'opencode-go':            'OpenCode Go',
  'vercel-ai-gateway':      'Vercel AI Gateway',
  'xai':                    'xAI',
};

// ── Derived exports (back-compat with auth.ts) ──────────────────────────

/** Providers shown in the settings dropdown, in display order. */
export const VISIBLE_PROVIDERS: readonly string[] = CATALOG.map((p) => p.id);

/** Ordered index map for sorting. */
const CATALOG_ORDER = new Map<string, number>(CATALOG.map((p, i) => [p.id, i]));

export function isVisibleProvider(id: string): boolean {
  const normalized = String(id || '').trim();
  return CATALOG_ORDER.has(normalized)
    || getConfiguredOpenAICompatibleProvider(normalized) !== null;
}

/** Providers understood by the runtime but intentionally absent from the
 * user-addable provider picker. */
export const OFFICIAL_MODEL_PROVIDERS: readonly string[] = [];

export function isOfficialModelProvider(id: string): boolean {
  return OFFICIAL_MODEL_PROVIDERS.includes(String(id || '').trim());
}

export function isUserAddableProvider(id: string): boolean {
  return isVisibleProvider(String(id || '').trim());
}

export function isKnownModelProvider(id: string): boolean {
  const normalized = String(id || '').trim();
  return isUserAddableProvider(normalized) || isOfficialModelProvider(normalized);
}

export interface ProviderMeta {
  id: string;
  label: string;
  docsUrl?: string;
  /** False retains a legacy label for a flow absent from the installed SDK. */
  supportsOAuth?: boolean;
}

/**
 * Back-compat: the subset of CATALOG that advertises API-key setup (docsUrl).
 * `oauthOnly` providers (OpenAI Codex) are excluded.
 */
export const FEATURED_API_PROVIDERS: readonly ProviderMeta[] = CATALOG
  .filter((p) => !p.oauthOnly && p.docsUrl)
  .map((p) => ({ id: p.id, label: p.label, docsUrl: p.docsUrl }));

/**
 * Back-compat: providers that primarily exist as an OAuth backend. This
 * is the pi-ai-facing list used to advertise OAuth capability without loading
 * the OAuth implementation during startup or settings-shell rendering.
 */
export const OAUTH_PROVIDERS: readonly ProviderMeta[] = [
  { id: 'anthropic',          label: 'Anthropic (Claude Pro/Max)' },
  { id: 'openai',             label: 'OpenAI' },
  { id: 'kimi-coding',        label: 'Moonshot Coding Plan' },
  { id: 'meta',               label: 'meta' },
  { id: 'openrouter',         label: 'OpenRouter' },
  { id: 'radius',             label: 'radius' },
  { id: 'xai',                label: 'xai' },
  { id: 'openai-codex',       label: 'OpenAI Codex' },
  { id: 'google-gemini-cli',  label: 'Google Gemini', supportsOAuth: false },
  { id: 'google-antigravity', label: 'Google Antigravity', supportsOAuth: false },
  { id: 'github-copilot',     label: 'GitHub Copilot' },
  // Custom providers registered at runtime (features/oauth-minimax.ts).
  { id: 'minimax-portal',     label: 'MiniMax Subscription (Global)' },
  { id: 'minimax-portal-cn',  label: 'MiniMax Subscription (CN)' },
];

/**
 * OAuth alias map — when the API-key and OAuth surfaces access the **same**
 * underlying service, surface them on one card so users can pick their auth
 * method from a single entry instead of hunting for two look-alike dropdown
 * items.
 *
 * Rule of thumb: alias only when both surfaces call the same endpoint.
 *   - OpenAI ↔ OpenAI Codex → **do NOT alias** (different products; previous
 *     incident where conflating them caused confusion — keep them as two
 *     separate CATALOG entries).
 *   - MiniMax API key (`minimax-cn` → api.minimaxi.com) ↔ MiniMax OAuth CN
 *     (`minimax-portal-cn` → api.minimaxi.com) → **alias**. They're the same
 *     service, just authenticated differently. The Global OAuth surface
 *     (`minimax-portal` → api.minimax.io) stays as its own entry since its
 *     base URL differs.
 */
export const OAUTH_ALIAS_FOR: Readonly<Record<string, string>> = {
  'minimax-cn': 'minimax-portal-cn',
};

export function providerLabel(id: string): string {
  const c = CATALOG.find((p) => p.id === id);
  if (c) return c.label;
  const configured = getConfiguredOpenAICompatibleProvider(id);
  if (configured) return configured.label;
  if (EXTRA_LABELS[id]) return EXTRA_LABELS[id];
  const oauth = OAUTH_PROVIDERS.find((p) => p.id === id);
  if (oauth) return oauth.label;
  return id;
}

export function providerLabelKey(id: string): string | undefined {
  return CATALOG.find((p) => p.id === id)?.labelKey;
}

export function providerDocsUrl(id: string): string | undefined {
  return CATALOG.find((p) => p.id === id)?.docsUrl
    || getConfiguredOpenAICompatibleProvider(id)?.docsUrl;
}

export function providerSubscriptionNote(id: string): string | undefined {
  return CATALOG.find((p) => p.id === id)?.subscriptionNote;
}

export function providerRecommended(id: string): boolean {
  return CATALOG.find((p) => p.id === id)?.recommended === true;
}

export function providerManagedByOrkas(id: string): boolean {
  if (isOfficialModelProvider(id)) return true;
  return CATALOG.find((p) => p.id === id)?.managedByOrkas === true;
}

export function providerUsesCustomOpenAIConfig(id: string): boolean {
  return CATALOG.find((p) => p.id === id)?.customOpenAICompatible === true;
}

export interface CustomOpenAICompatibleRuntimeConfig {
  /** Wire protocol; omitted legacy configs use OpenAI-compatible chat completions. */
  protocol?: 'openai' | 'responses' | 'anthropic';
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  /** A saved override may equal the historical default numerically. */
  contextWindowPinned?: boolean;
  /** Curated capability metadata. Vision defaults on for unknown custom
   * models; false explicitly disables image blocks. */
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  /** Optional OpenAI-compatible reasoning effort for curated relay profiles. */
  reasoningEffort?: "low" | "medium" | "high";
}

/**
 * Providers Orkas supports via a custom adapter in
 * `model/core-agent/external-providers.ts`, NOT via pi-ai's built-in
 * provider registry. `listProviders()` treats these as API-key-capable
 * even though `listPiProviders()` doesn't list them.
 */
export const EXTERNAL_API_PROVIDERS: readonly string[] = [ORKAS_API_PROVIDER, 'moonshot', 'deepseek', 'doubao', 'custom'];

// ── Image-generation capability map ─────────────────────────────────────
//
// provider id → fixed image-gen model + which HTTP API to dispatch to.
//
// Decoupled from CURATED_MODELS on purpose:
//   - The user's chat-model selection is irrelevant. As long as they have
//     configured *any* api-key entry on a provider in this map, image
//     generation will reuse that key against the provider's fixed image
//     model — no model switch required, no extra dropdown clutter.
//   - OAuth entries are NOT eligible (every OAuth surface we ship — Anthropic
//     Pro/Max, OpenAI Codex, Gemini CLI, Antigravity, MiniMax Portal, GitHub
//     Copilot — is scope-restricted or ToS-restricted away from image gen).
//     `features/image_gen.ts::pickImageGenProfile` enforces the api_key
//     filter; this map only declares "given an api_key for X, here's how".
//
// Adding a new provider: add an entry here AND a matching adapter in
// `features/image_gen.ts::dispatchImageGen`.

export type ImageGenCapability = Omit<ConfigImageGenCapability, 'api'> & {
  api: ConfigImageGenCapability['api'] | 'orkas';
};

export const IMAGE_GEN_BY_PROVIDER: Readonly<Record<string, ImageGenCapability>> = {
  ...DEFAULT_IMAGE_GEN_BY_PROVIDER,
  [ORKAS_API_PROVIDER]: {
    model: ORKAS_API_IMAGE_MODEL,
    api: 'orkas',
    supportsEdit: true,
  },
};

export function findImageGenCapability(providerId: string): ImageGenCapability | null {
  const base = IMAGE_GEN_BY_PROVIDER[providerId] || null;
  const configured = getConfiguredImageGenCapability(providerId);
  if (!configured) return base;
  if (base?.api === 'orkas') return base;
  if (!base) {
    if (!configured.model || !configured.api) return null;
    return {
      model: configured.model,
      api: configured.api,
      supportsEdit: configured.supportsEdit === true,
    };
  }
  return {
    ...base,
    ...configured,
  };
}

/**
 * Sort provider ids by CATALOG order (authoritative). Ids not in CATALOG
 * sort after, alphabetically. Used to position "orphan" profile providers
 * at the bottom of the list.
 */
export function sortProviderIds(ids: string[]): string[] {
  const configuredOrder = new Map(
    configuredOpenAICompatibleProviders().map((provider, index) => [provider.id, index]),
  );
  return [...ids].sort((a, b) => {
    const ra = CATALOG_ORDER.has(a)
      ? (CATALOG_ORDER.get(a) as number)
      : configuredOrder.has(a)
        ? CATALOG.length + (configuredOrder.get(a) as number)
        : 1000;
    const rb = CATALOG_ORDER.has(b)
      ? (CATALOG_ORDER.get(b) as number)
      : configuredOrder.has(b)
        ? CATALOG.length + (configuredOrder.get(b) as number)
        : 1000;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

// ── Version-based model picker (catalog maintenance utility) ────────────

export interface RawModel { id: string; name?: string }

// Date snapshot suffix: -YYYYMMDD, -YYYY-MM-DD, or mid-id -YYYY-MM-DD-.
const DATE_RE = /-\d{4}-\d{2}-\d{2}(-|$)|-\d{8}(-|$)|-\d{4}(-|$)(?=[a-z])/;
// Preview / experimental / early builds shadow the rolling alias.
const PREVIEW_RE = /(?:^|[-_/])(?:preview|experimental|exp|early|beta)(?:[-_]|$)/i;
// Free mirror duplicates on openrouter etc.
const FREE_RE = /:free$/;

function normId(id: string): string {
  return id.replace(/^.+?\//, ''); // strip vendor prefix in openrouter-like ids
}

/**
 * First numeric version sequence in the id.
 *
 * Examples:
 *   "claude-opus-4-7"        → [4, 7]
 *   "gpt-5.4-mini"           → [5, 4]
 *   "gemini-2.5-pro"         → [2, 5]
 *   "grok-4.20"              → [4, 20]
 *   "llama-3.3-70b-versatile"→ [3, 3]   (stops at non-version "70b")
 *   "gpt-4o"                 → [4]      ("o" is not a digit)
 *   "groq/compound"          → []
 */
function extractVersion(id: string): number[] {
  const n = normId(id);
  const match = n.match(/(\d+(?:[.\-]\d+)*)/);
  if (!match) return [];
  return match[1].split(/[.\-]/).map((s) => parseInt(s, 10)).filter((v) => !isNaN(v));
}

/** (major, minor) tuple used to bucket models into "generations". */
function generationKey(version: number[]): string {
  if (!version.length) return '';
  if (version.length === 1) return String(version[0]);
  return `${version[0]}.${version[1]}`;
}

/** Compare two version arrays; returns positive if a > b. */
function cmpVersion(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    if (ai !== bi) return ai - bi;
  }
  return 0;
}

function cmpGenKey(a: string, b: string): number {
  return cmpVersion(parseGenKey(a), parseGenKey(b));
}
function parseGenKey(k: string): number[] {
  if (!k) return [];
  return k.split('.').map((s) => parseInt(s, 10)).filter((v) => !isNaN(v));
}

interface Scored {
  model: RawModel;
  genKey: string;
  version: number[];
  isAlias: boolean;
}

/**
 * Return every model from the latest N (major, minor) generations, sorted
 * newest → oldest. Within a generation, sort by full version descending so
 * the flagship comes before its older mini/nano siblings of the same tier.
 *
 * Filters applied before bucketing:
 *   - drop pinned snapshots (date-suffixed ids)
 *   - drop preview/experimental/beta builds
 *   - drop `:free` mirror entries (openrouter)
 *   - when `foo` and `foo-latest` both exist at the same version, keep
 *     whichever has a shorter id (stable, non-aliased).
 */
export function pickLatestGenerations(
  list: RawModel[],
  generations: number = 3,
): { id: string; name: string }[] {
  if (!Array.isArray(list) || list.length === 0) return [];

  const scored: Scored[] = [];
  for (const m of list) {
    if (!m || typeof m.id !== 'string') continue;
    if (DATE_RE.test(m.id))    continue;
    if (PREVIEW_RE.test(m.id)) continue;
    if (FREE_RE.test(m.id))    continue;
    const version = extractVersion(m.id);
    const isAlias = /-latest$/.test(m.id) || / \(latest\)$/i.test(m.name || '');
    scored.push({
      model: { id: m.id, name: m.name || m.id },
      genKey: generationKey(version),
      version,
      isAlias,
    });
  }

  // Collapse "foo" vs "foo-latest" at the same version → keep the shorter id.
  const deduped = new Map<string, Scored>();
  for (const s of scored) {
    const key = s.model.id.replace(/-latest$/, '');
    const prev = deduped.get(key);
    if (!prev) { deduped.set(key, s); continue; }
    if (cmpVersion(s.version, prev.version) > 0) { deduped.set(key, s); continue; }
    if (cmpVersion(s.version, prev.version) === 0 && prev.isAlias && !s.isAlias) {
      deduped.set(key, s);
    }
  }
  const uniq = [...deduped.values()];

  // Unique generation keys, sorted newest first.
  const genKeys = [...new Set(uniq.map((s) => s.genKey))]
    .filter((k) => k !== '')
    .sort((a, b) => cmpGenKey(b, a));

  const keepKeys = new Set(genKeys.slice(0, generations));
  const picked = uniq.filter((s) => keepKeys.has(s.genKey));

  picked.sort((a, b) => {
    const g = cmpGenKey(b.genKey, a.genKey);
    if (g !== 0) return g;
    const v = cmpVersion(b.version, a.version);
    if (v !== 0) return v;
    return a.model.id.localeCompare(b.model.id);
  });

  return picked.map((s) => ({ id: s.model.id, name: cleanName(s.model.name || s.model.id) }));
}

/** Strip "(latest)" / "(YYYY-MM-DD)" noise from names for display. */
function cleanName(raw: string): string {
  return String(raw || '')
    .replace(/\s*\(latest\)$/i, '')
    .replace(/\s*\(\d{4}-\d{2}-\d{2}\)$/, '')
    .trim();
}

function isReservedConfiguredProviderId(id: string): boolean {
  return CATALOG_ORDER.has(id) || isOfficialModelProvider(id);
}

export function configuredOpenAICompatibleProviders(): OpenAICompatibleProviderConfig[] {
  return getConfiguredOpenAICompatibleProviderConfigs().filter((provider) => (
    !isReservedConfiguredProviderId(provider.id)
    && curatedModelsFor(provider.id).length > 0
  ));
}

export function getConfiguredOpenAICompatibleProvider(
  providerId: string,
): OpenAICompatibleProviderConfig | null {
  const id = String(providerId || '').trim();
  if (!id || isReservedConfiguredProviderId(id)) return null;
  if (curatedModelsFor(id).length === 0) return null;
  return getConfiguredOpenAICompatibleProviderConfig(id);
}

export function isExternalApiProvider(providerId: string): boolean {
  const id = String(providerId || '').trim();
  return EXTERNAL_API_PROVIDERS.includes(id)
    || getConfiguredOpenAICompatibleProvider(id) !== null;
}

export function modelOutputLimitExceedsWindow(
  model: { contextWindow?: number; maxTokens?: number } | null | undefined,
): boolean {
  if (!model) return false;
  return typeof model.contextWindow === 'number' && model.contextWindow > 0
    && typeof model.maxTokens === 'number' && model.maxTokens >= model.contextWindow;
}
