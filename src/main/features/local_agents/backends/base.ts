/**
 * Common contract + helpers for all local CLI backends.
 *
 * `LocalBackend.run` is the single entry point each backend implements:
 * spawn the binary, parse its native output (stream-json or ACP),
 * normalize each event to a `LocalEvent`, and emit them through
 * `onEvent`. The runner sequences spawning, persistence, and the
 * outbound bus message — backends only translate.
 *
 * Two helpers everyone needs:
 *   - `StderrTail` — bounded ring buffer for diagnostic context when a
 *     CLI crashes mid-run; the runner attaches the tail to a failed
 *     `done` event so users see the last 64 KB instead of "exit 3".
 *   - `spawnCli` — uniform spawn options (windowsHide + ignored stdin
 *     close on EPIPE during cancel).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';
import { createLogger } from '../../../logger.js';
import type { AgentTimeoutKind } from '../../../util/agent-execution-budget.js';
import { buildCliSpawnEnv, resolveCliCommand } from '../spawn-command.js';
import type { LocalCliPermissionPolicy } from '../registry.js';

type KillableChild = Pick<ChildProcessWithoutNullStreams, 'kill' | 'pid'>;
type SpawnFn = typeof spawn;
const log = createLogger('local-agents:process');
const spawnedCliRoots = new WeakSet<ChildProcessWithoutNullStreams>();
const escapedToolCleanup = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();

/** All event types a backend can emit. The runner removes private fields,
 *  persists the normalized event to `events.jsonl`, and forwards that same
 *  normalized shape through the existing group-chat stream. */
export type LocalEventType =
  | 'process-info'
  | 'text-delta'
  | 'commentary-finalized'
  | 'message-commentary'
  | 'async-message'
  | 'thinking'
  | 'tool-event'
  | 'media-output'
  | 'stderr-line'
  | 'status'
  | 'file-change'
  | 'log'
  | 'raw-line'
  | 'permission-request'
  | 'idle'
  | 'done';

/** Tool names whose result carries an image because the agent READ a file,
 *  not because it produced one. CLI file readers hand the file back as an
 *  image block, which is indistinguishable from generated media at the
 *  event layer — without this gate a plain "read that screenshot" bounces
 *  the user's own attachment back into the conversation as
 *  `![generated image]`. */
const FILE_READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'readfile',
  'notebookread',
  'view',
]);

/** Orkas's own browser tool, as registered by bin/orkas-bridge.cjs on the
 *  `orkas` MCP server. */
export const ORKAS_BRIDGE_BROWSER_TOOL = 'inner_browser';

// Match complete CLI labels. Another MCP server can legitimately use the
// same unqualified tool name or include it in a longer generator name.
const BROWSER_TOOL_NAMES = new Set([
  ORKAS_BRIDGE_BROWSER_TOOL,
  `mcp__orkas__${ORKAS_BRIDGE_BROWSER_TOOL}`,
  `orkas_${ORKAS_BRIDGE_BROWSER_TOOL}`,
  `${ORKAS_BRIDGE_BROWSER_TOOL} (orkas mcp server)`,
]);

/** True when a tool result's image is something the agent LOOKED AT — a file
 *  it read or a browser page it captured to check — rather than media it
 *  produced. Unknown tool names return false so genuinely generated media is
 *  never dropped. */
export function isInspectionToolName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const normalized = name.trim().toLowerCase();
  return FILE_READ_TOOL_NAMES.has(normalized) || BROWSER_TOOL_NAMES.has(normalized);
}

