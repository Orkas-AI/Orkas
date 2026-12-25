/**
 * Public, provider-neutral model catalog shared by Orkas and the open-source
 * build. Keep provider execution, authentication, routing, and managed Orkas
 * entries out of this file so it can be mirrored byte-for-byte.
 */

export interface ProviderModelEntry {
  id: string;
  name: string;
  /** Hide a new-selection shortcut while retaining saved-entry validation and
   * runtime compatibility. This does not migrate or retire the model. */
  hiddenFromPicker?: boolean;
  /** Highlights the preferred bundled official model in product surfaces.
   * This is presentation metadata only and does not affect routing. */
  recommended?: boolean;
  /** Product-facing capability summary shown for bundled official models.
   * These labels are descriptive only: they are not selectable model ids and
   * never participate in client-side routing. */
  includedModels?: string[];
  /** Complete product-facing paragraph for an official model. When present,
   * product surfaces display it verbatim instead of generating fallback copy. */
  description?: string;
  /** Bundled model metadata to clone when this advertised id is newer than
   * the model runtime shipped by a client. The request still uses `id`. */
  template?: string;
  contextWindow?: number;
  /** Output tokens the host reserves for this model: subtracted from
   * `contextWindow` when deriving input budgets, and the value sent as the
   * request's output limit unless the provider hook applies the provider's
   * own default. It is the host's reservation, not the provider's ceiling —
   * reserving a 384K ceiling on a 1M window left a third of it idle for output
   * no turn produced. Must be smaller than `contextWindow`; a row that is not
   * has its limit dropped at runtime and reported. */
  maxTokens?: number;
  /** Explicit visual capability for any Server-configured model. Omit to
   * preserve a built-in/template model's protocol metadata; declarative
   * OpenAI-compatible models default unknown ids to visual input. */
  supportsVision?: boolean;
  /** Maximum image inputs Orkas may send in one model request. This is a
   * quantity limit, not the primary capability flag. Zero remains a legacy
   * text-only declaration. Omit when the provider/model limit is unknown; the
   * runtime then uses the Orkas product limit. */
  maxInputImages?: number;
}

