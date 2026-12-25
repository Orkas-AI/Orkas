import type {
  ProviderEmptyKind,
  ServerModelFallbackReason,
  Usage,
  StopReason,
  MessageContent,
} from "../shared/types.js";
import type { HistoryResource } from "./session.js";
import type { CommandExecutionObservation, ToolObservations } from "../tools/base.js";

/** A host update admitted into an already-running AgentRunner.
 *
 * The host resolves UI/domain objects (attachments, references, skills,
 * connectors) before they cross this boundary. CoreAgent only persists the
 * provider-facing rich content plus durable resource references. `onApplied`
 * is the host's acknowledgement boundary: it runs only after the Session has
 * accepted the message and resources, so a queued source item can remain
 * recoverable when preparation or persistence fails. */
export type AgentRunSteerMessage = {
  /** Stable host id used to make repeated drains idempotent within one run. */
  id: string;
  /** Host provenance for scheduling. Legacy inputs remain user instructions. */
  source?: "user" | "task-change" | "dispatch-result";
  /** Provider-facing user content. At least one non-empty text or image block. */
  content: MessageContent[];
  /** Host-verified resources that must survive turn compaction/history trim. */
  historyResources?: HistoryResource[];
  /** Called after the message and resources have been committed to Session. */
  onApplied?: () => void | Promise<void>;
};

/** Text remains accepted for compatibility with non-host callers and older
 * tests. Product integrations should use the structured shape above. */
export type AgentRunSteerInput = string | AgentRunSteerMessage;

/** Parameters for starting an agent run. */
export type AgentRunParams = {
  /** User message to send to the agent. */
  message: string;
  /** Continue the currently active durable UI turn instead of closing it and
   * starting a new one. The host sets this only after verifying that a failed
   * run still owns recoverable state in this same persistent session. */
  resumeActiveTurn?: boolean;
  /** Optional image attachments (base64). */
  images?: Array<{
    data: string;
    mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  }>;
  /** Durable, host-verified resources from this UI turn (attachments/results). */
  historyResources?: HistoryResource[];
  /** Host-private metadata for provider adapters. This is not rendered into
   * the conversation and must not be exposed to generic providers unless an
   * adapter explicitly forwards selected fields. */
  requestMetadata?: Record<string, unknown>;
  /** Per-turn ephemeral context (e.g. an orchestration ledger / datetime that
   * changes EVERY turn). Injected into the model-facing view of THIS turn's
   * user message only — the uncached tail, after all history — and NEVER
   * persisted to the session JSONL or replayed into future turns. Host uses
   * this to keep volatile blocks out of the (cached) system prompt so the
   * system + history cache prefix stays byte-stable across turns. */
  turnEphemeral?: string;
  /** Model override for this run. */
  model?: string;
  /** Provider override for this run. */
  provider?: string;
  /** System prompt override. */
  systemPrompt?: string;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Working directory for tool execution. */
  workingDir?: string;
  /** Thinking/reasoning level. */
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /**
   * Env vars injected into the sandbox (bash tool) child process.
   * Surfaces as `ToolContext.state.sandboxEnv` and is consumed by
   * `SandboxExecutor.config.env`. Use this instead of mutating
   * `process.env` on the host — the sandbox strips parent env, and
   * globally-set vars leak to unrelated host children (e.g. Electron
   * helpers inheriting `ELECTRON_RUN_AS_NODE=1` crash at boot).
   */
  sandboxEnv?: Record<string, string>;
  /**
   * Read evidence the host already holds for this run, keyed by absolute
   * path, copied into the run-scoped `ToolContext.state.readFileState` map
   * before the first round. A host that injected a file's complete contents
   * into the turn may seed its stamp so the first edit of that file is not
   * refused as unread. Entries are opaque to the runtime; the file tools own
   * their shape and still enforce path scope and staleness on every edit.
   */
  initialReadFileState?: ReadonlyMap<string, unknown>;
  /** Prompt-cache TTL policy forwarded to pi-ai. Default (undefined) lets
   * pi-ai pick `"short"`; set `"long"` for extended retention (Anthropic 1h
   * / OpenAI 24h), `"none"` to opt out. Provider-specific; providers without
   * caching silently ignore. */
  cacheRetention?: "none" | "short" | "long";
  /**
   * Called before a proposed tool batch, after its results are committed and
   * at the terminal boundary. Updates use the provider's user channel, but a
   * delegated result carries no authority to answer a user prompt. The hook may
   * asynchronously hydrate attachments/skills/references; the runner never
   * calls it while a provider request or tool mutation is being committed.
   */
  drainSteer?: () =>
    | AgentRunSteerInput[]
    | undefined
    | Promise<AgentRunSteerInput[] | undefined>;
};

