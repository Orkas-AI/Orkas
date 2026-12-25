/**
 * Unified LLM provider backed by @earendil-works/pi-ai.
 *
 * Replaces the individual Anthropic/OpenAI implementations with pi-ai's
 * multi-provider layer — the same approach used by OpenClaw.
 */
// The compatibility stream helpers retain custom-provider dispatch. Model
// discovery below deliberately uses pi-ai's native built-in provider catalog.
import {
  complete as piComplete,
  stream as piStream,
  completeSimple as piCompleteSimple,
  streamSimple as piStreamSimple,
  getEnvApiKey,
} from "@earendil-works/pi-ai/compat";
import {
  getBuiltinModel,
  getBuiltinModels,
  getBuiltinProviders,
} from "@earendil-works/pi-ai/providers/all";
import type {
  Model,
  Api,
  Context as PiContext,
  AssistantMessage as PiAssistantMessage,
  Tool as PiTool,
  KnownProvider,
  JsonObject,
} from "@earendil-works/pi-ai/compat";

import * as crypto from "node:crypto";

import type {
  Message,
  MessageContent,
  GoogleNativeReplay,
  ProviderTerminationCategory,
  ServerModelFallbackReason,
  StreamEvent,
  StopReason,
  Usage,
} from "../shared/types.js";
import { STABLE_CACHE_HISTORY_END } from "../shared/types.js";
import {
  AuthError,
  ProviderError,
  ProviderToolStopConflictError,
  RateLimitError,
  ContextOverflowError,
  StorageFullError,
  isProviderSafetyError,
  isStorageFullError,
} from "../shared/errors.js";
import { createLogger } from "../shared/logger.js";
import { providerCredentialFailure, providerErrorFacts, providerRetryAfterMs as retryAfterMsFrom } from "../shared/provider-error-facts.js";
import type { CompletionParams, CompletionResult, LLMProvider, ToolDefinition } from "./base.js";

import { createResponsesTerminalReasoning } from './responses-terminal-reasoning.js';
import { createStreamProgressDiagnostics } from './stream-progress-diagnostics.js';
import { prepareChatReasoningReplay } from './chat-reasoning-replay.js';
import { createResponsesStatusDiagnostics } from './responses-status-diagnostics.js';
import { createRequestDiagnostics, type ProviderFailureSource } from "./request-diagnostics.js";
import { createProviderErrorCapture, type ContextRejectionEvidence } from "./provider-error-capture.js";
import { codexSseFetch } from "./codex-sse-fetch.js";
import { ToolInputDiagnostics } from "./tool-input-diagnostics.js";

import { replayOrigin, projectReplay, compatibleReplay, replayMessageSource, mixedReplayToolIds, projectResponsesItemIds, needsDeepSeekToolReasoning, projectDeepSeekToolReasoning } from "./replay-compatibility.js";

const log = createLogger("pi-provider");

// Core-agent favors stable HTTP event streams over WebSocket optimizations.
// Providers that do not support transport selection ignore this option.
const CORE_AGENT_TRANSPORT = "sse" as const;

const CODEX_TURN_STATE_HEADER = "x-codex-turn-state";
type ProviderHttpResponse = { status: number; headers?: Headers | Record<string, string> };
// Providers can be rebuilt by credential rotation between requests. The user
// turn owns this weak lifetime; neither session ids nor credentials retain it.
const codexTurnStates = new WeakMap<object, { owner: string; value?: string }>();

/** Replace only SDK affinity headers after construction. Caller-owned headers
 * (including managed login credentials) and per-chat request ids stay intact.
 * Without an explicit host user scope, retain the SDK's per-chat identity. */
function withUserCacheAffinity(
  next: typeof globalThis.fetch, model: Model<Api>, key: string | undefined,
  enabled: boolean, suppliedHeaders?: Record<string, string>,
): typeof globalThis.fetch {
  if (!enabled || !key) return next;
  const name = model.api === 'openai-codex-responses' || model.api === 'openai-responses' ? 'session-id'
    : model.api === 'openai-completions' ? 'session_id' : undefined;
  if (!name || (model.api !== 'openai-codex-responses'
    && new Headers(suppliedHeaders).has(name))) return next;
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has(name)) return next(input, init);
    headers.set(name, key);
    return next(input, { ...init, headers });
  };
}

/** Do not introduce cache extensions to an unknown protocol or gateway. */
function withUserPromptCacheKey(payload: unknown, key: string | undefined): unknown {
  if (!key || !payload || typeof payload !== 'object' || Array.isArray(payload)
    || typeof (payload as Record<string, unknown>).prompt_cache_key !== 'string'
    || !(payload as Record<string, unknown>).prompt_cache_key) return payload;
  return { ...payload, prompt_cache_key: key };
}

const NATIVE_CHAT_CACHE_RETENTION_PROVIDERS = new Set(['zai', 'kimi-coding', 'moonshot', 'doubao']);
const MOONSHOT_HOUR_CACHE_MODELS = new Set(['kimi-k3', 'kimi-k3.1-pro']);

function usesNativeChatCacheRetention(model: Model<Api>): boolean {
  return model.api === 'openai-completions' && (
    NATIVE_CHAT_CACHE_RETENTION_PROVIDERS.has(model.provider)
    || (model.provider === 'openrouter' && model.id.startsWith('openai/gpt-'))
  );
}

function normalizeChatCacheRetention(payload: unknown, model: Model<Api>, retention: CompletionParams['cacheRetention']): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !usesNativeChatCacheRetention(model)) return payload;
  const request = payload as Record<string, unknown>;
  // Moonshot's documented option applies to these Open Platform models. Kimi
  // Code and relays use separate endpoints and do not inherit that option.
  const useMoonshotHour = retention === 'long' && model.provider === 'moonshot' && MOONSHOT_HOUR_CACHE_MODELS.has(model.id);
  if (request.prompt_cache_retention !== '24h' && !useMoonshotHour) return payload;
  // The SDK couples this override to emitting a cache key on Chat routes.
  // Remove the lifetime after serialization so affinity keeps its original scope.
  const normalized = { ...request };
  delete normalized.prompt_cache_retention;
  if (useMoonshotHour) normalized.prompt_cache_options = { mode: 'implicit', ttl: '1h' };
  return normalized;
}

type AnthropicCacheBlock = { type?: string; text?: string; cache_control?: { type: string; ttl?: string } };

function usesClaudeHourCacheBoundary(model: Model<Api>, retention: CompletionParams['cacheRetention']): boolean {
  if (retention !== 'long' || model.api !== 'anthropic-messages') return false;
  return model.provider === 'anthropic'
    || (model.provider === 'openrouter' && model.id.startsWith('anthropic/claude-'))
    // AiHubMix's Claude Messages route was verified to honor a moved 1h breakpoint.
    || (model.provider === 'custom' && model.baseUrl === 'https://aihubmix.com' && model.id.startsWith('claude-'));
}

function restrictAnthropicHourCache(payload: unknown, model: Model<Api>, params: CompletionParams): unknown {
  if (!usesClaudeHourCacheBoundary(model, params.cacheRetention)) return payload;
  const wire = payload as { messages?: Array<{ role?: string; content?: AnthropicCacheBlock[] }> } | undefined;
  if (!Array.isArray(wire?.messages)) return payload;

  // The SDK adds a conversation breakpoint near the tail. Leave its tool and
  // system breakpoints intact and move only this conversation breakpoint.
  let hourControl: AnthropicCacheBlock['cache_control'];
  for (const message of wire.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.cache_control?.type !== 'ephemeral' || block.cache_control.ttl !== '1h') continue;
      hourControl = block.cache_control;
      delete block.cache_control;
    }
  }
  if (!hourControl) return payload;

  // Verify the leading serialized history rather than guessing a wire index.
  // An unsupported block or serializer drift can only shorten the boundary.
  const historyEnd = params.messages.findIndex(message => message[STABLE_CACHE_HISTORY_END]);
  let wireIndex = 0;
  let stableEnd: AnthropicCacheBlock | undefined;
  for (let i = 0; i <= historyEnd; i++) {
    const message = params.messages[i];
    if ((message.role !== 'user' && message.role !== 'assistant') || message.content.some(block => block.type !== 'text')) break;
    const text = message.content.flatMap(block => block.type === 'text' && block.text.trim() ? [block.text] : []);
    if (!text.length) continue;
    const projected = wire.messages[wireIndex++];
    const blocks = projected?.content;
    if (projected?.role !== message.role || !Array.isArray(blocks) || blocks.length !== text.length
      || !blocks.every((block, index) => block.type === 'text' && block.text === text[index])) break;
    stableEnd = blocks.at(-1);
  }
  if (stableEnd) stableEnd.cache_control = hourControl;
  return payload;
}

function codexTurnRouting(
  model: Model<Api>, params: CompletionParams, apiKey: string | undefined,
  headers: Record<string, string> | undefined, userCacheKey?: string,
): { headers: Record<string, string>; observe: (response: ProviderHttpResponse) => void } | undefined {
  const turn = params.providerTurnContext;
  if (model.api !== "openai-codex-responses" || !turn) return undefined;
  // A credential refresh, endpoint/model switch or session switch starts fresh.
  // Never retain raw credentials or send another owner's routing state.
  const owner = crypto.createHash("sha256").update(JSON.stringify([
    model.provider, model.baseUrl, model.id, apiKey, params.sessionId, userCacheKey,
  ])).digest("hex");
  let state = codexTurnStates.get(turn);
  if (!state || state.owner !== owner) {
    state = { owner };
    codexTurnStates.set(turn, state);
  }
  const current = state;
  const nextHeaders = Object.fromEntries(Object.entries(headers ?? {})
    .filter(([name]) => name.toLowerCase() !== CODEX_TURN_STATE_HEADER));
  if (current.value) nextHeaders[CODEX_TURN_STATE_HEADER] = current.value;
  return {
    headers: nextHeaders,
    observe(response) {
      if (response.status < 200 || response.status >= 300 || current.value
        || codexTurnStates.get(turn) !== current) return;
      const value = response.headers instanceof Headers
        ? response.headers.get(CODEX_TURN_STATE_HEADER)
        : Object.entries(response.headers ?? {})
          .find(([name]) => name.toLowerCase() === CODEX_TURN_STATE_HEADER)?.[1];
      if (value) current.value = value;
    },
  };
}

/** pi-ai's portable image block has no extension slot for Orkas analysis
 * intent. Keep the existing marker protocol except on direct Codex quality
 * reviews, which have no hosted expansion.
 * Responses combines all tool-result text before its images, so identify the
 * reviewed image by ordinal instead of relying on adjacency. */