export interface LocalEvent {
  type: LocalEventType;
  /** Free-form payload — exact keys vary per type. Documented inline at
   *  each emit site; a minimal index:
   *    process-info:       { pid, cwd, cmd, args, sessionId? }
   *    text-delta:         { text, phase?: 'pending'|'commentary'|'final_answer', itemId? }
   *    commentary-finalized: { text } // prior pending text moved to the process rail
   *    message-commentary: { itemId } // this native message also calls a tool, so its text is a working note
   *    async-message:      { text, itemId, questions: LocalCliAsyncQuestion[] }
   *    thinking:           { text?, summary? } backend-side;
   *                        { chars, summary?, itemId?, heartbeat?, synthetic? } after the
   *                        runner boundary (summary is bounded; raw reasoning
   *                        text never crosses)
   *    tool-event:         { tool, callId?, phase: 'use'|'result', input?, output?, outputRef?, skill_name?, connector_name? }
   *    media-output:       { source, callId?, items: [{ data?, uri?, mediaType?, name?, localName? }] }
   *                        // private adapter payload; runner materializes or sanitizes it;
   *                        // normalized remote items retain uri and may name a stable background cache target
   *    stderr-line:        { line, nativeLog?: { level, source, timestamp } } // runner-validated metadata; no raw message
   *    status:             { status, usage?, resultBoundary?, toolUseId? }
 *                        // usage carried for status:'usage' running counters;
 *                        // resultBoundary marks Claude's completed reply that
 *                        // hands the run to live background tasks; it is
 *                        // omitted while a task the main thread launched is
 *                        // still live (that text is a waiting note).
 *                        // toolUseId names the call that started a task run
   *    file-change:        { paths: string[], scope?: 'conversation-media', source?: string }
   *                        // CLI-native file metadata, or host-materialized media output
   *    log:                { level: 'debug'|'info'|'warn'|'error', message, source? }
   *    raw-line:           { line }             // stdout line we couldn't parse as our protocol
   *    permission-request: { id, tool?, input?, autoDecided: 'allow'|'deny', reason }
   *    idle:               { stalledMs, waitingOn?: [{ taskId, label }] }
   *                        // runner-emitted heartbeat on prolonged silence. `waitingOn`
   *                        // names the background tasks still open, so a run held by a
   *                        // task that never ends reads as a stated wait instead of a
   *                        // silent spinner.
   *    done:               { status: 'completed'|'failed'|'cancelled'|'timeout'|
   *                                  'missing_cli', error?, durationMs?, sessionId?, usage?,
   *                                  nativeError?: string (adapter-only protocol detail, consumed by runner),
   *                                  exitCode?, protocolRecordCount?, protocolErrorSeen?,
 *                                  outputPhase?: 'final_answer'|'commentary' (Codex terminal body),
   *                                  finalMessageText?: string (Claude's last native result),
   *                                  timeoutPhase?: 'foreground'|'background',
   *                                  timeoutKind?: CliTimeoutKind,
   *                                  failureKind?: 'cli_spawn'|'cli_protocol', retrySafe?: boolean,
   *                                  bootstrapTimeout?: boolean (Codex control-call deadline) }
   */
  [key: string]: unknown;
}

const CLI_SYSTEM_CODES = new Set([
  'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENOEXEC', 'E2BIG', 'ENAMETOOLONG',
  'EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN', 'EBUSY', 'ETXTBSY', 'EIO', 'EPIPE', 'ESRCH',
]);

// ChildProcess can emit an error after a successful spawn, e.g. on kill.
// Never copy the syscall (it can contain the executable) or error message.
export function cliProcessErrorFacts(error: NodeJS.ErrnoException, hasPid: boolean) {
  const code = error.code;
  return {
    failureSource: hasPid ? 'process_error' : 'spawn_error',
    ...(typeof code === 'string' && CLI_SYSTEM_CODES.has(code) ? { systemCode: code } : {}),
  };
}

export function rpcErrorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('message' in error) || typeof error.message !== 'string') return;
  return error.message.trim() || undefined;
}

/** Host decision scope. `allow_run` is owned by Orkas and must never be
 * translated into a durable/native CLI-session grant. */
export type LocalCliPermissionDecision = 'allow_once' | 'allow_run' | 'deny';

export interface LocalCliPermissionRequest {
  /** Opaque upstream request id used only for the persisted process rail. */
  id?: string;
  tool?: string;
  description?: string;
  command?: string;
  subject?: string;
  /** The MCP tool call this request gates, as named by the CLI protocol.
   *  `tool` is absent when the protocol identifies only the server. The
   *  renderer describes the call with the process rail's localized action. */
  mcpCall?: { server: string; tool?: string; input?: Record<string, unknown> };
}

export interface LocalCliUserInputOption {
  label: string;
  description?: string;
}

