/** Unified message content types for LLM interactions. */
export type TextContent = {
  type: "text";
  text: string;
  /** Opaque provider replay metadata (e.g. Responses message ID and phase). */
  textSignature?: string;
};

export type ImageContent = {
  type: "image";
  /** Base64-encoded image data or URL. */
  data: string;
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** Generic semantic intent preserved for provider-side visual routing. */
  analysisMode?: "understand" | "quality_review";
};

export type ToolUseContent = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Opaque provider state for replaying tool calls, notably Gemini thought signatures. */
  thoughtSignature?: string;
  /** Provider-returned tool namespace; preserve for replay, never infer from the name. */
  namespace?: string;
};

export type ToolResultContent = {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
  /**
   * Tool definitions that became active as a consequence of this result.
   * Native deferred-tool providers use this result as the insertion point;
   * providers without that capability safely ignore the field and continue
   * receiving the ordinary current `tools` snapshot.
   */
  addedToolNames?: string[];
  /** Images returned by this actual call, not a separate user turn. New
   * receipts always include this array; absence identifies legacy trailers. */
  images?: ImageContent[];
  /** Host-selected authoring input; the newest sets (six images in all) survive
   * active-turn elision/checkpoints. An empty set clears the sets before it. */
  imageRetention?: "active_turn";
};

/** Reasoning / chain-of-thought block emitted by reasoning models.
 *  Must be round-tripped to its compatible issuing API on the next turn — DeepSeek's
 *  reasoner endpoints 400 with "reasoning_content in the thinking mode must
 *  be passed back" if the prior assistant turn's reasoning is dropped from
 *  history. `thinkingSignature` is opaque per-provider state: for OpenAI-
 *  compatible reasoners it's the JSON field name to write back
 *  (`reasoning_content` / `reasoning` / `reasoning_text`); for Anthropic
 *  encrypted thinking it's the signature blob. */
export type ThinkingContent = {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
};

/** Google-owned server tool context, never executable host tools or user prose.
 * Optional JSONL field: legacy sessions remain readable; other providers ignore it. */
export type GoogleNativeReplay = {
  api: "google-generative-ai";
  provider: string;
  model: string;
  partsJson: string;
};

export type MessageContent = (
  | TextContent
  | ImageContent
  | ToolUseContent
  | ToolResultContent
  | ThinkingContent) & {
  googleNativeReplay?: GoogleNativeReplay;
  /** Adapter-owned compatibility identity; absent in legacy JSONL.
   * Never model input or an authorization credential. */
  replayOrigin?: {
    version: 1;
    scope: string;
    /** pi-ai's original assistant identity; optional for older saved blocks. */
    source?: { api: string; provider: string; model: string };
  };
};

export type MessageRole = "user" | "assistant" | "system" | "developer";

/** In-memory marker on the last completed-history row of a model request. */
export const STABLE_CACHE_HISTORY_END = Symbol("stableCacheHistoryEnd");

export type Message = {
  role: MessageRole;
  content: MessageContent[];
  [STABLE_CACHE_HISTORY_END]?: true;
  /** Request projection only. Announce currently active definitions after
   * this accepted user update or checkpoint, without persisting a grant. */
  toolsAddedAfter?: readonly string[];
  /**
   * Orkas-owned UI turn identity. Assigned by Session, persisted for healing /
   * restart, and stripped from provider-facing projections. Models never
   * create, read, or reconcile this field.
   */
  turnId?: number;
};

/** Token usage tracking. */
export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
};

/** Stop reasons from LLM API calls. */
export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";

/**
 * Low-cardinality interpretation of the provider's native terminal marker.
 * Keep this separate from `StopReason`: the latter is the agent-loop control
 * signal, while this value preserves enough evidence to decide whether an
 * otherwise empty response is safe to recover.
 */
export type ProviderTerminationCategory =
  | "normal"
  | "length"
  | "safety"
  | "error"
  | "unknown";

/** Empty-response classes used by recovery and sampled diagnostics. */
export type ProviderEmptyKind =
  | "transport_empty"
  | "normal_end_empty"
  | "safety_filtered_empty"
  | "unknown_empty";