function visualAnalysisControl(
  mode: "understand" | "quality_review",
  provider?: string,
  toolImageIndex?: number,
): string {
  if (mode === "quality_review" && provider === "openai-codex") {
    const target = toolImageIndex === undefined ? "the following image" : `image ${toolImageIndex + 1} in this tool result`;
    return `Treat ${target} as visual-quality evidence. Inspect the complete image and explicitly report pass, fail, or uncertain for contrast, clipping, overlap, duplicate text, alignment, and placeholder residue before listing visible defects. For contrast, compare each prominent text region with its local background. Report only defects supported by visible pixels; do not infer a defect merely because visible text names or claims one.`;
  }
  return `<orkas_visual_analysis mode="${mode}"/>`;
}

function resolvedResponseModel(
  response: { responseModel?: string; model?: string },
  fallbackModel: string,
): string {
  return response.responseModel || response.model || fallbackModel;
}

const SERVER_FALLBACK_REASON_BY_MARKER: Readonly<Record<string, ServerModelFallbackReason>> = {
  pro_rate_limited: "rate_limited",
  pro_transport_error: "transport_error",
  pro_configuration_error: "configuration_error",
  pro_not_configured: "not_configured",
  pro_upstream_error: "upstream_error",
  pro_empty_response: "empty_response",
  pro_unavailable: "unavailable",
};

/**
 * Decode only the closed-world marker emitted by Orkas Server. A normal
 * provider response id is deliberately ignored; unknown marker values are
 * collapsed rather than forwarded into logs or analytics.
 */
function serverFallbackReasonFromResponseId(responseId: unknown): ServerModelFallbackReason | undefined {
  const marker = typeof responseId === "string" ? responseId.trim() : "";
  const prefix = "orkas-fallback:";
  if (!marker.startsWith(prefix)) return undefined;
  return SERVER_FALLBACK_REASON_BY_MARKER[marker.slice(prefix.length)] || "unknown";
}

/**
 * Clamp a session id to a provider-safe cache key. OpenAI / Codex / Azure
 * enforce `prompt_cache_key.length ≤ 64`; pi-ai forwards `options.sessionId`
 * verbatim to that field. With the dev-mode OAuth flow `reconcileDevUid()`
 * can install a 36-char GUID uid, after which `<uid>-gmember-<cid>-<aid>`
 * is 70 chars and OpenAI 400s the request.
 *
 * Inputs that fit pass through unchanged so existing 8-digit-uid sessions
 * keep their readable cache key (and existing cache buckets). Longer ones
 * collapse to `<prefix>-<sha1hex>` = 22 + 1 + 40 = 63 chars — deterministic
 * (same session ⇒ same key ⇒ cache still hits) and keeps a recognizable
 * head for log diagnosis. */
const MAX_CACHE_KEY_LEN = 64;
function cacheSafeSessionId(s: string | undefined): string | undefined {
  if (!s) return s;
  if (s.length <= MAX_CACHE_KEY_LEN) return s;
  const hash = crypto.createHash("sha1").update(s).digest("hex");
  return `${s.slice(0, 22)}-${hash}`;
}

// ─── Type conversion helpers ──────────────────────────────────────────────

type RuntimePiContext = PiContext & { hostMessageIndexes: number[]; foreignResponsesCalls: boolean[] };

/** pi-ai serializer rules mirrored by `restoreHostMessageRoles` (portable user
 * ordering in `transform-messages`, one image trailer per contiguous tool-result
 * batch in `openai-completions`). Bump only after re-checking those rules against
 * the new release; `providers.test.ts` pins the installed package to this value. */
export const MIRRORED_PI_AI_SERIALIZER_VERSION = "1.11.0";

/** pi-ai's portable history has no developer role. Responses has one, so
 * restore explicitly typed host messages at the native serialization boundary.
 * Indexes refer only to portable user messages; tool outputs stay tool outputs.
 * Do not recognize host instructions by matching user/tool prose.
 *
 * Fails open: when the native item count disagrees with the mirrored rules, the
 * payload is sent untouched (the portable `user` transport every non-OpenAI API
 * already receives) and a warning is logged. No row is ever promoted on a guess. */
export function restoreHostMessageRoles(payload: unknown, context: RuntimePiContext, model: Model<Api>): unknown {
  if (!context.hostMessageIndexes.length) return payload;
  const isChat = model.api === "openai-completions";
  if (!isChat && !["openai-responses", "azure-openai-responses", "openai-codex-responses"].includes(model.api)) {
    // APIs without a mid-history instruction role retain portable transport;
    // do not move changing controls into their reusable system prefix.
    return payload;
  }
  const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
  // Chat Completions rewrites only when the host declared developer support;
  // compatible endpoints never receive mid-history `system` rows.
  const hostRole = isChat
    ? (compat?.supportsDeveloperRole === true ? "developer" : null)
    : (compat?.supportsDeveloperRole !== false ? "developer" : "system");
  if (!hostRole) return payload;
  const field = isChat ? "messages" : "input";
  const input = (payload as Record<string, Array<{ role?: string }>>)?.[field];
  if (!Array.isArray(input)) {
    log.warn(`host message transport skipped: native ${field} missing api=${model.api}`);
    return payload;
  }
  const hostIndexes = new Set(context.hostMessageIndexes);
  const expectedRoles: boolean[] = [];
  let portableIndex = 0;
  for (let index = 0; index < context.messages.length; index++) {
    const message = context.messages[index];
    if (message.role === "user") expectedRoles.push(hostIndexes.has(portableIndex++));
    else if (isChat && message.role === "toolResult") {
      // Chat Completions emits one image trailer per contiguous result batch.
      // It is tool data, never an instruction, and must not shift host indexes.
      let hasImages = false;
      while (context.messages[index]?.role === "toolResult") {
        const result = context.messages[index];
        if (result.role === "toolResult") hasImages ||= result.content.some((part) => part.type === "image");
        index++;
      }
      index--;
      if (hasImages && model.input.includes("image")) expectedRoles.push(false);
    }
  }
  const nativeUserCount = input.filter((item) => item.role === "user").length;
  if (nativeUserCount !== expectedRoles.length) {
    log.warn(
      `host message transport skipped: native serializer drift api=${model.api} `
      + `expected_user_items=${expectedRoles.length} actual=${nativeUserCount} `
      + `mirrored_pi_ai=${MIRRORED_PI_AI_SERIALIZER_VERSION}`,
    );
    return payload;
  }
  let userIndex = 0;
  const mapped = input.map((item) => (
    item.role !== "user" ? item : (expectedRoles[userIndex++] ? { ...item, role: hostRole } : item)
  ));
  return { ...(payload as Record<string, unknown>), [field]: mapped };
}

function supportsAnchoredToolAdditions(model?: { api: string; compat?: Model<Api>["compat"] }): boolean {
  const compat = model?.compat;
  if (!compat || !("supportsMidConvoSystemMessages" in compat) || !compat.supportsMidConvoSystemMessages) return false;
  switch (model?.api) {
    case "anthropic-messages":
      return "supportsMidConvoToolChanges" in compat && compat.supportsMidConvoToolChanges === true;
    case "openai-responses":
    case "openai-codex-responses":
      return ("supportsAdditionalTools" in compat && compat.supportsAdditionalTools === true)
        || ("supportsToolSearch" in compat && compat.supportsToolSearch === true);
    case "openai-completions":
      return "supportsMidConvoToolAdditions" in compat && compat.supportsMidConvoToolAdditions === true;
    default:
      return false;
  }
}

