import { createHash } from 'node:crypto';
import type { CompletionParams, LLMProvider, StreamEvent } from '#core-agent';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { CustomOpenAICompatibleRuntimeConfig } from '../provider_catalog';
import { readRejectedProviderParameter } from './provider-parameter-rejection';

type ThinkingScope = CustomOpenAICompatibleRuntimeConfig & { apiKey: string; modelId: string; userCacheKey?: string };
type FetchWrapper = (next: typeof globalThis.fetch) => typeof globalThis.fetch;

const rejectedLevels = new Map<string, number>();
const MAX_REJECTIONS = 128;
const REJECTION_TTL_MS = 24 * 60 * 60 * 1000;
const THINKING_FIELDS = {
  openai: ['reasoning_effort', 'thinking', 'thinking.type'],
  responses: ['reasoning', 'reasoning.effort'],
  anthropic: ['thinking', 'thinking.type', 'thinking.budget_tokens', 'output_config.effort'],
};

function rejectionKey(scope: ThinkingScope, level: ModelThinkingLevel): string {
  return createHash('sha256').update(JSON.stringify([
    scope.userCacheKey, scope.apiKey, scope.baseUrl, scope.protocol ?? 'openai', scope.modelId,
    scope.contextWindow, scope.maxTokens, scope.contextWindowPinned, scope.supportsVision,
    scope.supportsReasoning, scope.reasoningEffort, level,
  ])).digest('hex');
}

function recentlyRejected(key: string): boolean {
  const expires = rejectedLevels.get(key);
  if (expires === undefined) return false;
  if (expires > Date.now()) return true;
  rejectedLevels.delete(key);
  return false;
}

export function customThinkingWasRejected(scope: ThinkingScope, level: ModelThinkingLevel): boolean {
  return recentlyRejected(rejectionKey(scope, level));
}

function rememberRejection(key: string): void {
  rejectedLevels.delete(key);
  if (rejectedLevels.size >= MAX_REJECTIONS) rejectedLevels.delete(rejectedLevels.keys().next().value!);
  rejectedLevels.set(key, Date.now() + REJECTION_TTL_MS);
}

async function rejectedThinking(response: Response, init: RequestInit | undefined, scope: ThinkingScope): Promise<boolean> {
  if (response.status !== 400 || init?.signal?.aborted || init?.method?.toUpperCase() !== 'POST'
    || typeof init.body !== 'string') return false;
  const error = await readRejectedProviderParameter(response, init.signal);
  if (!error || !['unsupported_parameter', 'unsupported_value'].includes(error.code)
    || !THINKING_FIELDS[scope.protocol ?? 'openai'].includes(error.param) || init.signal?.aborted) return false;
  let body: Record<string, unknown>;
  try { body = JSON.parse(init.body); } catch { return false; }
  if (body?.model !== scope.modelId) return false;
  const [field, child] = error.param.split('.');
  if (!Object.hasOwn(body, field)) return false;
  const value = body[field];
  return !child || (!!value && typeof value === 'object' && Object.hasOwn(value, child));
}

/** Negotiates a selected preference only after a structured pre-generation HTTP
 * rejection. Rebuild through the default adapter so SDK-added controls and
 * token limits also return to their original values. */
export function withCustomThinkingFallback(
  scope: ThinkingScope, level: ModelThinkingLevel, defaults: LLMProvider,
  createSelected: (observe?: FetchWrapper) => LLMProvider,
): LLMProvider {
  const selected = createSelected();
  const key = rejectionKey(scope, level);
  const usesPreference = (params: CompletionParams) => params.model === scope.modelId && params.reasoning === level
    && params.requestMetadata?.modelThinkingPreference === true;
  const defaultRequest = (params: CompletionParams) => ({ ...params, reasoning: undefined });

  function observeAttempt(params: CompletionParams) {
    let rejected = false;
    const provider = createSelected(next => async (input, init) => {
      const response = await next(input, init);
      rejected = await rejectedThinking(response, init, scope);
      return response;
    });
    return { provider, canFallback: () => rejected && !params.signal?.aborted };
  }

  return {
    ...defaults,
    async complete(params) {
      if (params.reasoning === undefined) return defaults.complete(params);
      if (!usesPreference(params)) return selected.complete(params);
      if (recentlyRejected(key)) return defaults.complete(defaultRequest(params));
      const attempt = observeAttempt(params);
      try {
        return await attempt.provider.complete(params);
      } catch (error) {
        if (!attempt.canFallback()) throw error;
        rememberRejection(key);
        return defaults.complete(defaultRequest(params));
      }
    },
    async *stream(params) {
      if (params.reasoning === undefined || (usesPreference(params) && recentlyRejected(key))) {
        yield* defaults.stream(defaultRequest(params));
        return;
      }
      if (!usesPreference(params)) {
        yield* selected.stream(params);
        return;
      }
      const attempt = observeAttempt(params);
      let emitted = false;
      let rejection: Extract<StreamEvent, { type: 'error' }> | undefined;
      try {
        for await (const event of attempt.provider.stream(params)) {
          if (!emitted && event.type === 'error' && attempt.canFallback()) {
            rejection = event;
            break;
          }
          emitted = true;
          yield event;
        }
      } catch (error) {
        if (emitted || !attempt.canFallback()) throw error;
        rememberRejection(key);
        yield* defaults.stream(defaultRequest(params));
        return;
      }
      if (rejection) {
        if (!attempt.canFallback()) {
          yield rejection;
          return;
        }
        rememberRejection(key);
        yield* defaults.stream(defaultRequest(params));
      }
    },
  };
}
