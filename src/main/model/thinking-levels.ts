import type { Api, Model, ModelThinkingLevel, ThinkingLevelMap } from '@earendil-works/pi-ai';
import type { CustomOpenAICompatibleRuntimeConfig } from './provider_catalog';

const LEVELS: readonly ModelThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const GENERIC_LEVELS: readonly ModelThinkingLevel[] = ['low', 'medium', 'high'];
const DEEPSEEK_LEVELS = {
  off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max',
} satisfies ThinkingLevelMap;

export function isModelThinkingLevel(value: unknown): value is ModelThinkingLevel {
  return LEVELS.includes(value as ModelThinkingLevel);
}

export function directDeepSeekThinkingMap(model: string) {
  return /^(deepseek-flash|deepseek-v4-(?:pro|flash(?:-vision-exp)?))$/.test(model) ? DEEPSEEK_LEVELS : undefined;
}

export function customThinkingProvider(config: CustomOpenAICompatibleRuntimeConfig): string | undefined {
  const base = config.baseUrl.replace(/\/+$/, '');
  const messages = config.protocol === 'anthropic';
  if (messages && base === 'https://api.anthropic.com') return 'anthropic';
  if (!messages && base === 'https://api.openai.com/v1') return 'openai';
  if (messages ? base === 'https://api.deepseek.com/anthropic' : /^https:\/\/api\.deepseek\.com(?:\/v1)?$/.test(base)) {
    return 'deepseek';
  }
  return undefined;
}

/** An explicit SDK map owns the supported enum. Collapse aliases to the
 * canonical choice when both would send the same upstream value. */
export function modelThinkingLevels(model: Pick<Model<Api>, 'reasoning' | 'thinkingLevelMap' | 'api' | 'compat'>): readonly ModelThinkingLevel[] {
  if (!model.reasoning) return [];
  const declared = model.thinkingLevelMap as Partial<Record<ModelThinkingLevel, string | null>> | undefined;
  const compat = model.compat as { forceAdaptiveThinking?: boolean; supportsReasoningEffort?: boolean } | undefined;
  if (model.api === 'openai-completions' && compat?.supportsReasoningEffort === false) {
    return typeof declared?.off === 'string' ? ['off'] : [];
  }
  if (!declared) return GENERIC_LEVELS;
  // Pi's adaptive Messages adapter maps an undeclared Minimal to Low.
  const map = model.api === 'anthropic-messages' && compat?.forceAdaptiveThinking
    ? { minimal: 'low', ...declared } : declared;
  const used = new Set<string>();
  return LEVELS.filter(level => {
    const mapped = map[level];
    if (mapped === null || (['off', 'xhigh', 'max'].includes(level) && mapped === undefined)) return false;
    if (mapped && mapped !== level && LEVELS.some(other => other === mapped
      && (map[other] === undefined || map[other] === mapped))) return false;
    const wireLevel = mapped ?? level;
    if (used.has(wireLevel)) return false;
    used.add(wireLevel);
    return true;
  });
}

/** An arbitrary gateway may reuse an official model ID. Only inherit native
 * thinking controls when its endpoint, wire API and model ID match. */
export async function resolveCustomThinkingModel(model: string, config: CustomOpenAICompatibleRuntimeConfig): Promise<{
  levels: readonly ModelThinkingLevel[];
  thinkingLevelMap?: ThinkingLevelMap;
  forceAdaptiveThinking?: boolean;
  messagesExplicitOff?: boolean;
}> {
  const base = config.baseUrl.replace(/\/+$/, '');
  const protocol = config.protocol ?? 'openai';
  const provider = customThinkingProvider(config);
  const deepSeek = provider === 'deepseek' ? directDeepSeekThinkingMap(model) : undefined;
  if (deepSeek) {
    const api = protocol === 'responses' ? 'openai-responses' : protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions';
    const thinkingLevelMap = protocol === 'responses' ? { ...deepSeek, off: 'none' } : deepSeek;
    return { levels: modelThinkingLevels({ reasoning: true, api, thinkingLevelMap }), thinkingLevelMap,
      ...(protocol === 'anthropic' ? { forceAdaptiveThinking: true, messagesExplicitOff: true } : {}) };
  }
  if (provider === 'openai' || provider === 'anthropic') {
    const { getBuiltinModel } = await import('@earendil-works/pi-ai/providers/all');
    const native = getBuiltinModel(provider, model as never) as Model<Api> | undefined;
    const api = protocol === 'anthropic' ? 'anthropic-messages' : protocol === 'responses' ? 'openai-responses' : 'openai-completions';
    // The official OpenAI effort enum is per model. The two APIs use
    // different field names, but the SDK catalogs those models under Responses.
    const sameOpenAIModel = provider === 'openai' && api === 'openai-completions' && native?.api === 'openai-responses';
    if (native && (native.api === api || sameOpenAIModel) && native.baseUrl.replace(/\/+$/, '') === base) {
      const compat = native.compat as { forceAdaptiveThinking?: boolean } | undefined;
      return { levels: modelThinkingLevels(native), thinkingLevelMap: native.thinkingLevelMap,
        forceAdaptiveThinking: compat?.forceAdaptiveThinking === true };
    }
  }
  return { levels: config.supportsReasoning === false ? [] : GENERIC_LEVELS };
}