export interface LocalCliUserInputQuestion {
  id: string;
  header?: string;
  question: string;
  options?: LocalCliUserInputOption[];
  isOther?: boolean;
  isSecret?: boolean;
  multiSelect?: boolean;
}

/** Non-blocking messages are delivered independently of a turn's final body.
 * Replies use the active-turn ingress, not a tool-request RPC response. */
export interface LocalCliAsyncQuestion {
  title: string;
  options?: string[];
}

export interface LocalCliUserInputRequest {
  id?: string;
  questions: LocalCliUserInputQuestion[];
  isBlocking?: boolean;
  autoResolutionMs?: number;
  /** Aborted when the CLI clears this specific request or its run ends. */
  signal?: AbortSignal;
  /** Send a native decline and wait for request-specific protocol evidence. */
  cancel?: () => Promise<'cancelled' | 'closed' | 'failed' | 'unknown'>;
}

export interface LocalCliUserInputResponse {
  cancelled: boolean;
  answers: Record<string, string[]>;
}

export interface BackendRunOptions {
  binPath: string;
  /** Current-turn user input. Durable agent/project/protocol guidance belongs
   * in `systemPrompt` and must not be appended as another user message. */
  prompt: string;
  /** Low-churn Orkas instructions for adapters with a native instruction
   * channel (Claude `--append-system-prompt`, Codex
   * `developerInstructions`). */
  systemPrompt?: string;
  /** Fresh-session payload used only when a requested native resume is
   * rejected before the turn begins. It contains bounded recovery context
   * plus the current turn, never the old unbounded transcript. */
  resumeFallbackPrompt?: string;
  /** The capability registry says this native session owns the same durable
   * instructions. Session-scoped adapters may omit the instruction override
   * on resume, but must restore it if resume falls back to a fresh session. */
  reuseSessionInstructions?: boolean;
  cwd: string;
  /** Actual selected binary version, refreshed for each fallback attempt. */
  cliVersion?: string;
  /** Optional flags advertised by that binary's bounded help probe. Missing
   * capability data never establishes support for a new optional flag. */
  cliFlags?: readonly string[];
  customArgs?: string[];
  /** Per-Agent overrides. Missing values deliberately leave selection to the
   * CLI/account configuration. */
  modelOverride?: string;
  thinkingLevel?: string;
  /** Per-Agent override. Missing/inherit leaves selection to the CLI's own
   * configuration. */
  permissionPolicy?: LocalCliPermissionPolicy;
  /** Host-owned human approval bridge. Missing or broken callers must be
   * treated as a denial by every backend. */
  requestPermission?: (request: LocalCliPermissionRequest) => Promise<LocalCliPermissionDecision>;
  /** Host-owned bridge for native CLI requests that pause for structured user
   * input. The host saves non-secret replies in conversation history; answers
   * are never emitted as LocalEvents or persisted in run logs. */
  requestUserInput?: (request: LocalCliUserInputRequest) => Promise<LocalCliUserInputResponse>;
  /** When set, ask the CLI to resume a prior session by id (claude:
   *  `--resume <id>`). The group-chat caller consults the registry's resume
   *  capability first, so backends without resume support receive no stale
   *  handle and get a visibility-slice history bridge instead. */
  resumeSessionId?: string;
  /** An explicit checkpoint recovery may only use the supplied session. */
  requireResumeSession?: boolean;
  /** Host-only receipt from the backend after the native turn is accepted. */
  onSessionStarted?: (sessionId: string) => void;
  /** Cancellation; backend wires this to SIGTERM (10s) → SIGKILL. */
  signal: AbortSignal;
  onEvent: (e: LocalEvent) => void;
  /** Publish the exact ingress owned by the currently active native CLI turn.
   * Backends call this with a handle only after their protocol has exposed an
   * addressable running turn, and clear it before/at every terminal boundary.
   * The host removes a durable queue item only when `submit` returns
   * `steered`; every other result is a safe ordinary follow-up. */
  onActiveRunIngress?: (ingress: LocalActiveRunIngress | null) => void;
  /** Register a running background phase so app shutdown can stop and await
   *  the process. This does not end or transfer the host turn: all background
   *  and resumed-foreground events keep flowing through `onEvent`. */
  onBackgroundRun?: (handle: {
    untilProcessExit: Promise<void>;
    /** How many background tasks are running right now. Read at hand-off for
     *  diagnostics. */
    liveTasks: () => number;
    /** End the run: let the CLI settle and write a clean session state, then
     *  reap. The background work does stop. */
    stop: (reason: string) => void;
  }) => void;
  /** Hard wall-clock cap — zombie insurance, NOT the hang detector
   *  (that's `idleKillMs`). Backends arm `armKillWatchdog` with both and
   *  emit `done({status:'timeout'})` when either fires before exit. */
  timeoutMs: number;
  /** Absolute dispatch deadline, shared by retries and background phases. */
  deadlineAt?: number;
  /** Kill the CLI when it emits no real progress for this long (ms).
   *  Unset / 0 explicitly disables idle-kill for diagnostic callers. */
  idleKillMs?: number;
  /** Activity clock maintained by the runner (ms epoch of the last real
   *  backend event). Events explicitly marked `synthetic` do not slide it. Read by the
   *  idle-kill watchdog; unset means no tracking and idle-kill stays off. */
  lastEventAt?: () => number;
  /** Real protocol progress omitted from the public event rail. */
  onActivity?: () => void;
  /** orkas-bridge injection (plan §D — set by runner.ts when a bridge
   *  host is live for this run). Backends that support adding an MCP
   *  server pass the config through (claude: `--mcp-config`; codex:
   *  `-c mcp_servers.…` overrides); others ignore the field. The env
   *  block must be launch-safe: no bridge token/socket values. */
  bridge?: {
    mcpConfigPath: string;
    /** The raw MCP server entry, for backends that take config values
     *  instead of a config file (codex `-c` overrides). */
    server: { command: string; args: string[]; env: Record<string, string> };
    appendSystemPrompt?: string;
  };
}