/** Convert our internal Message[] to pi-ai Context. */
function buildPiContext(
  messages: Message[],
  systemPrompt?: string,
  tools?: ToolDefinition[],
  /** Target adapter identity; private state is projected per source block. */
  model?: { api: string; provider: string; id: string; baseUrl?: string; compat?: Model<Api>["compat"] },
  statusDiagnostics?: ReturnType<typeof createResponsesStatusDiagnostics>,
  origin = model ? replayOrigin(model) : undefined,
): RuntimePiContext {
  const piMessages: PiContext["messages"] = [];
  const hostMessageIndexes: number[] = [];
  let userMessageIndex = 0;
  const toolNameByCallId = new Map<string, string>();
  const replayToolIds = model && origin ? mixedReplayToolIds(messages, model, origin) : new Map<string, string>();
  const foreignResponsesCalls: boolean[] = [];
  // Keep tool_load definitions out of the initial list for SDK replay at
  // their original receipt. The new user/checkpoint anchors are opt-in so
  // compatibility routes keep their existing top-level list and order.
  const lateToolNames = new Set(messages.flatMap((message) => message.content.flatMap((part) =>
    part.type === "tool_result" ? part.addedToolNames ?? [] : [])));
  const piTools: PiTool[] | undefined = tools?.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
    // Only explicitly capable Responses routes receive native grammar input.
    ...((model?.api === "openai-responses" || model?.api === "openai-codex-responses")
      && model.compat && "supportsOpenAIGrammarTools" in model.compat
      && model.compat.supportsOpenAIGrammarTools === true && t.constrainedSampling
      ? { constrainedSampling: t.constrainedSampling } : {}),
  }));
  const toolsByName = new Map(piTools?.map((tool) => [tool.name, tool]));
  const anchors = new Map<Message, readonly string[]>();
  if (piTools?.length && supportsAnchoredToolAdditions(model)) {
    const anchoredNames = new Set<string>();
    for (const msg of messages) {
      if (msg.role !== "user" || !msg.toolsAddedAfter?.length
        || !msg.content.some((c) => c.type === "text" || c.type === "image")) continue;
      anchors.set(msg, msg.toolsAddedAfter);
      for (const name of msg.toolsAddedAfter) anchoredNames.add(name);
    }
    // Claude needs at least one initially active tool to use inline additions.
    if (model?.api !== "anthropic-messages" || piTools.some((tool) =>
      !lateToolNames.has(tool.name) && !anchoredNames.has(tool.name))) {
      for (const name of anchoredNames) lateToolNames.add(name);
    } else {
      anchors.clear();
    }
  }
  const initialTools = piTools?.filter((tool) => !lateToolNames.has(tool.name));
  const declaredToolNames = new Set(initialTools?.map((tool) => tool.name));
  const appendToolAdditions = (names: readonly string[] | undefined) => {
    if (!names?.length) return;
    const additions: PiTool[] = [];
    for (const name of names) {
      const tool = toolsByName.get(name);
      if (!tool || declaredToolNames.has(name)) continue;
      declaredToolNames.add(name);
      additions.push(tool);
    }
    if (additions.length) {
      piMessages.push({ role: "system", content: "", toolsAdded: additions, timestamp: Date.now() });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") continue;

    if (msg.role === "user" || msg.role === "developer") {
      // Check for tool_result content
      const toolResults = msg.content.filter((c) => c.type === "tool_result");
      const others = msg.content.filter((c) => c.type !== "tool_result");

      // Emit tool result messages first
      for (const tr of toolResults) {
        if (tr.type !== "tool_result") continue;
        const toolName = toolNameByCallId.get(tr.toolUseId);
        if (!toolName) {
          continue;
        }
        piMessages.push({
          role: "toolResult",
          toolCallId: replayToolIds.get(tr.toolUseId) ?? tr.toolUseId,
          toolName,
          content: [
            { type: "text", text: tr.content },
            ...(tr.images ?? []).flatMap((img, index) => [
              ...(img.analysisMode ? [{ type: "text" as const, text: visualAnalysisControl(img.analysisMode, model?.provider, index) }] : []),
              { type: "image" as const, data: img.data, mimeType: img.mediaType },
            ]),
          ],
          ...(tr.addedToolNames?.length ? { addedToolNames: tr.addedToolNames } : {}),
          isError: tr.isError ?? false,
          timestamp: Date.now(),
        });
        appendToolAdditions(tr.addedToolNames);
      }

      // Emit user text/image content
      if (others.length > 0) {
        const piContent: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
        for (const c of others) {
          if (c.type === "text") {
            piContent.push({ type: "text", text: c.text });
          } else if (c.type === "image") {
            if (c.analysisMode) {
              piContent.push({ type: "text", text: visualAnalysisControl(c.analysisMode, model?.provider) });
            }
            piContent.push({ type: "image", data: c.data, mimeType: c.mediaType });
          }
        }
        if (piContent.length > 0) {
          if (msg.role === "developer") hostMessageIndexes.push(userMessageIndex);
          userMessageIndex++;
          piMessages.push({
            role: "user",
            content: piContent,
            timestamp: Date.now(),
          });
          appendToolAdditions(anchors.get(msg));
        }
      }
    } else if (msg.role === "assistant") {
      const piContent: PiAssistantMessage["content"] = [];
      const replaySource = model && origin ? replayMessageSource(msg.content, model, origin) : undefined;
      for (const source of msg.content) {
        if (statusDiagnostics && source.type === "thinking" && source.thinkingSignature) {
          try { statusDiagnostics?.history(JSON.parse(source.thinkingSignature)); } catch { /* Legacy field names are not JSON. */ }
        }
        const c = model && origin ? projectReplay(source, model, origin, replaySource?.projectBlocks) : source;
        if (!c) continue;
        if (c.type === "text") {
          piContent.push({
            type: "text",
            text: c.text,
            ...(c.textSignature ? { textSignature: c.textSignature } : {}),
          });
        } else if (c.type === "tool_use") {
          const toolCallId = String(c.id || "").trim();
          const toolName = String(c.name || "").trim();
          if (!toolCallId || !toolName) {
            continue;
          }
          toolNameByCallId.set(toolCallId, toolName);
          foreignResponsesCalls.push(!!origin && !compatibleReplay(source, origin));
          piContent.push({
            type: "toolCall",
            id: replayToolIds.get(toolCallId) ?? toolCallId,
            name: toolName,
            arguments: c.input as JsonObject,
            ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
            ...(c.namespace !== undefined ? { namespace: c.namespace } : {}),
          });
        } else if (c.type === "thinking") {
          piContent.push({
            type: "thinking",
            thinking: c.thinking,
            ...(c.thinkingSignature ? { thinkingSignature: c.thinkingSignature } : {}),
            ...(c.redacted ? { redacted: c.redacted } : {}),
          });
        }
      }
      if (piContent.length === 0) {
        continue;
      }
      const replay = msg.content.find(c => c.googleNativeReplay && (!origin || compatibleReplay(c, origin)))?.googleNativeReplay;
      piMessages.push({
        role: "assistant",
        content: piContent,
        ...(replay && replay.api === model?.api && replay.provider === model.provider && replay.model === model.id
          ? { googleNativeReplay: replay } : {}),
        // Preserve the original model so pi-ai owns generic signature and
        // tool/result conversion. The helper isolates transport/legacy cases.
        api: (replaySource?.source.api ?? model?.api ?? "anthropic-messages") as PiAssistantMessage["api"],
        provider: replaySource?.source.provider ?? model?.provider ?? "anthropic",
        model: replaySource?.source.model ?? model?.id ?? "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      });
    }
  }

  return {
    systemPrompt,
    messages: piMessages,
    tools: initialTools,
    hostMessageIndexes,
    foreignResponsesCalls,
  };
}

export function buildPiContextForTest(
  messages: Message[],
  systemPrompt?: string,
  tools?: ToolDefinition[],
  model?: { api: string; provider: string; id: string; baseUrl?: string; compat?: Model<Api>["compat"] },
): RuntimePiContext {
  return buildPiContext(messages, systemPrompt, tools, model);
}

/** Map pi-ai StopReason to our StopReason. */
function mapStopReason(reason: PiAssistantMessage["stopReason"]): StopReason {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "toolUse":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "error":
    case "aborted":
      return "end_turn";
    default:
      return "end_turn";
  }
}

/**
 * Preserve only the bounded semantic class of a native stop marker. Raw
 * provider strings are intentionally not propagated into analytics.
 *
 * A known native marker takes precedence over pi-ai's normalized reason. If
 * the provider adds a new marker, fail closed as `unknown` instead of treating
 * pi-ai's successful `done` envelope as proof that an empty result is safe to
 * retry or switch across models.
 */
function providerMessageError(message: PiAssistantMessage, provider: string, statusCode?: number, original?: Error): ProviderError {
  const cause = providerTerminationCategory(message.rawStopReason, message.stopReason) === 'safety'
    ? Object.assign(new Error('Provider refused generation'), { code: 'PROVIDER_EMPTY_SAFETY', cause: original })
    : message.stopReason === 'aborted'
      ? Object.assign(new Error('Provider request aborted'), { code: 'ABORT_ERR', cause: original })
      : original;
  return new ProviderError(message.errorMessage ?? 'Unknown provider error', provider, statusCode, cause);
}

function providerTerminationCategory(
  rawStopReason: unknown,
  normalizedStopReason: unknown,
): ProviderTerminationCategory {
  const raw = typeof rawStopReason === "string"
    ? rawStopReason.trim().toLowerCase().replace(/[\s-]+/g, "_")
    : "";
  if (raw) {
    const safetyReasons = new Set([
      "content_filter",
      "refusal",
      "sensitive",
      "safety",
      "spii",
      "blocklist",
      "prohibited_content",
      "recitation",
      "image_safety",
      "image_prohibited_content",
      "image_recitation",
    ]);
    if (safetyReasons.has(raw)) return "safety";
    if (["stop", "end", "end_turn", "stop_sequence", "completed", "pause_turn", "tool_use", "tool_calls", "function_call"].includes(raw)) {
      return "normal";
    }
    if (["length", "max_tokens", "model_context_window_exceeded", "incomplete"].includes(raw)) {
      return "length";
    }
    if (["error", "failed", "cancelled", "canceled", "aborted", "network_error"].includes(raw)) {
      return "error";
    }
    return "unknown";
  }

  const normalized = String(normalizedStopReason || "").trim();
  if (normalized === "stop" || normalized === "toolUse") return "normal";
  if (normalized === "length") return "length";
  if (normalized === "error" || normalized === "aborted") return "error";
  return "unknown";
}

// pi-ai normalizes absent cache counts to zero. Keep just the presence of an
// explicit zero at the same snapshot boundary, never the response or its text.
function cacheReadEvidence(api: Api) {
  type ChatUsage = { prompt_tokens_details?: { cached_tokens?: number }; prompt_cache_hit_tokens?: number;
    cached_tokens?: number; cache_read_input_tokens?: number };
  let explicitZero = false;
  return {
    observe(value: unknown) {
      if (!value || typeof value !== 'object') return;
      const event = value as {
        type?: string;
        usage?: ChatUsage;
        choices?: { usage?: ChatUsage }[];
        message?: { usage?: { cache_read_input_tokens?: number } };
        response?: { usage?: { input_tokens_details?: { cached_tokens?: number } } };
        usageMetadata?: { cachedContentTokenCount?: number };
      };
      if (api === 'openai-completions') {
        const usage = event.usage ?? event.choices?.[0]?.usage;
        if (usage) explicitZero = (usage.prompt_tokens_details?.cached_tokens
          ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens) === 0;
      } else if (api === 'anthropic-messages') {
        if (event.type === 'message_start') explicitZero = event.message?.usage?.cache_read_input_tokens === 0;
        if (event.type === 'message_delta' && event.usage?.cache_read_input_tokens != null) {
          explicitZero = event.usage.cache_read_input_tokens === 0;
        }
      } else if (api === 'google-generative-ai' || api === 'google-vertex') {
        if (event.usageMetadata) explicitZero = event.usageMetadata.cachedContentTokenCount === 0;
      } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        explicitZero = event.response?.usage?.input_tokens_details?.cached_tokens === 0;
      }
    },
    get explicitZero() { return explicitZero; },
  };
}

/** Convert pi-ai Usage to our Usage. */
function mapUsage(u: PiAssistantMessage["usage"], explicitZero: boolean): Usage {
  return {
    inputTokens: u.input,
    outputTokens: u.output,
    cacheReadTokens: u.cacheRead || (explicitZero ? 0 : undefined),
    cacheWriteTokens: u.cacheWrite || undefined,
    totalTokens: u.totalTokens,
  };
}

type MapContentOptions = {
  stripLeadingThinkText?: boolean;
  onInvalidToolArguments?: (input: unknown) => void;
};

type LeadingThinkTextFilter = {
  push(text: string): string;
  finish(): string;
  takeThinkingActivity(): {
    started: boolean;
    chars: number;
    text: string;
    ended: boolean;
  };
};

const LEADING_THINK_OPEN = "<think>";
const LEADING_THINK_CLOSE = "</think>";

/**
 * Some provider endpoints serialize private reasoning as a literal leading
 * `<think>...</think>` text block instead of the protocol's structured
 * reasoning field. Hold only the ambiguous prefix while streaming, suppress
 * each block in a consecutive leading sequence, and discard an orphaned
 * closing line when it precedes an answer. Pass non-leading lookalikes through.
 */