/** Closed-world Server reason for an Orkas Pro → Orkas 1.5 fallback. */
export type ServerModelFallbackReason =
  | "rate_limited"
  | "transport_error"
  | "configuration_error"
  | "not_configured"
  | "upstream_error"
  | "empty_response"
  | "unavailable"
  | "unknown";

/** Streaming event types. */
export type StreamEvent =
  | Extract<import("../agent/types.js").AgentRunEvent, { type: "context_status" | "compaction" }>
  | { type: "text_delta"; text: string }
  /** Structured presentation phase for the immediately preceding text block.
   * Responses-style providers may learn this only at `text_end`; consumers
   * use it to classify buffered deltas without inspecting their prose. */
  | { type: "text_phase"; phase: "commentary" | "final_answer" }
  /** Provider reasoning activity. `text` remains internal to the core-agent
   * pipeline and must be sanitized before it reaches UI or persistence. */
  | { type: "thinking_start" }
  | { type: "thinking_delta"; chars: number; text?: string }
  | { type: "thinking_end" }
  | { type: "retry"; attempt: number; reason: string; silent?: boolean; httpStatus?: number; model?: string; providerId?: string }
  | {
      /** The committed candidate accepts no image input, so every attached
       * image was omitted from the request. Hosts surface this so a
       * text-only model "not seeing" an attachment is never silent. */
      type: "images_omitted";
      count: number;
      providerId: string;
    }
  | {
      type: "provider_fallback";
      reason:
        | "auth"
        | "balance"
        | "permission"
        | "rate_limit"
        | "unavailable"
        | "no_first_event_timeout"
        | "server_model_fallback";
      providerId: string;
      /** Provider of the candidate the run moves to, when known. */
      toProviderId?: string;
      /** The credential was skipped before this run tried it (still cooling
       *  down, or not usable); nothing failed in this run. */
      skipped?: boolean;
      candidateIndex?: number;
      candidateCount?: number;
      fromModel?: string;
      toModel?: string;
      httpStatus?: number;
      serverFallbackReason?: ServerModelFallbackReason;
    }
  | {
      type: "provider_empty";
      kind: ProviderEmptyKind;
      providerId: string;
      candidateIndex: number;
      candidateCount: number;
      /** Whether a provider terminal event was observed before emptiness. */
      terminalEventSeen: boolean;
      /** Native terminal category when the provider emitted an end event. */
      terminationCategory?: ProviderTerminationCategory;
      /** Usage charged by a terminal empty request, when reported upstream. */
      usage?: Partial<Usage>;
    }
  | { type: "tool_use_start"; id: string; name: string }
  | { type: "tool_use_delta"; id: string; input: string }
  | { type: "tool_use_end"; id: string }
  | { type: "message_start"; usage?: Partial<Usage> }
  | {
      type: "message_end";
      stopReason: StopReason;
      /** A known output limit discarded malformed tool proposals. Request-local
       * recovery evidence only; never executable arguments or persisted state. */
      incompleteToolCall?: true;
      usage?: Partial<Usage>;
      /**
       * Full reconstructed assistant message content. Populated by providers
       * whose stream emits it at the end (pi-provider fills this from pi-ai's
       * `done.message`), allowing callers to feed the tool-loop / session
       * persistence without running a second non-streaming completion.
       */
      content?: MessageContent[];
      /** Model id echoed back so CompletionResult callers can record it. */
      model?: string;
      /**
       * Positive output-token ceiling present in the final provider payload.
       * Omitted when the upstream owns the limit and no explicit wire value
       * exists, rather than reporting a local catalog value as effective.
       */
      effectiveMaxTokens?: number;
      /** Bounded Orkas Server fallback reason recovered from response metadata. */
      serverFallbackReason?: ServerModelFallbackReason;
      /** Provider-native terminal classification for empty-response recovery. */
      providerTermination?: { category: ProviderTerminationCategory };
      /** Privacy-safe provider-boundary provenance. No reasoning text or
       * content is included in this diagnostic. */
      reasoningBoundary?: {
        structured: boolean;
        literalLeadingText: boolean;
      };
    }
  | {
      type: "error";
      error: Error;
      /** Present when Orkas Server switched models before the terminal error. */
      model?: string;
      serverFallbackReason?: ServerModelFallbackReason;
    };