/** Host-resolved user input for a running local CLI turn. Text contains the
 * complete rich-message frame (references, attachment paths, selected Skill
 * instructions and Connector routing). Codex can additionally consume
 * verified local images natively; other backends keep using the paths in the
 * text frame and their normal file tools. */
export interface LocalActiveRunInput {
  /** Stable host identity for acknowledgement/idempotency. */
  id: string;
  text: string;
  localImages?: Array<{ path: string; mediaType?: string }>;
}

export type LocalActiveRunIngressResult =
  | { mode: 'steered'; acceptedId?: string }
  | { mode: 'queued_followup'; reason?: string }
  | { mode: 'rejected'; reason: string };

export interface LocalActiveRunIngress {
  submit(input: LocalActiveRunInput): Promise<LocalActiveRunIngressResult>;
}

export interface LocalBackend {
  run(opts: BackendRunOptions): Promise<void>;
}

/** Remove terminal ANSI/OSC control sequences before diagnostics are
 * persisted or rendered. CLI stderr is presentation text, not a terminal;
 * retaining escapes produces visible fragments such as `[31mERROR`. */
export function stripAnsi(s: string): string {
  if (!s) return s;
  // OSC: ESC ] ... BEL or ESC \
  // eslint-disable-next-line no-control-regex
  const withoutOsc = s.replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '');
  // CSI: ESC [ parameters/intermediates final-byte
  // eslint-disable-next-line no-control-regex
  return withoutOsc.replace(/\x1B\[[0-?]*[ -\/]*[@-~]/g, '');
}

/** Bounded stderr collector. ringBytes overrides the default 64 KB cap. */
export class StderrTail {
  private chunks: string[] = [];
  private size = 0;
  constructor(private readonly cap = 64 * 1024) {}

  push(chunk: string): void {
    if (!chunk) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.cap && this.chunks.length > 1) {
      this.size -= this.chunks[0].length;
      this.chunks.shift();
    }
    // Single chunk over cap → keep its tail.
    if (this.chunks.length === 1 && this.size > this.cap) {
      const only = this.chunks[0];
      this.chunks[0] = only.slice(only.length - this.cap);
      this.size = this.cap;
    }
  }

  toString(): string {
    return this.chunks.join('');
  }
}