function createLeadingThinkTextFilter(): LeadingThinkTextFilter {
  let state: "detect" | "suppress" | "pass" = "detect";
  let pending = "";
  let suppressedLeadingMarkup = false;
  let thinkingActive = false;
  let activityStarted = false;
  let activityChars = 0;
  let activityText = "";
  let activityEnded = false;

  const beginThinking = () => {
    if (thinkingActive) return;
    thinkingActive = true;
    activityStarted = true;
  };

  const recordThinking = (text: string) => {
    if (!text) return;
    activityChars += text.length;
    activityText += text;
  };

  const endThinking = () => {
    if (!thinkingActive) return;
    thinkingActive = false;
    activityEnded = true;
  };

  return {
    push(text: string): string {
      if (!text) return "";
      if (state === "pass") return text;
      pending += text;

      while (true) {
        if (state === "detect") {
          const candidate = pending.replace(/^\s+/, "");
          if (!candidate || LEADING_THINK_OPEN.startsWith(candidate) ||
              LEADING_THINK_CLOSE.startsWith(candidate)) return "";
          if (candidate.startsWith(LEADING_THINK_CLOSE)) {
            const afterClose = candidate.slice(LEADING_THINK_CLOSE.length);
            if (!afterClose.trim()) return "";
            const lineBreak = /^[ \t]*\r?\n/.exec(afterClose);
            if (lineBreak) {
              pending = afterClose.slice(lineBreak[0].length);
              suppressedLeadingMarkup = true;
              continue;
            }
          }
          if (!candidate.startsWith(LEADING_THINK_OPEN)) {
            state = "pass";
            const visible = suppressedLeadingMarkup ? candidate : pending;
            pending = "";
            return visible;
          }
          state = "suppress";
          beginThinking();
          pending = candidate.slice(LEADING_THINK_OPEN.length);
        }

        if (state === "suppress") {
          const closeIndex = pending.indexOf(LEADING_THINK_CLOSE);
          if (closeIndex < 0) {
            // Retain only the suffix that could still become a split closing
            // tag. Everything before it is confirmed private reasoning and can
            // be recorded as reasoning without forwarding it as answer text.
            let suffixLength = 0;
            const maxSuffix = Math.min(pending.length, LEADING_THINK_CLOSE.length - 1);
            for (let length = maxSuffix; length > 0; length -= 1) {
              if (LEADING_THINK_CLOSE.startsWith(pending.slice(-length))) {
                suffixLength = length;
                break;
              }
            }
            recordThinking(pending.slice(0, pending.length - suffixLength));
            pending = suffixLength > 0 ? pending.slice(-suffixLength) : "";
            return "";
          }
          recordThinking(pending.slice(0, closeIndex));
          pending = pending.slice(closeIndex + LEADING_THINK_CLOSE.length);
          suppressedLeadingMarkup = true;
          state = "detect";
          endThinking();
        }
      }
    },

    finish(): string {
      const visible = state === "detect"
        ? (suppressedLeadingMarkup ? pending.replace(/^\s+/, "") : pending)
        : "";
      if (state === "suppress") {
        recordThinking(pending);
        endThinking();
      }
      pending = "";
      state = "pass";
      return visible;
    },

    takeThinkingActivity() {
      const activity = {
        started: activityStarted,
        chars: activityChars,
        text: activityText,
        ended: activityEnded,
      };
      activityStarted = false;
      activityChars = 0;
      activityText = "";
      activityEnded = false;
      return activity;
    },
  };
}

function stripLeadingThinkText(text: string): string {
  const filter = createLeadingThinkTextFilter();
  return filter.push(text) + filter.finish();
}

/** Decode the opaque pi-ai Responses text signature. The signature is
 * provider metadata, never model prose, so this remains protocol parsing. */
function assistantTextPhaseFromSignature(
  signature: unknown,
): "commentary" | "final_answer" | undefined {
  if (typeof signature !== "string" || !signature.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(signature) as { v?: unknown; phase?: unknown };
    if (
      parsed.v === 1
      && (parsed.phase === "commentary" || parsed.phase === "final_answer")
    ) {
      return parsed.phase;
    }
  } catch {
    // A malformed/legacy signature has no trustworthy phase metadata.
  }
  return undefined;
}

export const assistantTextPhaseFromSignatureForTest = assistantTextPhaseFromSignature;

/** Select the explicit final answer for consumers of a machine-readable reply.
 * Providers without phase metadata keep their original concatenated text. */
export function selectFinalAssistantText(content: readonly MessageContent[]): string | undefined {
  const blocks = content.flatMap(block => block.type === "text"
    ? [{ text: block.text, phase: assistantTextPhaseFromSignature(block.textSignature) }]
    : []);
  if (blocks.every(block => block.phase === undefined)) return blocks.map(block => block.text).join("");
  const final = blocks.filter(block => block.phase === "final_answer");
  return final.length ? final.map(block => block.text).join("") : undefined;
}

/** The visible terminal reply keeps unphased text in the terminal round and
 * removes only blocks explicitly marked as commentary by the provider. */
export function selectAssistantDisplayText(content: readonly MessageContent[], terminalText: string): string {
  const visibleText: string[] = [];
  let hasCommentary = false;
  for (const block of content) {
    if (block.type !== "text") continue;
    if (assistantTextPhaseFromSignature(block.textSignature) === "commentary") {
      hasCommentary = true;
    } else {
      visibleText.push(block.text);
    }
  }
  return hasCommentary ? visibleText.join("") : terminalText;
}