export const PUBLIC_PROVIDER_MODELS: Readonly<Record<string, readonly ProviderModelEntry[]>> = {
  anthropic: [
    { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', maxInputImages: 20 },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', maxInputImages: 20 },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', maxInputImages: 20 },
    { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', maxInputImages: 20 },
    { id: 'claude-fable-5-1', name: 'Claude Fable 5.1', maxInputImages: 20 },
    { id: 'claude-opus-5', name: 'Claude Opus 5', maxInputImages: 20 },
    { id: 'claude-fable-5', name: 'Claude Fable 5', maxInputImages: 20 },
    { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', maxInputImages: 20 },
  ],
  'openai-codex': [
    // Context windows come from pi-ai. Output reservations remain independent
    // of the vendor ceiling; main turns send no output limit
    // (see omitReservedOutputLimitForProvider).
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'gpt-6-sol', name: 'GPT-6 Sol', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', template: 'gpt-5.5', maxTokens: 64000, maxInputImages: 20 },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', template: 'gpt-5.5', maxTokens: 64000, maxInputImages: 20 },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', template: 'gpt-5.5', maxTokens: 64000, maxInputImages: 20 },
  ],
  openai: [
    // Context windows come from pi-ai. Output reservations remain independent
    // of the vendor ceiling; main turns send no output limit
    // (see omitReservedOutputLimitForProvider).
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'gpt-6-sol', name: 'GPT-6 Sol', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna', maxTokens: 64_000, maxInputImages: 20 },
    { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', template: 'gpt-5.5', maxTokens: 64000, maxInputImages: 20 },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', template: 'gpt-5.5', maxTokens: 64000, maxInputImages: 20 },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', template: 'gpt-5.5', maxTokens: 64000, maxInputImages: 20 },
  ],
  google: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', maxInputImages: 20 },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', maxInputImages: 20 },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', maxInputImages: 20 },
    { id: 'gemini-4-argon', name: 'Gemini 4 Argon', maxInputImages: 20 },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', maxInputImages: 20 },
    { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', maxInputImages: 20 },
    { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash', maxInputImages: 20, hiddenFromPicker: true },
    { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro (preview)', maxInputImages: 20, hiddenFromPicker: true },
  ],
  zai: [
    { id: 'glm-5.3', name: 'GLM-5.3' },
    { id: 'glm-5.2', name: 'GLM-5.2' },
  ],
  moonshot: [
    { id: 'kimi-k3', name: 'Kimi K3', contextWindow: 1_000_000, maxTokens: 131072 },
    { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code' },
  ],
  'kimi-coding': [
    { id: 'k3', name: 'Kimi K3', template: 'kimi-for-coding', contextWindow: 1_000_000, maxTokens: 131072 },
    // Retain the host's input budget when the SDK advertises a larger output limit.
    { id: 'k3-256k', name: 'Kimi K3 (256K)', maxTokens: 131_072 },
    { id: 'kimi-for-coding', name: 'Kimi K2.8 Preview' },
    { id: 'k2p7', name: 'Kimi K2.7 Code', hiddenFromPicker: true },
  ],
  'minimax-cn': [
    { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', template: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 131072, maxInputImages: 20 },
    { id: 'MiniMax-M3', name: 'MiniMax 3' },
    { id: 'MiniMax-M2.7', name: 'MiniMax 2.7', hiddenFromPicker: true },
  ],
  'minimax-portal': [
    { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', template: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 131072, maxInputImages: 20 },
    { id: 'MiniMax-M3', name: 'MiniMax 3' },
    { id: 'MiniMax-M2.7', name: 'MiniMax 2.7', hiddenFromPicker: true },
  ],
  'minimax-portal-cn': [
    { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', template: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 131072, maxInputImages: 20 },
    { id: 'MiniMax-M3', name: 'MiniMax 3' },
    { id: 'MiniMax-M2.7', name: 'MiniMax 2.7', hiddenFromPicker: true },
  ],
  deepseek: [
    { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000, maxTokens: 128_000, supportsVision: true, maxInputImages: 600 },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 128_000, supportsVision: false },
    { id: 'deepseek-v4-flash-vision-exp', name: 'DeepSeek V4 Flash Vision', contextWindow: 1_000_000, maxTokens: 128_000, supportsVision: true, maxInputImages: 600 },
    { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', contextWindow: 1_000_000, maxTokens: 128_000, supportsVision: false },
  ],
  doubao: [
    // September Pro advertises 1024K; the host uses the requested decimal 1M.
    // Turbo retains its 256K window. Both reserve 32K for output rather than
    // the vendor's 256K output ceiling.
    { id: 'doubao-seed-2-1-pro-260915', name: 'Doubao Seed 2.1 Pro', contextWindow: 1_000_000, maxTokens: 32768, maxInputImages: 20 },
    { id: 'doubao-seed-2-1-turbo-260628', name: 'Doubao Seed 2.1 Turbo', contextWindow: 256000, maxTokens: 32768, maxInputImages: 20 },
    { id: 'doubao-seed-2-0-pro-260215', name: 'Doubao Seed 2.0 Pro' },
    { id: 'doubao-seed-2-0-lite-260428', name: 'Doubao Seed 2.0 Lite' },
  ],
  openrouter: [
    // Settings also accepts a user-entered OpenRouter model id.
    { id: 'anthropic/claude-opus-5.6', name: 'Claude Opus 5.6', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'anthropic/claude-sonnet-5.6', name: 'Claude Sonnet 5.6', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'anthropic/claude-opus-5.5', name: 'Claude Opus 5.5', maxInputImages: 20 },
    { id: 'anthropic/claude-sonnet-5.5', name: 'Claude Sonnet 5.5', maxInputImages: 20 },
    { id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', maxInputImages: 20 },
    { id: 'anthropic/claude-fable-5.2', name: 'Claude Fable 5.2', maxInputImages: 20 },
    { id: 'anthropic/claude-fable-5.1', name: 'Claude Fable 5.1', maxInputImages: 20 },
    { id: 'anthropic/claude-opus-5', name: 'Claude Opus 5', maxInputImages: 20 },
    { id: 'anthropic/claude-fable-5', name: 'Claude Fable 5', maxInputImages: 20 },
    { id: 'anthropic/claude-sonnet-5', name: 'Claude Sonnet 5', maxInputImages: 20 },
    { id: 'openai/gpt-6.3-astra', name: 'GPT-6.3 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'openai/gpt-6.2-astra', name: 'GPT-6.2 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', maxInputImages: 20 },
    { id: 'openai/gpt-6.1-sol', name: 'GPT-6.1 Sol', maxInputImages: 20 },
    { id: 'openai/gpt-6.1-terra', name: 'GPT-6.1 Terra', maxInputImages: 20 },
    { id: 'openai/gpt-6-astra', name: 'GPT-6 Astra', maxTokens: 128_000, maxInputImages: 20 },
    { id: 'openai/gpt-6-sol', name: 'GPT-6 Sol', maxInputImages: 20 },
    { id: 'openai/gpt-6-luna', name: 'GPT-6 Luna', maxInputImages: 20 },
    { id: 'openai/gpt-5.6-sol', name: 'GPT-5.6 Sol', template: 'openai/gpt-5.5', maxInputImages: 20 },
    { id: 'openai/gpt-5.6-terra', name: 'GPT-5.6 Terra', template: 'openai/gpt-5.5', maxInputImages: 20 },
    { id: 'openai/gpt-5.6-luna', name: 'GPT-5.6 Luna', template: 'openai/gpt-5.5', maxInputImages: 20 },
    // Keep host reservations independent of the SDK's near-window output
    // ceilings so a catalog refresh does not squeeze long-conversation input.
    { id: 'google/gemini-4-neon', name: 'Gemini 4 Neon', maxTokens: 65536, maxInputImages: 20 },
    { id: 'google/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', maxTokens: 65536, maxInputImages: 20 },
    { id: 'google/gemini-4-carbon', name: 'Gemini 4 Carbon', maxTokens: 65536, maxInputImages: 20 },
    { id: 'google/gemini-4-argon', name: 'Gemini 4 Argon', maxTokens: 65536, maxInputImages: 20 },
    { id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash', maxInputImages: 20 },
    { id: 'google/gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', maxInputImages: 20 },
    { id: 'google/gemini-3.7-flash', name: 'Gemini 3.7 Flash', maxInputImages: 20, hiddenFromPicker: true },
    { id: 'google/gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro (preview)', maxInputImages: 20, hiddenFromPicker: true },
    { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', template: 'deepseek/deepseek-v4-flash-vision-exp', contextWindow: 1_000_000, maxTokens: 128_000, supportsVision: true, maxInputImages: 20 },
    { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    { id: 'deepseek/deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash 0731', template: 'deepseek/deepseek-v4-flash', contextWindow: 1_000_000, maxTokens: 128000 },
    { id: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', contextWindow: 770_000, maxTokens: 128_000 },
    { id: 'moonshotai/kimi-k3', name: 'Kimi K3', maxInputImages: 20 },
    // 256K windows reserve 32K, as Doubao Turbo above and direct Kimi K2.7 Code do.
    { id: 'moonshotai/kimi-k2.7-code', name: 'Kimi K2.7 Code', maxTokens: 32768 },
    { id: 'qwen/qwen4-max', name: 'Qwen4 Max', maxTokens: 128_000 },
    { id: 'qwen/qwen4-35b-a3b', name: 'Qwen4 35B A3B', maxInputImages: 20 },
    { id: 'qwen/qwen3.8-max-0902', name: 'Qwen3.8 Max (0902)', maxInputImages: 20 },
    { id: 'qwen/qwen3.8-flash', name: 'Qwen3.8 Flash', maxInputImages: 20 },
    { id: 'qwen/qwen3.7-plus', name: 'Qwen3.7 Plus', maxInputImages: 20 },
    { id: 'qwen/qwen3-coder-next', name: 'Qwen3 Coder Next', maxTokens: 32768 },
    { id: 'z-ai/glm-5.4', name: 'GLM-5.4', maxTokens: 128_000 },
    { id: 'z-ai/glm-5.2', name: 'GLM-5.2', maxTokens: 131072 },
    { id: 'z-ai/glm-5.1', name: 'GLM-5.1' },
    // The MiniMax endpoint still has a 1M context even when the gateway advertises a larger maximum.
    { id: 'minimax/minimax-m4', name: 'MiniMax M4', contextWindow: 1000000, maxTokens: 131072, maxInputImages: 20 },
    { id: 'minimax/minimax-m3', name: 'MiniMax 3', maxTokens: 131072 },
    // Keep the host reservation when the SDK raises the vendor's ceiling.
    { id: 'minimax/minimax-m2.7', name: 'MiniMax 2.7', maxTokens: 131072 },
    // OpenRouter retired both IDs. Keeping them curated prevents the generic
    // custom-ID fallback and preserves their labels in saved configurations.
    { id: 'xiaomi/mimo-v2.5-pro', name: 'Xiaomi MiMo V2.5 Pro', maxTokens: 131072, hiddenFromPicker: true },
    { id: 'xiaomi/mimo-v2.5', name: 'Xiaomi MiMo V2.5', maxTokens: 65536, hiddenFromPicker: true },
    { id: 'x-ai/grok-4.20', name: 'Grok 4.20', maxTokens: 131072, maxInputImages: 20 },
    { id: 'x-ai/grok-4.5', name: 'Grok 4.5', maxTokens: 131072, maxInputImages: 20 },
  ],
};