/** Standard spawn options. Returns a child with stdio: pipe/pipe/pipe.
 *
 *  `detached` (POSIX only) makes the child a process-group leader so
 *  `killProcessTree` can signal the WHOLE group, not just the CLI itself.
 *  Without it, killing the CLI on abort/timeout leaves its descendants
 *  (tool subprocesses, the orkas-bridge MCP child, a shell's forked last
 *  command) orphaned but still holding the inherited stdout/stderr pipes
 *  — so the run's `close` event never fires until those descendants exit
 *  on their own, making abort/timeout appear to hang. We do NOT `unref`:
 *  the run still awaits the child's lifetime. Windows has no POSIX process
 *  groups, so termination uses `taskkill /t /f` to include descendants. */
export function spawnCli(
  binPath: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  const resolvedCwd = path.resolve(cwd);
  const childEnv = buildCliSpawnEnv(
    binPath,
    env ?? process.env,
    process.platform,
    undefined,
    resolvedCwd,
  );
  const launch = resolveCliCommand(binPath, args, process.platform, childEnv);
  const child = spawn(launch.command, launch.args, {
    cwd: resolvedCwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    detached: process.platform !== 'win32',
  });
  spawnedCliRoots.add(child);
  // Swallow EPIPE during cancel; the OS will close the pipe when the
  // child dies before we finish writing the prompt.
  child.stdin.on('error', () => { /* noop */ });
  // A CLI can exit without a protocol terminal, with descendants still holding
  // its pipes open. POSIX retains our process group while any member survives;
  // reap it at exit, before close waits for inherited pipes. Windows taskkill
  // needs a live parent and remains owned by the terminal/cancel path.
  if (process.platform !== 'win32') {
    child.once('exit', () => killProcessTree(child, 'SIGKILL'));
  }
  return child;
}

function windowsSystem32Tool(name: string): string {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

function treeCommandErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  // Closed OS outcomes only: child-process errors can also carry paths or
  // command arguments, neither of which belongs in this recovery warning.
  return typeof code === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'ETIMEDOUT', 'ENOBUFS', 'EINVAL'].includes(code)
    ? code : 'unknown';
}

/** Send `signal` to the child's whole process group on POSIX (the child
 *  is spawned detached, so its pgid == pid and `-pid` addresses the
 *  group). This reaps grandchildren that inherited the stdio pipes;
 *  signaling only the direct child leaves them orphaned and the run's
 *  `close` hangs for their full lifetime (see `spawnCli`). Windows uses
 *  taskkill's tree mode for the same reason. Both paths fall back to a
 *  direct child kill when the platform mechanism cannot start or fails. */
export function killProcessTree(
  child: KillableChild,
  signal: NodeJS.Signals,
  opts: { platform?: NodeJS.Platform; spawnFn?: SpawnFn; onComplete?: () => void } = {},
): void {
  const pid = child.pid;
  const platform = opts.platform ?? process.platform;
  if (pid && platform === 'win32') {
    try {
      const killer = (opts.spawnFn ?? spawn)(
        windowsSystem32Tool('taskkill.exe'),
        ['/pid', String(pid), '/t', '/f'],
        { stdio: 'ignore', windowsHide: true, timeout: 10_000 },
      );
      let settled = false;
      const complete = (failed: boolean, outcome: {
        completion: 'error' | 'exit'; error_code?: string;
        exit_code?: number | null; termination_signal?: string | null;
      }) => {
        if (settled) return;
        settled = true;
        if (failed) {
          // A direct-child fallback is not proof that the process tree stopped.
          // Omit PIDs, commands, paths and raw stderr from this bounded warning.
          log.warn('CLI process tree termination failed', {
            platform: 'win32', failure: 'tree_command_failed', fallback: 'direct_child_only',
            ...outcome,
          });
          try { child.kill(signal); } catch { /* already gone */ }
        }
        opts.onComplete?.();
      };
      killer.once('error', error => complete(true, { completion: 'error', error_code: treeCommandErrorCode(error) }));
      killer.once('exit', (code, signal) => complete(code !== 0, {
        completion: 'exit', exit_code: Number.isSafeInteger(code) ? code : null,
        termination_signal: !signal ? null : signal === 'SIGTERM' || signal === 'SIGKILL' ? signal : 'other',
      }));
      if (typeof killer.unref === 'function') killer.unref();
      return;
    } catch (error) {
      log.warn('CLI process tree termination failed', {
        platform: 'win32', failure: 'tree_command_unavailable', fallback: 'direct_child_only',
        completion: 'spawn_throw', error_code: treeCommandErrorCode(error),
      });
      // Fall through to a best-effort direct child kill.
    }
  }
  if (pid && platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      opts.onComplete?.();
      return;
    } catch (err) {
      // ESRCH: the group is already gone — nothing left to signal.
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') { opts.onComplete?.(); return; }
      // Any other error (e.g. the child never became a group leader):
      // fall through to a best-effort direct kill.
    }
  }
  try { child.kill(signal); } catch { /* already gone */ }
  opts.onComplete?.();
}