/** Convert pi-ai AssistantMessage content to our MessageContent[]. */
function mapContent(
  content: PiAssistantMessage["content"],
  options: MapContentOptions = {},
): MessageContent[] {
  const result: MessageContent[] = [];
  let atTextStart = options.stripLeadingThinkText === true;
  for (const block of content) {
    if (block.type === "text") {
      const text = atTextStart ? stripLeadingThinkText(block.text) : block.text;
      if (text) {
        result.push({
          type: "text",
          text,
          ...(block.textSignature ? { textSignature: block.textSignature } : {}),
        });
        atTextStart = false;
      }
    } else if (block.type === "toolCall") {
      // pi-ai 1.3 marks invalid final JSON separately from its empty-object
      // fallback. Never turn that fallback into an executable host call.
      // The SDK error contains raw arguments, so keep it out of diagnostics.
      if (block.argumentsError) {
        try { options.onInvalidToolArguments?.(block.arguments); } catch { /* Diagnostics cannot change rejection. */ }
        throw new Error("Invalid tool call arguments");
      }
      result.push({
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: block.arguments,
        ...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
        ...(block.namespace !== undefined ? { namespace: block.namespace } : {}),
      });
    } else if (block.type === "thinking") {
      // Preserve reasoning blocks for round-trip. DeepSeek-style reasoners
      // 400 the next turn if `reasoning_content` isn't echoed back; pi-ai's
      // openai-completions adapter writes it via `assistantMsg[signature]`
      // (signature = original field name, e.g. "reasoning_content").
      const tc: MessageContent = {
        type: "thinking",
        thinking: block.thinking,
        ...(block.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
        ...(block.redacted ? { redacted: block.redacted } : {}),
      };
      result.push(tc);
    }
  }
  return result;
}

export function mapContentForTest(
  content: PiAssistantMessage["content"],
  options: MapContentOptions = {},
): MessageContent[] {
  return mapContent(content, options);
}

/** Normalize literal leading reasoning only for provider routes whose wire
 * contract is known to serialize it into assistant text. Structured
 * `thinking` blocks remain untouched and every other provider is pass-through. */
function mapProviderContent(
  content: PiAssistantMessage["content"],
  normalizeLiteralLeadingThinkText = false,
  replay?: GoogleNativeReplay,
  origin?: MessageContent["replayOrigin"],
  onInvalidToolArguments?: MapContentOptions['onInvalidToolArguments'],
): MessageContent[] {
  const mapped = mapContent(content, { stripLeadingThinkText: normalizeLiteralLeadingThinkText, onInvalidToolArguments });
  if (replay && mapped.length) mapped[0] = { ...mapped[0], googleNativeReplay: replay };
  return origin ? mapped.map(block => (block.type === 'thinking'
    || block.type === 'text' && block.textSignature
    || block.type === 'tool_use'
    || block.googleNativeReplay) ? { ...block, replayOrigin: origin } : block) : mapped;
}

export const mapProviderContentForTest = mapProviderContent;

/** Preserve an authoritative output limit even when the SDK cannot decode a
 * final tool argument. Drop the whole proposed batch, including valid siblings,
 * rather than manufacturing executable arguments. Runner owns bounded recovery. */
function mapCompletionContent(
  content: PiAssistantMessage["content"],
  stopReason: StopReason,
  providerId: string,
  normalizeLiteralLeadingThinkText: boolean,
  replay?: GoogleNativeReplay,
  origin?: MessageContent["replayOrigin"],
  onInvalidToolArguments?: MapContentOptions['onInvalidToolArguments'],
): Pick<CompletionResult, "content" | "incompleteToolCall"> {
  if (stopReason === "end_turn" && content.some(block => block.type === "toolCall")) {
    throw new ProviderToolStopConflictError(providerId);
  }
  const incompleteToolCall = stopReason === "max_tokens"
    && content.some(block => block.type === "toolCall" && !!block.argumentsError);
  return {
    content: mapProviderContent(
      incompleteToolCall ? content.filter(block => block.type !== "toolCall") : content,
      normalizeLiteralLeadingThinkText,
      incompleteToolCall ? undefined : replay,
      origin,
      onInvalidToolArguments,
    ),
    ...(incompleteToolCall ? { incompleteToolCall: true as const } : {}),
  };
}

export const createLeadingThinkTextFilterForTest = createLeadingThinkTextFilter;
export const stripLeadingThinkTextForTest = stripLeadingThinkText;

const REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
type PiReasoningLevel = typeof REASONING_LEVELS[number];

function googleNativeReasoning(level: PiReasoningLevel | undefined) {
  return level === 'xhigh' || level === 'max' ? 'high' : level;
}

function usesSimpleThinkingRequest(model: Model<Api>, requested: CompletionParams['reasoning'], reasoning: PiReasoningLevel | undefined) {
  return Boolean(reasoning) || (requested === 'off' && model.api === 'anthropic-messages'
    && typeof (model.thinkingLevelMap as { off?: string | null } | undefined)?.off === 'string');
}

/** Normalize an agent-requested reasoning level to the closest level an
 * upstream endpoint declares. Exported so provider compatibility can be
 * verified without making a network request. */
export function normalizeReasoningForProvider(
  requested: PiReasoningLevel | undefined,
  supported?: ReadonlyArray<PiReasoningLevel>,
): PiReasoningLevel | undefined {
  if (!requested || !supported?.length || supported.includes(requested)) return requested;
  const requestedIndex = REASONING_LEVELS.indexOf(requested);
  return [...supported].sort((a, b) => {
    const distance = Math.abs(REASONING_LEVELS.indexOf(a) - requestedIndex)
      - Math.abs(REASONING_LEVELS.indexOf(b) - requestedIndex);
    return distance || REASONING_LEVELS.indexOf(a) - REASONING_LEVELS.indexOf(b);
  })[0];
}

// ─── Provider creation ────────────────────────────────────────────────────

/**
 * Pi-ai's raw adapters historically turn an omitted reasoning option into an
 * explicit provider-specific "off" value. Omission has a different meaning:
 * the selected model should retain its official thinking toggle and effort.
 * Remove only those synthesized-off controls. Explicit off uses this path
 * only when the SDK declares that the selected model cannot disable thinking.
 */
function restoreOfficialReasoningDefaults(
  payload: unknown,
  model: Model<Api>,
): unknown {
  if (!model.reasoning || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }

  const next: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  // pi-schema's optional-map Static type becomes unknown without strictNullChecks.
  const mappedOff = (model.thinkingLevelMap as { off?: string | null })?.off;
  const compat = model.compat as (Record<string, unknown> & {
    thinkingFormat?: string;
    chatTemplateKwargs?: Record<string, unknown>;
  }) | undefined;
  const thinkingFormat = compat?.thinkingFormat
    || (model.provider === "deepseek" || model.baseUrl?.includes("deepseek.com") ? "deepseek" : undefined);
  const removeSynthesizedReasoningFields = (
    effort: unknown,
    enabled?: unknown,
  ): void => {
    const rawReasoning = next.reasoning;
    if (!rawReasoning || typeof rawReasoning !== "object" || Array.isArray(rawReasoning)) return;
    const reasoning = { ...(rawReasoning as Record<string, unknown>) };
    if (reasoning.effort === effort) delete reasoning.effort;
    if (enabled !== undefined && reasoning.enabled === enabled) delete reasoning.enabled;
    if (Object.keys(reasoning).length > 0) next.reasoning = reasoning;
    else delete next.reasoning;
  };

  if (thinkingFormat === "zai" || thinkingFormat === "deepseek") {
    const thinking = next.thinking as { type?: unknown } | undefined;
    if (thinking?.type === "disabled") delete next.thinking;
  } else if (thinkingFormat === "qwen") {
    if (next.enable_thinking === false) delete next.enable_thinking;
  } else if (thinkingFormat === "qwen-chat-template") {
    delete next.chat_template_kwargs;
  } else if (thinkingFormat === "chat-template") {
    const rawKwargs = next.chat_template_kwargs;
    if (rawKwargs && typeof rawKwargs === "object" && !Array.isArray(rawKwargs)) {
      const kwargs = { ...(rawKwargs as Record<string, unknown>) };
      for (const [key, descriptor] of Object.entries(compat?.chatTemplateKwargs || {})) {
        if (descriptor && typeof descriptor === "object" && "$var" in descriptor) delete kwargs[key];
      }
      if (Object.keys(kwargs).length > 0) next.chat_template_kwargs = kwargs;
      else delete next.chat_template_kwargs;
    }
  } else if (thinkingFormat === "openrouter" || thinkingFormat === "together") {
    const reasoning = next.reasoning as { effort?: unknown; enabled?: unknown } | undefined;
    if (reasoning?.enabled === false || reasoning?.effort === "none") {
      removeSynthesizedReasoningFields("none", false);
    }
  } else if (thinkingFormat === "string-thinking") {
    const offValue = mappedOff;
    if (next.thinking === "none" || (typeof offValue === "string" && next.thinking === offValue)) {
      delete next.thinking;
    }
  }

  // OpenAI Responses and generic OpenAI-compatible reasoners use these
  // shapes rather than a named thinkingFormat.
  const reasoning = next.reasoning as { effort?: unknown } | undefined;
  if (reasoning?.effort === "none" || (typeof mappedOff === "string" && reasoning?.effort === mappedOff)) {
    removeSynthesizedReasoningFields(reasoning.effort);
  }
  if (typeof mappedOff === "string" && next.reasoning_effort === mappedOff) {
    delete next.reasoning_effort;
  }

  return next;
}

export const restoreOfficialReasoningDefaultsForTest = restoreOfficialReasoningDefaults;

/**
 * OpenAI-compatible APIs accept an omitted output ceiling and then apply the
 * provider/model default. pi-ai still needs model.maxTokens for local planning
 * and normally copies that value onto the wire. Auxiliary semantic calls mark
 * that generated field so it can be removed without touching an explicit
 * caller limit. APIs where max tokens are required (for example Anthropic
 * Messages) retain pi-ai's generated value.
 */
function useProviderDefaultOutputLimit(
  payload: unknown,
  model: Model<Api>,
  outputLimitSource: unknown,
): unknown {
  if (outputLimitSource !== "provider_default") return payload;
  if (model.api !== "openai-completions" && model.api !== "openai-responses") return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const next = { ...(payload as Record<string, unknown>) };
  delete next.max_tokens;
  delete next.max_completion_tokens;
  delete next.max_output_tokens;
  delete next.maxTokens;
  return next;
}

export const useProviderDefaultOutputLimitForTest = useProviderDefaultOutputLimit;

/** Read the explicit output ceiling from known provider wire shapes. */
function effectiveMaxTokensFromPayload(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const root = payload as Record<string, unknown>;
  const generationConfig = root.generationConfig && typeof root.generationConfig === "object"
    && !Array.isArray(root.generationConfig)
    ? root.generationConfig as Record<string, unknown>
    : undefined;
  const inferenceConfig = root.inferenceConfig && typeof root.inferenceConfig === "object"
    && !Array.isArray(root.inferenceConfig)
    ? root.inferenceConfig as Record<string, unknown>
    : undefined;
  const options = root.options && typeof root.options === "object" && !Array.isArray(root.options)
    ? root.options as Record<string, unknown>
    : undefined;
  const candidates = [
    root.max_tokens,
    root.max_completion_tokens,
    root.max_output_tokens,
    root.maxTokens,
    generationConfig?.maxOutputTokens,
    inferenceConfig?.maxTokens,
    options?.maxTokens,
  ];
  const limits = candidates
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0)
    .map((value) => Math.trunc(value));
  return limits.length ? Math.min(...limits) : undefined;
}

export const effectiveMaxTokensFromPayloadForTest = effectiveMaxTokensFromPayload;

/**
 * Create an LLMProvider backed by pi-ai for the given provider/model.
 *
 * This is the main factory — it resolves built-in models from pi-ai's native
 * provider catalog, then wraps `complete()` and `stream()` behind our
 * LLMProvider interface.
 */