/** Result of a single agent run. */
export type AgentRunResult = {
  /** The final text response from the agent. */
  text: string;
  /** All content blocks from the final response. */
  content: MessageContent[];
  /** Run metadata. */
  meta: AgentRunMeta;
};

export type AgentRunTimings = {
  /** Time awaiting primary/final-summary model calls. */
  providerMs: number;
  /** Wall time spent inside tool execution batches. */
  toolMs: number;
  /** Time spent producing/applying context summaries. */
  compactionMs: number;
  /** Explicit runner backoff sleep; provider-internal retries remain provider time. */
  retryWaitMs: number;
  /** Residual orchestration, serialization, rendering events, and bookkeeping. */
  otherMs: number;
};

/** Existing runner safeguards that had to intervene to make a run converge.
 * These remain diagnostics; `AgentRunMeta.termination` is the authoritative
 * distinction between a completed run and a host-stopped run. */
export type AgentRunConvergenceSignal =
  | "tool_loop_limit_nudge"
  | "elapsed_convergence_nudge"
  | "spin_convergence_nudge"
  | "no_progress_nudge"
  | "discovery_stall_nudge"
  | "tool_loop_limit"
  | "repetitive_tool_calls"
  /** Historical metadata only; current runs do not fingerprint tool failures. */
  | "repeated_tool_failure_nudge"
  | "repeated_tool_failure_block"
  | "no_progress_stop"
  | "discovery_stall_stop"
  | "output_limit_continuation"
  | "output_limit_unrecovered";

/** A host-owned boundary that paused or stopped execution without claiming completion. */
export type AgentRunTermination = {
  status: "stopped";
  reason:
    | "no_progress"
    | "discovery_stall"
    | "tool_loop_limit"
    | "repetitive_tool_calls";
  /** The tools-off handoff could not be completed; the host owns its notice. */
  summaryIncomplete?: boolean;
  /** Configured tool-round cap, not the count of proposed/blocked rounds. */
  toolRoundLimit?: number;
} | {
  status: "waiting_input";
  reason: "user_action_required";
} | {
  status: "handed_off";
  reason: "tool_handoff";
};

/** Metadata about an agent run. */
export type AgentRunMeta = {
  /** Duration of the run in milliseconds. */
  durationMs: number;
  /** Model used. */
  model: string;
  /** Provider used. */
  provider: string;
  /** Stop reason. */
  stopReason: StopReason;
  /** Accumulated token usage. */
  usage: Usage;
  /** Number of tool-use loop iterations. */
  toolLoops: number;
  /** Number of compaction cycles. */
  compactionCount: number;
  /** Non-overlapping wall-time buckets for diagnosis and UI attribution. */
  timings?: AgentRunTimings;
  /** Bounded, low-cardinality runner convergence interventions. */
  convergenceSignals?: AgentRunConvergenceSignal[];
  /** Host stop, input wait, or ownership transfer; not proof of task completion. */
  termination?: AgentRunTermination;
  /** Whether the run was aborted. */
  aborted?: boolean;
  /** Error info if the run failed. */
  error?: {
    kind: "auth" | "rate_limit" | "context_overflow" | "timeout" | "provider_error" | "storage";
    message: string;
    /** Machine-readable provider/runtime code. Host adapters must map this to
     * a bounded telemetry taxonomy before reporting it externally. */
    code?: string;
    /** HTTP status of the provider response that terminated the run, when the
     * failure was an HTTP-level rejection. Lets hosts separate endpoint-level
     * 4xx failures from the generic provider_error bucket. */
    statusCode?: number;
    /** Bounded structured code from the upstream response, for local display. */
    providerCode?: string;
    /** Diagnostic only. The last candidate refused the request without an HTTP error status. */
    requestRejected?: true;
  };
  /** Names of tools actually called during this run. */
  toolNames?: string[];
  /** Skill ids loaded via skill_manage(action='read') during this run. */
  skillsLoaded?: string[];
  /** Count of tool calls that failed with a transient (network/retryable) error. */
  transientToolErrors?: number;
  /** Count of tool calls that failed with a permanent (non-retryable) error. */
  permanentToolErrors?: number;
};