/** Begin bounded tree cleanup independently of a backend's abort listener.
 * Parent close does not prove descendants exited. On POSIX, force the remaining
 * group immediately at close before cancelling the timer; do not retain a PID
 * for a delayed signal after its original group may have disappeared. Windows
 * tree termination is already forceful and must start while the parent is live.
 */
function stopEscapedToolGroups(child: ChildProcessWithoutNullStreams): Promise<void> {
  const pending = escapedToolCleanup.get(child);
  if (pending) return pending;
  const cleanup = new Promise<void>(resolve => {
    // Snapshot while the owned CLI parent is still alive. Hermes/OpenCode can
    // put tools in separate groups, which a signal to -CLI_PID cannot reach.
    const probe = spawn('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let output = '';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok && child.pid && child.exitCode === null && child.signalCode === null) {
        const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number))
          .filter(row => row.length === 3 && row.every(value => Number.isSafeInteger(value) && value >= 0));
        const children = new Map<number, number[][]>();
        for (const row of rows) {
          const group = children.get(row[1]) || [];
          group.push(row); children.set(row[1], group);
        }
        if (rows.some(row => row[0] === child.pid && row[2] === child.pid)) {
          const descendants: number[][] = [];
          const frontier = [child.pid];
          const seen = new Set(frontier);
          for (let i = 0; i < frontier.length; i++) for (const row of children.get(frontier[i]) || []) {
            if (seen.has(row[0])) continue;
            seen.add(row[0]); frontier.push(row[0]); descendants.push(row);
          }
          // Signal only proven descendants outside the owned group, before
          // stopping their parents. Do not retain PIDs for later escalation.
          for (const row of descendants.reverse()) if (row[2] !== child.pid) {
            try { process.kill(row[0], 'SIGKILL'); } catch { /* already exited */ }
          }
        }
      } else if (!ok) {
        log.warn('CLI descendant discovery failed', { fallback: 'process_group_only' });
      }
      resolve();
    };
    const timer = setTimeout(() => { probe.kill('SIGKILL'); finish(false); }, 1000);
    probe.stdout!.setEncoding('utf8');
    probe.stdout!.on('data', (chunk: string) => {
      if (settled) return;
      output += chunk;
      if (output.length > 1024 * 1024) { probe.kill('SIGKILL'); finish(false); }
    });
    probe.once('error', () => finish(false));
    probe.once('close', code => finish(code === 0));
  });
  escapedToolCleanup.set(child, cleanup);
  return cleanup;
}

function terminateCliTree(child: ChildProcessWithoutNullStreams, graceMs: number, onComplete?: () => void): void {
  let hardKill: NodeJS.Timeout | undefined;
  let closed = child.exitCode != null || child.signalCode != null;
  child.once?.('close', () => {
    closed = true;
    if (process.platform !== 'win32' && child.pid) killProcessTree(child, 'SIGKILL');
    if (hardKill) clearTimeout(hardKill);
  });
  const terminate = () => {
    if (closed) { onComplete?.(); return; }
    killProcessTree(child, 'SIGTERM', { onComplete });
    // taskkill /f is already forceful and owns its bounded fallback. A second
    // Windows taskkill can race the first and target an already-exited root.
    if (!closed && (process.platform !== 'win32' || !child.pid)) {
      hardKill = setTimeout(() => {
        hardKill = undefined;
        killProcessTree(child, 'SIGKILL');
      }, Math.max(0, graceMs));
      hardKill.unref?.();
    }
  };
  if (process.platform !== 'win32' && spawnedCliRoots.has(child) && !closed) {
    void stopEscapedToolGroups(child).then(terminate, terminate);
  } else terminate();
}