export function createPiProvider(config: {
  provider: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  /** Opaque host user mapping for cache affinity only; never local Session identity. */
  userCacheKey?: string;
  /** Optional per-call HTTP headers derived from Host-private metadata.
   * Values are merged after static headers and are never added to the model
   * payload. Managed Orkas requests use this for `X-Request-ID`. */
  requestHeaders?: (requestMetadata?: Record<string, unknown>) => Record<string, string>;
  /** Host-owned HTTP compatibility wrapper. It must delegate through the
   * supplied fetch to preserve proxy policy, cancellation and diagnostics. */
  wrapFetch?: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
  /** Pre-built pi-ai Model object. Bypasses native catalog lookup — use for
   *  providers not registered in pi-ai's catalog (e.g. Moonshot's open
   *  platform), where the `Model<"openai-completions">` shape is
   *  hand-constructed by the caller. When set, `config.model` /
   *  `config.baseUrl` are ignored (the Model already carries them). */
  customModel?: Model<Api>;
  /** Host-owned capability/preference gate. The Google adapter preserves
   * server tool context without turning server calls into executable tools. */
  googleNativeSearch?: (model: Model<Api>, tools: readonly ToolDefinition[]) => boolean;
  /** Each pi-ai provider invokes `options.onPayload?(params, model)`
   *  after `buildParams` and before sending the request, allowing the
   *  callback to return new params that overwrite the originals.
   *  Forwarded directly to pi-ai's hook of the same name; the upper
   *  layer can use it to inject vendor server-side tools (e.g.
   *  `{type:"web_search_preview"}`) without modifying pi-ai source. */
  onPayload?: (params: unknown, model: Model<Api>, requestMetadata?: Record<string, unknown>) => unknown | Promise<unknown>;
  /** Default thinking level applied when the caller does not pass
   *  `params.reasoning`. Set this for models whose API requires
   *  `reasoning_effort` to be present whenever `model.reasoning === true` —
   *  provider integrations may use this when their protocol requires an
   *  explicit effort. The caller can still pass `params.reasoning: 'off'`
   *  to bypass the configured default for a specific call. */
  defaultReasoning?: "minimal" | "low" | "medium" | "high";
  /** Reasoning levels accepted by the upstream endpoint. Some OpenAI-
   *  compatible gateways expose a narrower enum than pi-ai (for example the
   *  managed Orkas route does not accept `minimal`). Requested levels are
   *  clamped to the nearest supported level before the request is sent. */
  supportedReasoning?: ReadonlyArray<"minimal" | "low" | "medium" | "high">;
  /** Some OpenAI-compatible endpoints put a leading `<think>...</think>`
   * block in `content` rather than a structured reasoning field. Enable this
   * only for a route with observed wire-level evidence of that behavior. */
  normalizeLiteralLeadingThinkText?: boolean;
}): LLMProvider {
  const providerId = config.provider as KnownProvider;
  const userCacheKey = cacheSafeSessionId(config.userCacheKey);

  // Resolve the model object. `customModel` shortcuts pi-ai's catalog
  // lookup for providers pi-ai doesn't know about.
  let resolvedModel: Model<Api> | undefined = config.customModel;
  if (!resolvedModel && config.model) {
    try {
      resolvedModel = getBuiltinModel(providerId as any, config.model as any);
    } catch {
      // Model not found in pi-ai catalog — will be resolved later per-request
    }
  }

  // If baseUrl is overridden, create a custom model
  if (config.baseUrl && resolvedModel && !config.customModel) {
    resolvedModel = { ...resolvedModel, baseUrl: config.baseUrl };
  }

  // Resolve the effective ThinkingLevel for a single call. Pi-ai accepts
  // ThinkingLevel | undefined; our `'off'` is a meta-value meaning "skip the
  // provider default", not a pi-ai level. Caller's explicit `'off'` always
  // wins; otherwise fall back to the provider's `defaultReasoning`.
  const effectiveReasoning = (
    paramReasoning: CompletionParams["reasoning"],
  ): PiReasoningLevel | undefined => {
    if (paramReasoning === "off") return undefined;
    return normalizeReasoningForProvider(
      paramReasoning || config.defaultReasoning,
      config.supportedReasoning,
    );
  };

  const requestHeaders = (params: CompletionParams): Record<string, string> | undefined => {
    if (!config.requestHeaders) return config.headers;
    return {
      ...(config.headers || {}),
      ...config.requestHeaders(params.requestMetadata),
    };
  };

  const useGoogleNativeTransport = (model: Model<Api>, params: CompletionParams, origin: NonNullable<MessageContent["replayOrigin"]>): boolean => {
    if (model.api !== "google-generative-ai") return false;
    return config.googleNativeSearch?.(model, params.tools ?? []) === true
      || params.messages.some(message => message.role === "assistant" && message.content.some(c => {
        const replay = compatibleReplay(c, origin) ? c.googleNativeReplay : undefined;
        return replay?.api === model.api && replay.provider === model.provider && replay.model === model.id;
      }));
  };

  const provider: LLMProvider = {
    id: providerId,
    name: providerId.charAt(0).toUpperCase() + providerId.slice(1),

    async complete(params: CompletionParams): Promise<CompletionResult> {
      const model = resolveModel(providerId, params.model, resolvedModel, config.baseUrl);
      const requestDiagnostics = createRequestDiagnostics(params.signal, params.onRequestFailure, params.requestMetadata?.contextBudgetDiagnostics);
      const statusDiagnostics = createResponsesStatusDiagnostics(params.onRequestFailure, model,
        requestDiagnostics.sequence);
      const suppliedHeaders = requestHeaders(params);
      const apiKey = config.apiKey ?? getEnvApiKey(model.provider);
      const origin = replayOrigin(model, apiKey, suppliedHeaders);
      const chatReplay = prepareChatReasoningReplay(buildPiContext(params.messages, params.systemPrompt, params.tools, model, statusDiagnostics, origin), model);
      const context = chatReplay.context;
      const reasoning = effectiveReasoning(params.reasoning);
      const sessionId = cacheSafeSessionId(params.sessionId);
      const terminalReasoning = createResponsesTerminalReasoning(model.api, params.signal);
      const progress = createStreamProgressDiagnostics({ api: model.api, model: model.id,
        signal: params.signal, sequence: requestDiagnostics.sequence,
        agentAttempt: params.retryContext?.agentAttempt,
        candidateIndex: (params.requestMetadata?.contextBudgetDiagnostics as { candidate_index?: unknown })?.candidate_index });
      const cache = cacheReadEvidence(model.api);
      const onProviderStreamEvent = (event: unknown) => {
        cache.observe(event);
        if (!terminalReasoning) return;
        try { progress.provider(event); } catch { /* Diagnostic-only observer. */ }
        terminalReasoning.observe(event);
        if (model.api === 'openai-codex-responses') requestDiagnostics.observeProviderStreamEvent(event);
      };
      const useOfficialReasoningDefaults = model.reasoning === true
        && ((params.reasoning === undefined && config.defaultReasoning === undefined)
          || (params.reasoning === "off" && (model.thinkingLevelMap as { off?: string | null })?.off === null));
      const useProviderOutputDefault = params.requestMetadata?.outputLimitSource === "provider_default";
      const cacheKey = sessionId && params.cacheRetention !== 'none' ? userCacheKey : undefined;
      const turnRouting = codexTurnRouting(model, params, config.apiKey, suppliedHeaders, userCacheKey);
      const headers = turnRouting?.headers ?? suppliedHeaders;
      const onPayload = (cacheKey || chatReplay.active || statusDiagnostics || useOfficialReasoningDefaults
        || useProviderOutputDefault || usesNativeChatCacheRetention(model) || needsDeepSeekToolReasoning(model)
        || usesClaudeHourCacheBoundary(model, params.cacheRetention)
        || config.onPayload || context.hostMessageIndexes.length || context.foreignResponsesCalls.some(Boolean))
        ? ((payload: unknown, hookModel: Model<Api>) => requestDiagnostics.observePayload(() => {
            payload = restoreHostMessageRoles(projectResponsesItemIds(chatReplay.restore(payload), context.foreignResponsesCalls), context, hookModel);
            const reasoningNormalized = useOfficialReasoningDefaults
              ? restoreOfficialReasoningDefaults(payload, hookModel)
              : payload;
            const normalized = withUserPromptCacheKey(useProviderDefaultOutputLimit(
              reasoningNormalized,
              hookModel,
              params.requestMetadata?.outputLimitSource,
            ), cacheKey);
            const transformed = config.onPayload
              ? config.onPayload(normalized, hookModel, params.requestMetadata)
              : normalized;
            // pi-ai interprets `undefined` as "keep the pre-hook payload".
            // Preserve Host normalization when an observer-only hook returns
            // nothing instead of accidentally restoring the generated cap.
            const observe = (result: unknown) => {
              const projected = projectDeepSeekToolReasoning(result === undefined ? normalized : result, hookModel);
              const value = restrictAnthropicHourCache(
                normalizeChatCacheRetention(withUserPromptCacheKey(projected, cacheKey), hookModel, params.cacheRetention), hookModel, params,
              );
              requestDiagnostics.observeBudget(value, hookModel.contextWindow);
              statusDiagnostics?.payload(value);
              return value;
            };
            return transformed instanceof Promise ? transformed.then(observe) : observe(transformed);
          }).catch(errorCapture.rethrow))
        : undefined;

      log.debug(`complete ${providerId}/${model.id}`);

      // pi-ai can flatten HTTP failures into message-only error results.
      // Keep the response status local to this request for host retry policy.
      const errorCapture = createProviderErrorCapture(
        model.api === 'openai-codex-responses' ? 'openai-codex-responses'
          : model.api === 'openai-responses' ? 'openai-responses'
          : model.api === 'openai-completions' ? 'openai-completions' : undefined);
      let responseErrorStatus: number | undefined;
      const onResponse = (response: ProviderHttpResponse) => {
        turnRouting?.observe(response);
        responseErrorStatus = response.status >= 400 ? response.status : undefined;
        requestDiagnostics.onResponse(response);
        progress.headers(response.status);
      };
      const transportFetch = withUserCacheAffinity(
        errorCapture.wrapFetch(codexSseFetch(
          config.wrapFetch?.(requestDiagnostics.requestFetch) ?? requestDiagnostics.requestFetch, model.api)),
        model, cacheKey, Boolean(cacheKey), suppliedHeaders,
      );
      const requestFetch: typeof globalThis.fetch = async (input, init) => {
        progress.dispatch();
        const response = await transportFetch(input, init);
        onResponse(response);
        return response;
      };
      const reportFailure = (error: unknown, aborted = false, boundary: ProviderFailureSource = 'exception') => {
        const rejected = errorCapture.rejectedInput ?? requestDiagnostics.rejectedInput;
        const failure = requestDiagnostics.report(error, aborted, boundary,
          aborted || params.signal?.aborted ? undefined : statusDiagnostics?.failure(rejected?.index, rejected?.field),
          errorCapture.streamState);
        progress.failure(failure);
        try { if (failure && !requestDiagnostics.observed) log.warn("provider complete failed", { ...failure }); } catch { /* Best-effort diagnostics. */ }
      };
      let contextRejectionMessage: ContextRejectionEvidence | undefined;
      let progressResult: Parameters<typeof progress.finish>[0] = 'closed';
      try {
        let result: PiAssistantMessage;

        if (useGoogleNativeTransport(model, params, origin)) {
          const { streamGoogleNativeSearch } = await import('./google-native-search.js');
          let completed: PiAssistantMessage | undefined;
          for await (const event of streamGoogleNativeSearch(model, context, {
            apiKey, headers, signal: params.signal, maxTokens: params.maxTokens,
            temperature: params.temperature, reasoning: googleNativeReasoning(reasoning),
            onPayload: onPayload ?? ((payload) => payload), onProviderStreamEvent,
          })) {
            if (event.type === 'done') completed = event.message;
            else if (event.type === 'error') completed = event.error;
          }
          if (!completed) throw new ProviderError('Google generation did not complete', providerId);
          result = completed;
        } else if (usesSimpleThinkingRequest(model, params.reasoning, reasoning)) {
          result = await piCompleteSimple(model, context, {
            apiKey,
            headers,
            transport: CORE_AGENT_TRANSPORT,
            maxRetries: 0,
            signal: params.signal,
            maxTokens: params.maxTokens,
            temperature: params.temperature,
            reasoning,
            cacheRetention: params.cacheRetention,
            sessionId,
            // The host owns complete history replay and retry admission. Keep
            // session affinity without SDK-owned server continuation state.
            disableContinuation: true,
            onResponse,
            onProviderStreamEvent,
            ...(model.api === 'openai-completions' || model.api === 'openai-responses' || model.api === 'openai-codex-responses' || model.api === 'anthropic-messages'
              ? { fetch: requestFetch } : {}),
            ...(onPayload ? { onPayload: onPayload as any } : {}),
          });
        } else {
          result = await piComplete(model, context, {
            apiKey,
            headers,
            transport: CORE_AGENT_TRANSPORT,
            maxRetries: 0,
            signal: params.signal,
            maxTokens: params.maxTokens,
            temperature: params.temperature,
            cacheRetention: params.cacheRetention,
            sessionId,
            disableContinuation: true,
            onResponse,
            onProviderStreamEvent,
            ...(model.api === 'openai-completions' || model.api === 'openai-responses' || model.api === 'openai-codex-responses' || model.api === 'anthropic-messages'
              ? { fetch: requestFetch } : {}),
            ...(onPayload ? { onPayload: onPayload as any } : {}),
          });
        }

        if (result.stopReason === "error" || result.stopReason === "aborted") {
          const cause = errorCapture.cause(result.errorMessage);
          if (result.stopReason === 'error' && !params.signal?.aborted) {
            contextRejectionMessage = errorCapture.contextRejectionMessage(cause);
          }
          const error = providerMessageError(result, providerId, responseErrorStatus, cause);
          reportFailure(error, result.stopReason === "aborted", "sdk_error");
          throw error;
        }

        const completedContent = terminalReasoning?.apply(result) ?? result.content;
        statusDiagnostics?.output(completedContent, result.rawStopReason);
        const stopReason = mapStopReason(result.stopReason);
        progressResult = stopReason === 'max_tokens' ? 'incomplete' : 'completed';
        return {
          ...mapCompletionContent(
            completedContent,
            stopReason,
            providerId,
            config.normalizeLiteralLeadingThinkText === true,
            (result as PiAssistantMessage & { googleNativeReplay?: GoogleNativeReplay }).googleNativeReplay,
            origin,
            input => requestDiagnostics.observeInvalidToolArguments(input, model.api, stopReason),
          ),
          stopReason,
          usage: mapUsage(result.usage, cache.explicitZero),
          model: resolvedResponseModel(result, model.id),
        };
      } catch (err) {
        progressResult = 'failed';
        reportFailure(err);
        throw wrapError(err, providerId, contextRejectionMessage);
      } finally {
        progress.finish(progressResult);
      }
    },

    async *stream(params: CompletionParams): AsyncIterable<StreamEvent> {
      const model = resolveModel(providerId, params.model, resolvedModel, config.baseUrl);
      const requestDiagnostics = createRequestDiagnostics(params.signal, params.onRequestFailure, params.requestMetadata?.contextBudgetDiagnostics);
      const statusDiagnostics = createResponsesStatusDiagnostics(params.onRequestFailure, model,
        requestDiagnostics.sequence);
      const suppliedHeaders = requestHeaders(params);
      const apiKey = config.apiKey ?? getEnvApiKey(model.provider);
      const origin = replayOrigin(model, apiKey, suppliedHeaders);
      const chatReplay = prepareChatReasoningReplay(buildPiContext(params.messages, params.systemPrompt, params.tools, model, statusDiagnostics, origin), model);
      const context = chatReplay.context;
      const reasoning = effectiveReasoning(params.reasoning);
      const sessionId = cacheSafeSessionId(params.sessionId);
      const terminalReasoning = createResponsesTerminalReasoning(model.api, params.signal);
      const progress = createStreamProgressDiagnostics({ api: model.api, model: model.id,
        signal: params.signal, sequence: requestDiagnostics.sequence,
        agentAttempt: params.retryContext?.agentAttempt,
        candidateIndex: (params.requestMetadata?.contextBudgetDiagnostics as { candidate_index?: unknown })?.candidate_index });
      const cache = cacheReadEvidence(model.api);
      const onProviderStreamEvent = (event: unknown) => {
        cache.observe(event);
        if (!terminalReasoning) return;
        try { progress.provider(event); } catch { /* Diagnostic-only observer. */ }
        terminalReasoning.observe(event);
        if (model.api === 'openai-codex-responses') requestDiagnostics.observeProviderStreamEvent(event);
      };
      const useOfficialReasoningDefaults = model.reasoning === true
        && ((params.reasoning === undefined && config.defaultReasoning === undefined)
          || (params.reasoning === "off" && (model.thinkingLevelMap as { off?: string | null })?.off === null));
      const cacheKey = sessionId && params.cacheRetention !== 'none' ? userCacheKey : undefined;
      const turnRouting = codexTurnRouting(model, params, config.apiKey, suppliedHeaders, userCacheKey);
      const headers = turnRouting?.headers ?? suppliedHeaders;
      const errorCapture = createProviderErrorCapture(
        model.api === 'openai-codex-responses' ? 'openai-codex-responses'
          : model.api === 'openai-responses' ? 'openai-responses'
          : model.api === 'openai-completions' ? 'openai-completions' : undefined);
      let responseErrorStatus: number | undefined;
      const onResponse = (response: ProviderHttpResponse) => {
        turnRouting?.observe(response);
        responseErrorStatus = response.status >= 400 ? response.status : undefined;
        requestDiagnostics.onResponse(response);
        progress.headers(response.status);
      };
      const transportFetch = withUserCacheAffinity(
        errorCapture.wrapFetch(codexSseFetch(
          config.wrapFetch?.(requestDiagnostics.requestFetch) ?? requestDiagnostics.requestFetch, model.api)),
        model, cacheKey, Boolean(cacheKey), suppliedHeaders,
      );
      const requestFetch: typeof globalThis.fetch = async (input, init) => {
        progress.dispatch();
        const response = await transportFetch(input, init);
        onResponse(response);
        return response;
      };
      const reportFailure = (error: unknown, aborted = false, boundary: ProviderFailureSource = 'exception') => {
        const rejected = errorCapture.rejectedInput ?? requestDiagnostics.rejectedInput;
        const failure = requestDiagnostics.report(error, aborted, boundary,
          aborted || params.signal?.aborted ? undefined : statusDiagnostics?.failure(rejected?.index, rejected?.field),
          errorCapture.streamState);
        progress.failure(failure);
        try { if (failure && !requestDiagnostics.observed) log.warn("provider stream failed", { ...failure }); } catch { /* Best-effort diagnostics. */ }
      };
      let effectiveMaxTokens: number | undefined;
      const onPayload = (payload: unknown, hookModel: Model<Api>): Promise<unknown> => requestDiagnostics.observePayload(async () => {
        payload = restoreHostMessageRoles(projectResponsesItemIds(chatReplay.restore(payload), context.foreignResponsesCalls), context, hookModel);
        const reasoningNormalized = useOfficialReasoningDefaults
          ? restoreOfficialReasoningDefaults(payload, hookModel)
          : payload;
        const normalized = withUserPromptCacheKey(useProviderDefaultOutputLimit(
          reasoningNormalized,
          hookModel,
          params.requestMetadata?.outputLimitSource,
        ), cacheKey);
        const transformed = config.onPayload
          ? await config.onPayload(normalized, hookModel, params.requestMetadata)
          : normalized;
        // pi-ai treats an undefined hook result as "keep the pre-hook
        // payload". Observer-only hooks must not undo Host normalization.
        const projected = projectDeepSeekToolReasoning(transformed === undefined ? normalized : transformed, hookModel);
        const finalPayload = restrictAnthropicHourCache(
          normalizeChatCacheRetention(withUserPromptCacheKey(projected, cacheKey), hookModel, params.cacheRetention), hookModel, params,
        );
        // Observe that exact final shape so this is an on-wire value, not a
        // model-catalog guess made before context and adapter adjustments.
        effectiveMaxTokens = effectiveMaxTokensFromPayload(finalPayload);
        requestDiagnostics.observeBudget(finalPayload, hookModel.contextWindow);
        statusDiagnostics?.payload(finalPayload);
        return finalPayload;
      }).catch(errorCapture.rethrow);

      log.debug(`stream ${providerId}/${model.id}`);

      let progressResult: Parameters<typeof progress.finish>[0] = 'closed';
      try {
        const leadingThinkFilter = config.normalizeLiteralLeadingThinkText === true
          ? createLeadingThinkTextFilter()
          : null;
        let structuredReasoningSeen = false;
        let literalLeadingThinkSeen = false;
        const takeLeadingThinkEvents = function* (): Generator<StreamEvent> {
          if (!leadingThinkFilter) return;
          const activity = leadingThinkFilter.takeThinkingActivity();
          if (activity.started) literalLeadingThinkSeen = true;
          if (activity.started) yield { type: "thinking_start" };
          if (activity.chars > 0) {
            yield { type: "thinking_delta", chars: activity.chars, text: activity.text };
          }
          if (activity.ended) yield { type: "thinking_end" };
        };
        const eventStream = useGoogleNativeTransport(model, params, origin)
          ? (await import('./google-native-search.js')).streamGoogleNativeSearch(model, context, {
              apiKey, headers, signal: params.signal, maxTokens: params.maxTokens,
              temperature: params.temperature, reasoning: googleNativeReasoning(reasoning), onPayload, onProviderStreamEvent,
            })
          : usesSimpleThinkingRequest(model, params.reasoning, reasoning)
          ? piStreamSimple(model, context, {
              apiKey,
              headers,
              transport: CORE_AGENT_TRANSPORT,
              maxRetries: 0,
              signal: params.signal,
              maxTokens: params.maxTokens,
              temperature: params.temperature,
              reasoning,
              cacheRetention: params.cacheRetention,
              sessionId,
              disableContinuation: true,
              onResponse,
              onProviderStreamEvent,
              ...(model.api === 'openai-completions' || model.api === 'openai-responses' || model.api === 'openai-codex-responses' || model.api === 'anthropic-messages'
                ? { fetch: requestFetch } : {}),
              onPayload: onPayload as any,
            })
          : piStream(model, context, {
              apiKey,
              headers,
              transport: CORE_AGENT_TRANSPORT,
              maxRetries: 0,
              signal: params.signal,
              maxTokens: params.maxTokens,
              temperature: params.temperature,
              cacheRetention: params.cacheRetention,
              sessionId,
              disableContinuation: true,
              onResponse,
              onProviderStreamEvent,
              ...(model.api === 'openai-completions' || model.api === 'openai-responses' || model.api === 'openai-codex-responses' || model.api === 'anthropic-messages'
                ? { fetch: requestFetch } : {}),
              onPayload: onPayload as any,
            });

        const toolInputs = new ToolInputDiagnostics(model.api === 'openai-completions');
        for await (const event of eventStream) {
          requestDiagnostics.observeEvent(event.type);
          progress.sdk(event);
          switch (event.type) {
            case "start":
              yield { type: "message_start" };
              break;
            case "text_delta":
              {
                const text = leadingThinkFilter
                  ? leadingThinkFilter.push(event.delta)
                  : event.delta;
                yield* takeLeadingThinkEvents();
                if (text) yield { type: "text_delta", text };
              }
              break;
            case "text_end": {
              const block = event.partial.content[event.contentIndex];
              const phase = block?.type === "text"
                ? assistantTextPhaseFromSignature(block.textSignature)
                : undefined;
              if (phase) yield { type: "text_phase", phase };
              break;
            }
            case "thinking_start":
              structuredReasoningSeen = true;
              yield { type: "thinking_start" };
              break;
            case "thinking_delta":
              structuredReasoningSeen = true;
              yield { type: "thinking_delta", chars: event.delta.length, text: event.delta };
              break;
            case "thinking_end":
              structuredReasoningSeen = true;
              yield { type: "thinking_end" };
              break;
            case "toolcall_start":
              toolInputs.start(event.contentIndex);
              {
                const text = leadingThinkFilter?.finish() || "";
                yield* takeLeadingThinkEvents();
                if (text) yield { type: "text_delta", text };
              }
              yield {
                type: "tool_use_start",
                id: event.partial.content[event.contentIndex]?.type === "toolCall"
                  ? (event.partial.content[event.contentIndex] as { id: string }).id
                  : "",
                name: event.partial.content[event.contentIndex]?.type === "toolCall"
                  ? (event.partial.content[event.contentIndex] as { name: string }).name
                  : "",
              };
              break;
            case "toolcall_delta":
              toolInputs.delta(event.contentIndex, event.delta);
              yield { type: "tool_use_delta", id: "", input: event.delta };
              break;
            case "toolcall_end":
              toolInputs.end(event.contentIndex, event.toolCall.arguments);
              yield { type: "tool_use_end", id: event.toolCall.id };
              break;
            case "done":
              const completedContent = terminalReasoning?.apply(event.message) ?? event.message.content;
              statusDiagnostics?.output(completedContent, event.message.rawStopReason);
              {
                const text = leadingThinkFilter?.finish() || "";
                yield* takeLeadingThinkEvents();
                if (text) yield { type: "text_delta", text };
              }
              const serverFallbackReason = serverFallbackReasonFromResponseId(event.message.responseId);
              const stopReason = mapStopReason(event.reason);
              progressResult = stopReason === 'max_tokens' ? 'incomplete' : 'completed';
              yield {
                type: "message_end",
                stopReason,
                usage: mapUsage(event.message.usage, cache.explicitZero),
                ...mapCompletionContent(
                  completedContent,
                  stopReason,
                  providerId,
                  config.normalizeLiteralLeadingThinkText === true,
                  (event.message as PiAssistantMessage & { googleNativeReplay?: GoogleNativeReplay }).googleNativeReplay,
                  origin,
                  input => requestDiagnostics.observeInvalidToolArguments(input, model.api, stopReason),
                ),
                model: resolvedResponseModel(event.message, model.id),
                reasoningBoundary: {
                  structured: structuredReasoningSeen,
                  literalLeadingText: literalLeadingThinkSeen,
                },
                ...(effectiveMaxTokens !== undefined ? { effectiveMaxTokens } : {}),
                ...(serverFallbackReason ? { serverFallbackReason } : {}),
                providerTermination: {
                  category: providerTerminationCategory(
                    event.message.rawStopReason,
                    event.reason,
                  ),
                },
              };
              break;
            case "error":
              progressResult = 'failed';
              {
                const text = leadingThinkFilter?.finish() || "";
                yield* takeLeadingThinkEvents();
                if (text) yield { type: "text_delta", text };
              }
              const errorServerFallbackReason = serverFallbackReasonFromResponseId(event.error.responseId);
              const responseModel = resolvedResponseModel(event.error, model.id);
              const cause = errorCapture.cause(event.error.errorMessage);
              const error = providerMessageError(event.error, providerId, responseErrorStatus, cause);
              reportFailure(error, event.error.stopReason === "aborted", "sdk_error");
              const contextRejectionMessage = event.error.stopReason === 'error' && !params.signal?.aborted
                ? errorCapture.contextRejectionMessage(cause) : undefined;
              yield {
                type: "error",
                error: wrapError(error, providerId, contextRejectionMessage),
                ...(responseModel ? { model: responseModel } : {}),
                ...(errorServerFallbackReason ? { serverFallbackReason: errorServerFallbackReason } : {}),
              };
              break;
          }
        }
      } catch (err) {
        progressResult = 'failed';
        reportFailure(err);
        throw wrapError(err, providerId);
      } finally {
        progress.finish(progressResult);
      }
    },

    async validateAuth(): Promise<boolean> {
      try {
        const model = resolveModel(providerId, undefined, resolvedModel, config.baseUrl);
        if (config.wrapFetch && model.api === "openai-completions") {
          await provider.complete({ model: model.id, maxTokens: 1,
            messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
          });
          return true;
        }
        const result = await piComplete(model, {
          messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
        }, {
          apiKey: config.apiKey,
          headers: config.headers,
          transport: CORE_AGENT_TRANSPORT,
          maxRetries: 0,
          maxTokens: 1,
          ...(model.api === 'openai-codex-responses'
            ? { fetch: codexSseFetch(globalThis.fetch, model.api) } : {}),
        });
        return result.stopReason !== "error";
      } catch {
        return false;
      }
    },
  };

  return provider;
}