/** Events emitted during an agent run for streaming. */
export type AgentRunEvent =
  | {
      type: "text_delta";
      text: string;
      /** User-visible assistant text channel. Providers with a native phase
       * should preserve it; phase-less protocols are classified from the
       * structured model-round/tool boundary by the host mapper. */
      phase?: "commentary" | "final_answer";
    }
  | { type: "text_phase"; phase: "commentary" | "final_answer" }
  /** Reasoning-process signal. Progress `text` remains internal until the
   * main-process mapper sanitizes and bounds it for UI/persistence. */
  | { type: "thinking"; phase: "start" | "progress" | "end"; chars: number; text?: string }
  | { type: "tool_delta"; name?: string; id: string; inputDelta: string; inputBytes?: number }
  | {
      type: "tool_start";
      name: string;
      id: string;
      input: unknown;
      /** Lifecycle announcement for an operation withheld before execution. */
      skipped?: boolean;
      /** Internal watchdog routing. Omitted means the core-agent runner owns
       * the deadline; "executor" means the tool's bounded child runtime does. */
      executionTimeoutOwner?: "executor";
    }
  | { type: "tool_progress"; name: string; id: string; phase?: string; message: string; data?: Record<string, unknown> }
  | {
      type: "tool_end";
      name: string;
      id: string;
      result: string;
      /** This receipt closes a proposal without entering its executor. */
      skipped?: boolean;
      displayName?: string;
      persistedOutput?: { path: string; size: number; ref: string };
      isError?: boolean;
      errorCode?: string;
      errorSeverity?: "recoverable" | "error";
      /** Cancellation is a lifecycle fact, not an execution exception. */
      executionCancelled?: boolean;
      durationMs?: number;
      execution?: CommandExecutionObservation;
      fileReadBatch?: ToolObservations["fileReadBatch"];
      resultRetrievalBatch?: ToolObservations["resultRetrievalBatch"];
      programExecution?: ToolObservations["programExecution"];
    }
  | { type: "compaction"; tokensBefore: number; tokensAfter: number; summary?: string; usage?: Usage; durationMs?: number }
  | {
      /** Low-cardinality timing for one main/final-summary provider request.
       * Internal telemetry only; host event mappers do not render it. */
      type: "provider_call";
      /** Last response at the adapter boundary; counts only, no wire content.
       * terminalSeen means message_end was observed, not a guessed default. */
      output?: { terminalSeen: boolean; stopReason?: StopReason; textChars: number; thinkingChars: number; toolCalls: number };
      durationMs: number;
      outcome: "completed" | "failed";
      model: string;
      stopReason?: StopReason;
      /** Privacy-safe count of user-facing text characters in this response.
       * Lets local eval distinguish a plan-only round from a final reply that
       * atomically closes the plan. */
      textChars?: number;
      /** Privacy-safe reasoning transport evidence for this provider call. */
      reasoningBoundary?: {
        structured: boolean;
        literalLeadingText: boolean;
      };
      /** Request-local provider usage. The host may retain bounded per-round
       * evidence for Model Eval, but production telemetry remains aggregated. */
      usage?: Usage;
    }
  | {
      type: "context_status";
      phase:
        | "history_summary_start"
        | "history_summary_done"
        | "history_summary_failed"
        | "active_process_compaction_start"
        | "active_process_compaction_done"
        | "active_process_compaction_failed"
        /** The one candidate summary is ready to use if a main request commits. */
        | "candidate_summary_done"
        /** Layered compaction could not hold the request under the ceiling, so
         *  raw tool output was dropped without a summary. Distinct from the
         *  phases above because information was lost, not condensed. */
        | "emergency_reduction"
        /** The provider refused the request as too large and a one-shot
         *  reactive recovery ran: emergency folds plus, when the persistent
         *  summary/facts blocks are what remains, a bounded shrink rewrite.
         *  `data.result` is `retried` or `nothing_to_recover`. */
        | "overflow_recovery";
      data?: Record<string, unknown>;
    }
  | { type: "retry"; attempt: number; reason: string; resetDraft?: boolean; silent?: boolean; waitMs?: number; httpStatus?: number; model?: string; providerId?: string }
  | { type: "images_omitted"; count: number; providerId: string }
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
      terminalEventSeen: boolean;
      usage?: Partial<Usage>;
    }
  | { type: "done"; result: AgentRunResult };