/** A protocol terminal settles the turn without waiting on inherited pipes.
 * Start tree termination before EOF can cause the parent to exit, then close
 * input. Cleanup retains its own lifetime after the backend has settled.
 */
export function reapCliAfterProtocolTerminal(
  child: ChildProcessWithoutNullStreams,
  hardKillGraceMs = 10_000,
): void {
  // On Windows, spawning taskkill is not completion: keep stdin open until
  // it has traversed the tree, so EOF cannot make the parent disappear first.
  terminateCliTree(child, hardKillGraceMs, () => {
    try { child.stdin.end(); } catch { /* already closed */ }
  });
}

/**
 * Iterate over newline-delimited chunks. Buffers partial lines across
 * `data` events. Each yielded line excludes the terminating `\n` /
 * `\r\n`. Used by stream-json backends; ACP also uses NDJSON so the
 * helper is shared.
 */
export class LineSplitter {
  private buf = '';
  private dropping = false;
  // Protocol records keep their existing unbounded contract. Diagnostics opt
  // into a finite limit; an oversized record is explicit, never a silent cut.
  constructor(private readonly maxLineChars = Infinity) {}

  /** Scan only incoming bytes, retaining at most the selected line budget. */
  push(chunk: string, onLine: (line: string) => void): void {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline < 0 ? chunk.length : newline;
      if (!this.dropping) {
        if (this.buf.length + end - start > this.maxLineChars) {
          this.buf = '';
          this.dropping = true;
          onLine('CLI diagnostic line exceeded the supported size.');
        } else this.buf += chunk.slice(start, end);
      }
      if (newline < 0) break;
      if (!this.dropping) {
        const line = this.buf.endsWith('\r') ? this.buf.slice(0, -1) : this.buf;
        this.buf = '';
        onLine(line);
      }
      this.dropping = false;
      start = newline + 1;
    }
  }
  /** Flush a final record before the backend publishes its terminal event. */
  flush(onLine: (line: string) => void): void {
    const line = this.buf;
    this.buf = '';
    if (line) onLine(line);
  }
}

/** Normalize a free-form log level string to our 4-tier scale. CLIs
 *  use various conventions (`debug` / `DEBUG` / `verbose` / `warning`
 *  / `err` / numeric); unknown values fold to `info`. Shared by every
 *  backend's `log`-event emit site so the renderer can rely on the
 *  4-value enum. */
export function levelOrInfo(raw: unknown): 'debug' | 'info' | 'warn' | 'error' {
  if (typeof raw !== 'string') return 'info';
  const s = raw.toLowerCase();
  if (s === 'debug' || s === 'trace' || s === 'verbose') return 'debug';
  if (s === 'warn' || s === 'warning') return 'warn';
  if (s === 'error' || s === 'err' || s === 'fatal') return 'error';
  return 'info';
}

export type CliTimeoutKind = AgentTimeoutKind | 'session_start' | 'request_ack';
const CLI_STARTUP_TIMEOUT_MS = 60_000;

/** One bounded, content-free snapshot of the control calls preceding a task. */
export function createCliStartupTrace<Stage extends string>(initialStage: Stage) {
  let stage = initialStage;
  let stageStarted = performance.now();
  const elapsedMs: Partial<Record<Stage, number>> = {};
  return {
    enter(nextStage: Stage) {
      const now = performance.now();
      if (nextStage !== stage) elapsedMs[stage] = Math.round(now - stageStarted);
      stage = nextStage;
      stageStarted = now;
    },
    snapshot() {
      return {
        startupStage: stage,
        startupElapsedMs: { ...elapsedMs, [stage]: Math.round(performance.now() - stageStarted) },
      };
    },
  };
}