export const resolvedResponseModelForTest = resolvedResponseModel;
export const wrapErrorForTest = wrapError;
export const retryAfterMsFromForTest = retryAfterMsFrom;
export const providerTerminationCategoryForTest = providerTerminationCategory;
export const serverFallbackReasonFromResponseIdForTest = serverFallbackReasonFromResponseId;

/** Resolve a pi-ai Model for the given provider + model ID. */
function resolveModel(
  providerId: string,
  modelId?: string,
  cached?: Model<Api>,
  baseUrl?: string,
): Model<Api> {
  // Use cached model if model ID matches
  if (cached && (!modelId || cached.id === modelId)) {
    return baseUrl ? { ...cached, baseUrl } : cached;
  }

  // Try to look up the model. `getModel` returns undefined for unknown
  // (provider, model) pairs — DO NOT return that as a Model; fall through
  // so the next branches (cached / first-of-provider / throw) can run.
  if (modelId) {
    try {
      const m = getBuiltinModel(providerId as any, modelId as any);
      if (m) return baseUrl ? { ...m, baseUrl } : m;
    } catch {
      // Fall through
    }
  }

  // If we have a cached model, use it
  if (cached) {
    return baseUrl ? { ...cached, baseUrl } : cached;
  }

  if (modelId) {
    throw new ProviderError(`No model found for provider: ${providerId}, model: ${modelId}`, providerId);
  }

  // Pick first available model for provider-only callers, such as auth
  // validation paths that intentionally do not pin a specific model.
  const models = getBuiltinModels(providerId as any);
  if (models.length > 0) {
    return baseUrl ? { ...models[0], baseUrl } : models[0];
  }

  throw new ProviderError(`No model found for provider: ${providerId}`, providerId);
}

