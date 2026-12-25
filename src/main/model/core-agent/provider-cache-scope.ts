import { createHash } from 'node:crypto';
import type { Api, Model } from '@earendil-works/pi-ai';

const CHAT_CACHE_PROVIDERS = new Set(['zai', 'kimi-coding', 'moonshot', 'doubao']);

export function supportsChatCacheKey(provider: string, model: string): boolean {
  return CHAT_CACHE_PROVIDERS.has(provider) || (provider === 'openrouter' && model.startsWith('openai/gpt-'));
}

export function oneShotCacheProtocol(model: Model<Api> | null | undefined): 'chat' | 'responses' | undefined {
  if (!model || (model.compat && 'promptCacheKeyMode' in model.compat && model.compat.promptCacheKeyMode === 'disabled')) return;
  if (model.api === 'openai-responses' || model.api === 'openai-codex-responses') return 'responses';
  if (model.api === 'openai-completions' && supportsChatCacheKey(model.provider, model.id)) return 'chat';
}

/** Enable SDK key emission independently of retention on a request-local model. */
export function withChatCacheKey(model: Model<Api>): Model<Api> {
  if (oneShotCacheProtocol(model) !== 'chat') return model;
  return { ...model, compat: { ...model.compat, promptCacheKeyMode: 'enabled' } };
}

/** Stable across chats/devices and credential refresh, without sending raw uid.
 * This is a domain-separated pseudonym, not authentication or encryption.
 * Missing/anonymous scope retains per-chat SDK behavior instead of sharing it. */
export function providerUserCacheKey(userId: string | null | undefined): string | undefined {
  if (!userId || userId === 'anonymous') return undefined;
  return createHash('sha256').update(JSON.stringify(['orkas:user-cache:v1', userId])).digest('hex');
}