/** Give protocol startup one short budget, without preempting a tighter task deadline. */
export function armCliStartupTimeout(
  opts: Pick<BackendRunOptions, 'timeoutMs' | 'deadlineAt'>,
  expire: () => void,
  overrideMs?: number,
): ReturnType<typeof setTimeout> | undefined {
  const timeoutMs = overrideMs && Number.isFinite(overrideMs) && overrideMs > 0 ? overrideMs : CLI_STARTUP_TIMEOUT_MS;
  const startedAt = Date.now();
  const deadline = Math.min(opts.deadlineAt ?? Infinity, startedAt + opts.timeoutMs);
  if (startedAt + timeoutMs >= deadline) return undefined;
  const timer = setTimeout(() => {
    if (Date.now() < deadline) expire();
  }, timeoutMs);
  timer.unref?.();
  return timer;
}

/**
 * Activity-aware kill watchdog shared by every backend. Two independent
 * limits, polled on a coarse interval:
 *
 *   - `timeoutMs` — hard wall-clock cap. Zombie insurance; generous by
 *     design. It used to double as the hang detector at 20 min, which
 *     killed healthy long dispatches mid-work (a 20-min claude turn with
 *     80 tool events died at exactly 1200000 ms — run 1dffe7c48d18).
 *   - `idleKillMs` + `lastEventAt` — fires only when the CLI emitted NO
 *     events for the whole window. This is the actual hang detector.
 *     Long quiet tool calls are real (observed ~10 min for a model
 *     download), so callers keep this comfortably above them.
 *
 * On fire: SIGTERM, then SIGKILL after 10 s. The backend's close handler
 * reads `fired()` to map the exit to `done({status:'timeout'})`, and
 * `reason()` for the error text — worded inside the `isTransientError`
 * timeout family so plan-step retry can resume the session.
 */
export function armKillWatchdog(
  child: ChildProcessWithoutNullStreams,
  opts: { timeoutMs: number; deadlineAt?: number; idleKillMs?: number; lastEventAt?: () => number; terminate?: () => void },
): { fired: () => 'wall' | 'idle' | null; reason: () => string; disarm: () => void } {
  const startedAt = Date.now();
  const deadlineAt = Math.min(opts.deadlineAt ?? Infinity, startedAt + opts.timeoutMs);
  const idleKillMs = opts.idleKillMs && opts.idleKillMs > 0 && opts.lastEventAt
    ? opts.idleKillMs
    : 0;
  let firedKind: 'wall' | 'idle' | null = null;
  let firedIdleMs = 0;

  const kill = () => {
    if (opts.terminate) {
      try { opts.terminate(); return; }
      catch { /* Native cancellation failed; retain forceful tree cleanup. */ }
    }
    terminateCliTree(child, 10_000);
  };

  // Poll instead of one-shot timers so the idle window slides with
  // activity. Coarse 5 s tick in production; sub-second limits (tests)
  // divide down so they still fire promptly.
  const minLimit = idleKillMs ? Math.min(opts.timeoutMs, idleKillMs) : opts.timeoutMs;
  const tickMs = Math.max(25, Math.min(5_000, Math.floor(minLimit / 4)));
  const ticker = setInterval(() => {
    const now = Date.now();
    if (now >= deadlineAt) {
      firedKind = 'wall';
    } else if (idleKillMs) {
      const idleFor = now - opts.lastEventAt!();
      if (idleFor >= idleKillMs) {
        firedKind = 'idle';
        firedIdleMs = idleFor;
      }
    }
    if (firedKind) {
      clearInterval(ticker);
      kill();
    }
  }, tickMs);
  if (typeof ticker.unref === 'function') ticker.unref();

  return {
    fired: () => firedKind,
    reason: () => (
      firedKind === 'idle'
        ? `timed out: no activity for ${firedIdleMs}ms (idle cap ${idleKillMs}ms)`
        : `timed out: exceeded ${Math.max(0, deadlineAt - startedAt)}ms wall-clock cap`
    ),
    disarm: () => clearInterval(ticker),
  };
}

/**
 * Wire abort + grace-kill behavior. Returns a cleanup function the
 * caller must invoke after the child exits to detach listeners.
 */
export function bindAbort(child: ChildProcessWithoutNullStreams, signal: AbortSignal, graceMs = 10_000): () => void {
  const onAbort = () => terminateCliTree(child, graceMs);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  // Detach future aborts only. Once cancellation starts, backend settlement
  // must not withdraw the cleanup of its still-running descendants.
  return () => signal.removeEventListener('abort', onAbort);
}