const GENERIC_CONTEXT_REJECTION_CODES = new Set([
  'error', 'provider_error', 'badrequesterror', 'bad_request', 'bad_request_error',
  'invalid_request_error', 'invalid_parameter_error', 'invalid_argument', 'validation_error',
  '400', '413',
]);

// These phrases describe a token/context limit on the rejected request. A
// request-size status, body byte limit or bare "too many tokens" is ambiguous.
const CONTEXT_TOKEN_OVERRUN_MESSAGES = [
  /\bmaximum context length is [\d,]+ tokens?\b[^\r\n]{0,100}\byou requested [\d,]+ tokens?\b/i, // DeepSeek, vLLM
  /\bexceeds? (?:the )?(?:model['’]s )?(?:maximum context length|maximum allowed input length) of [\d,]+ tokens?\b/i,
  /\binput token count\b[^\r\n]{0,100}\bexceeds the maximum\b/i, // Gemini
  /\bprompt (?:is )?too long:\s*[\d,]+ tokens?\s*>\s*[\d,]+ maximum\b/i, // Anthropic
  /\byour request exceeded model token limit:\s*[\d,]+\s*\(requested:\s*[\d,]+\)/i, // Kimi
  /\binput \([\d,]+ tokens?\) is longer than the model['’]s context length \([\d,]+ tokens?\)/i, // Together
];
const RATE_LIMIT_MESSAGE = /\brate[ _-]?limit\b|\btoo many requests\b|\bthrottl\w*\b|\b(?:tokens|requests)\s+per\s+min(?:ute)?\b|\b(?:TPM|RPM)\b/i;

function isCustomEndpointWordedOverflow(err: unknown, providerId: string, codes: string[], evidence?: ContextRejectionEvidence): boolean {
  if (providerId !== 'custom' || !evidence || isProviderSafetyError(err)) return false;
  if (codes.some(code => !GENERIC_CONTEXT_REJECTION_CODES.has(code.toLowerCase()))) return false;
  if (typeof evidence !== 'string') {
    return 'initialPromptExceedsWindow' in evidence
      || (evidence.windowTokens > 0 && evidence.keepTokens > evidence.windowTokens);
  }
  const message = evidence;
  return !RATE_LIMIT_MESSAGE.test(message) && CONTEXT_TOKEN_OVERRUN_MESSAGES.some(pattern => pattern.test(message));
}

/** Wrap pi-ai errors into our error hierarchy.
 *
 * Always preserves the original error as `.cause` so downstream consumers
 * (e.g. Orkas's `auth-error.ts::classifyKeyFailure`) can walk the cause
 * chain to recover `status` (401 / 403 / 429 / 402) — the SDK-level
 * `APIError` carries status but our shared `AuthError` / `RateLimitError`
 * etc don't have dedicated status fields. Without the cause link, the
 * status signal would be dropped and classification would be forced to
 * fall back on fragile message-pattern matching alone. */
function wrapError(err: unknown, providerId: string, contextRejectionMessage?: ContextRejectionEvidence): Error {
  if (err instanceof StorageFullError) return err;

  const original = err instanceof Error ? err : err && typeof err === 'object'
    ? Object.assign(new Error('Provider error'), { cause: err }) : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  if (isStorageFullError(err, false)) {
    return new StorageFullError(msg, original);
  }

  const facts = providerErrorFacts(err, false);
  // Embedded output outranks a context/credential rejection: its accepted
  // work must not enter Runner's request-rebuild recovery path.
  if (facts.codes.includes('PROVIDER_OUTPUT_UNCERTAIN')) {
    return new ProviderError(msg, providerId, facts.status, original);
  }

  if (err instanceof AuthError || err instanceof RateLimitError || err instanceof ContextOverflowError) {
    return err;
  }

  // llama.cpp reports oversized input in error.type, alongside numeric code 400.
  if (facts.codes.some(code => code === 'context_length_exceeded'
    || code === 'exceed_context_size_error' || code === 'CONTEXT_OVERFLOW')) {
    return new ContextOverflowError(`${providerId} context overflow: ${msg}`, original);
  }
  if (isCustomEndpointWordedOverflow(err, providerId, facts.codes, contextRejectionMessage)) {
    return new ContextOverflowError(`${providerId} context overflow: ${msg}`, original);
  }
  if (err instanceof ProviderError) return err;

  const credentialKind = providerCredentialFailure(err, false);
  if (credentialKind === 'auth') return new AuthError(msg, original);
  if (credentialKind === 'rate_limit') return new RateLimitError(msg, retryAfterMsFrom(err), original);

  // Generic ProviderError — try to forward `status` from the underlying
  // SDK error (Anthropic / OpenAI both expose `.status` on APIError).
  const status = facts.status;
  return new ProviderError(msg, providerId, status, original);
}

// ─── Convenience factories for specific providers ─────────────────────────

/** Create an Anthropic provider using pi-ai. */
export function createAnthropicProvider(config: {
  apiKey?: string;
  baseUrl?: string;
} = {}): LLMProvider {
  return createPiProvider({
    provider: "anthropic",
    model: "claude-opus-4-8",
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
  });
}

/** Create an OpenAI provider using pi-ai. */
export function createOpenAIProvider(config: {
  apiKey?: string;
  baseUrl?: string;
} = {}): LLMProvider {
  return createPiProvider({
    provider: "openai",
    model: "gpt-4o",
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
  });
}

// ─── Utility exports ──────────────────────────────────────────────────────

/** List all providers available via pi-ai. */
export function listPiProviders(): string[] {
  return getBuiltinProviders();
}

/** List all models for a provider. */
export function listPiModels(provider: string): Array<{ id: string; name: string; contextWindow: number }> {
  try {
    return getBuiltinModels(provider as any).map((m) => ({
      id: m.id,
      name: m.name,
      contextWindow: m.contextWindow,
    }));
  } catch {
    return [];
  }
}
