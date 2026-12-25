import { randomUUID } from "node:crypto";
import { createProcessOutputDecoder, type SandboxExecutor, type SandboxResult } from "../sandbox/executor.js";
import { discardStreamedToolOutput } from "../sandbox/output-capture.js";
import type { ToolContext, ToolResult, ToolReadContinuation } from "./base.js";
import { isProgrammaticToolCallContext } from "./run-program.js";

const OUTPUT_CHARS = 1_000_000;
export const PROCESS_INPUT_MAX_CHARS = 64_000;
const RETENTION_MS = 60 * 60_000;
// Main reaches this leaf module through both tsx/cjs and the ESM hook, which gives
// separate module instances. Every instance must see the same running commands.
const SESSIONS_KEY = Symbol.for("orkas.core_agent.command_sessions");
const sessions: Map<string, CommandSession> = ((globalThis as any)[SESSIONS_KEY] ??= new Map<string, CommandSession>());

type CommandSession = {
  id: string;
  owner: string;
  chunks: string[];
  start: number;
  end: number;
  waiters: Set<() => void>;
  control?: { pid?: number; write(chars: string): void; stop(): void; kill(): void };
  stopRequested: boolean;
  stoppedByRequest: boolean;
  result?: ToolResult;
  completion: Promise<void>;
  delivered: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

export function managedCommandsEnabled(ctx: ToolContext): boolean {
  return ctx.state.commandSessionEnabled === true && !isProgrammaticToolCallContext(ctx);
}

export function commandSessionWait(value: unknown, waitFor: unknown = "output"): number | null {
  if (waitFor !== "output" && waitFor !== "exit") return null;
  if (value === undefined) return 10_000;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  // Out-of-range integers use the omitted-value default, not a clamped wait.
  return value >= 0 && value <= (waitFor === "exit" ? 600_000 : 30_000) ? value : 10_000;
}

/** Keep a bounded explicit wait visible through the existing progress channel.
 * The heartbeat declares only this wait's budget, never a renewed process deadline. */
export async function withCommandWaitProgress(ctx: ToolContext, ms: number, waitForExit: () => Promise<void>): Promise<void> {
  if (!ctx.emitProgress || !ms || ctx.signal?.aborted) return waitForExit();
  const startedAt = Date.now();
  const progress = () => ctx.emitProgress?.({
    phase: "running", message: "Waiting for command completion",
    data: { elapsedMs: Math.max(0, Date.now() - startedAt), timeoutMs: ms, heartbeat: true },
  });
  progress();
  const heartbeat = setInterval(progress, 60_000);
  heartbeat.unref();
  try { await waitForExit(); }
  finally { clearInterval(heartbeat); }
}

export function runningCommandSessionIds(owner: string): string[] {
  const ids: string[] = [];
  for (const session of sessions.values()) if (session.owner === owner && !session.result) ids.push(session.id);
  return ids;
}

export function runningCommandSessions(owner: string): number {
  return runningCommandSessionIds(owner).length;
}

function owner(ctx: ToolContext): string {
  return typeof ctx.state.processSessionOwner === "string" ? ctx.state.processSessionOwner : "";
}

function fullyDelivered(session: CommandSession): boolean {
  return session.delivered && session.result?.streamedOutput?.adoption?.persisted !== false;
}

function release(session: CommandSession): void {
  clearTimeout(session.timer);
  if (!fullyDelivered(session)) discardStreamedToolOutput(session.result?.streamedOutput);
  sessions.delete(session.id);
}

function notify(session: CommandSession): void {
  for (const wake of [...session.waiters]) wake();
}

function append(session: CommandSession, text: string): void {
  if (!text) return;
  session.chunks.push(text);
  session.end += text.length;
  let excess = Math.max(0, session.end - session.start - OUTPUT_CHARS);
  session.start += excess;
  let discarded = 0;
  while (excess > 0) {
    const chunk = session.chunks[discarded];
    if (chunk.length <= excess) { excess -= chunk.length; discarded++; }
    else { session.chunks[discarded] = chunk.slice(excess); excess = 0; }
  }
  if (discarded) session.chunks = session.chunks.slice(discarded);
  // Keep tiny-write metadata bounded without copying the full 1M-character
  // window for every ordinary 64KiB pipe chunk.
  if (session.chunks.length > 2048) session.chunks = [session.chunks.join("")];
  notify(session);
}

function readOutput(session: CommandSession, cursor: number, maxChars: number): string {
  let skip = cursor - session.start;
  let remaining = maxChars;
  const parts: string[] = [];
  for (const chunk of session.chunks) {
    if (skip >= chunk.length) { skip -= chunk.length; continue; }
    const part = chunk.slice(skip, skip + remaining);
    parts.push(part);
    remaining -= part.length;
    skip = 0;
    if (!remaining) break;
  }
  return parts.join("");
}

async function wait(session: CommandSession, ms: number, ready: () => boolean, signal?: AbortSignal): Promise<void> {
  if (!ms || ready() || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      session.waiters.delete(changed);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const changed = () => { if (ready()) finish(); };
    const timer = setTimeout(finish, ms);
    session.waiters.add(changed);
    signal?.addEventListener("abort", finish, { once: true });
    changed();
  });
}

function readRange(session: CommandSession, input: Record<string, unknown>) {
  const requested = typeof input.cursor === "number" && Number.isFinite(input.cursor)
    ? Math.max(0, Math.trunc(input.cursor)) : session.start;
  const cursor = Math.max(session.start, Math.min(session.end, requested));
  const maxChars = typeof input.max_chars === "number" && input.max_chars > 0
    ? Math.max(1, Math.min(64_000, Math.trunc(input.max_chars))) : 32_000;
  return { requested, cursor, maxChars };
}

/** Pure inspection of the same bounded range the next receipt will deliver. */
export function inspectCommandRead(input: Record<string, unknown>, ctx: ToolContext): ToolReadContinuation | undefined {
  const session = sessions.get(String(input.session_id ?? ""));
  if (!session || session.owner !== owner(ctx)) return undefined;
  const { cursor, maxChars } = readRange(session, input);
  const end = Math.min(session.end, cursor + maxChars);
  return {
    version: JSON.stringify([session.id, cursor, end, !!session.result]),
    waiting: !ctx.signal?.aborted && !session.result && (input.wait_for === "exit" || cursor === session.end)
      && (commandSessionWait(input.yield_time_ms, input.wait_for) ?? 0) > 0,
  };
}

function receipt(session: CommandSession, input: Record<string, unknown>, acknowledgeSpoolAdoption = false): ToolResult {
  const { requested, cursor, maxChars } = readRange(session, input);
  const output = readOutput(session, cursor, maxChars);
  const result = session.result;
  const execution = result?.observations?.execution;
  const status = !result ? "running" : execution?.status === "succeeded" ? "exited"
    : execution?.status === "aborted" || execution?.status === "timed_out" ? "stopped" : "error";
  const firstDelivery = !!result && !session.delivered;
  const streamedOutput = result?.streamedOutput;
  // The runner records terminal observations even when output persistence
  // fails. Keep the spool retryable without issuing those observations twice.
  if (firstDelivery && streamedOutput && acknowledgeSpoolAdoption) streamedOutput.adoption = { persisted: false };
  const sendSpool = streamedOutput && (firstDelivery || streamedOutput.adoption?.persisted === false);
  // A successful stop is distinct from the command's aborted execution.
  // Reads still report that execution; genuine failures keep their error flag.
  const intentionalStop = input.action === "stop" && session.stoppedByRequest && execution?.status === "aborted";
  if (result) session.delivered = true;
  return {
    content: JSON.stringify({
      session_id: session.id, status, evidence_scope: "command_session",
      ...(execution ? { exit_code: execution.exitCode, execution_status: execution.status } : {}),
      output, cursor, next_cursor: cursor + output.length,
      output_start: session.start, output_end: session.end,
      truncated_before_cursor: requested < session.start, has_more: cursor + output.length < session.end,
      ...(result && !execution ? { error: result.content } : {}),
      ...(execution ? { stdout_bytes: execution.stdout.bytes, stderr_bytes: execution.stderr.bytes } : {}),
    }),
    ...(result?.isError && !intentionalStop ? { isError: true } : {}),
    ...(firstDelivery && result?.observations ? { observations: result.observations } : {}),
    ...(sendSpool ? { streamedOutput } : {}),
  };
}

/** One sandbox execution, retained after the first bounded wait. The host's
 * terminal callback runs even when the command exits between tool calls. */
export async function startCommandSession(
  sandbox: SandboxExecutor,
  command: string,
  ctx: ToolContext,
  waitMs: number,
  format: (result: SandboxResult) => Promise<ToolResult>,
): Promise<ToolResult> {
  const session: CommandSession = {
    id: randomUUID(), owner: owner(ctx), chunks: [], start: 0, end: 0,
    waiters: new Set(), completion: Promise.resolve(), delivered: false,
    stopRequested: false, stoppedByRequest: false,
  };
  sessions.set(session.id, session);
  const decoders = { stdout: createProcessOutputDecoder(), stderr: createProcessOutputDecoder() };
  const terminal = ctx.state.commandSessionTerminal as ((result: ToolResult) => Promise<ToolResult>) | undefined;
  const callSignal = ctx.signal;
  const runSignal = ctx.state.commandSessionSignal instanceof AbortSignal ? ctx.state.commandSessionSignal : undefined;
  session.completion = sandbox.execute(command, {
    onStart: (control) => {
      session.control = control;
      if (session.stopRequested) control.stop();
    },
    onOutput: (bytes, stream, env) => append(session, decoders[stream].write(bytes, env)),
  }).then(async (raw) => {
    // Pin attribution at execution completion, before asynchronous formatting
    // or host file delivery. An overlapping original cancellation wins.
    const stoppedByRequest = session.stopRequested && raw.aborted === true
      && !raw.startFailed && !raw.timedOut && !raw.outputLimitExceeded
      && (raw.exitCode === null || raw.exitCode === 0 || raw.rootTerminationConfirmed === true)
      && !callSignal?.aborted && !runSignal?.aborted;
    append(session, decoders.stdout.end() + decoders.stderr.end());
    let result = await format(raw);
    if (terminal) result = await terminal(result);
    session.stoppedByRequest = stoppedByRequest;
    session.result = result;
  }).catch(() => {
    session.control?.stop();
    session.result = { content: "E_PROCESS_RESULT: command result processing failed; do not replay the command.", isError: true };
  }).finally(() => {
    notify(session);
    session.timer = setTimeout(() => release(session), RETENTION_MS);
    session.timer.unref();
    // Bound retained terminal records as well as each output buffer. Records
    // already delivered go first: their full output was handed off once, while
    // an unread result would be lost and could make the model rerun a command.
    const finished = [...sessions.values()].filter((entry) => entry.result);
    const excess = finished.length - 32;
    if (excess > 0) {
      const evictable = [...finished.filter(fullyDelivered), ...finished.filter((entry) => !fullyDelivered(entry))];
      for (const old of evictable.slice(0, excess)) release(old);
    }
  });
  await wait(session, waitMs, () => !!session.result, ctx.signal);
  if (session.result) {
    session.delivered = true;
    release(session);
    return session.result;
  }
  return receipt(session, { cursor: 0 });
}

/** Undefined means the id belongs to the legacy session implementation. */
export async function continueCommandSession(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult | undefined> {
  const session = sessions.get(String(input.session_id ?? ""));
  if (!session) return undefined;
  if (session.owner !== owner(ctx)) return { content: "E_PROCESS_SESSION_NOT_FOUND: process session not found", isError: true };
  const action = input.action;
  if (action === "read") {
    const ms = commandSessionWait(input.yield_time_ms, input.wait_for);
    if (ms === null) return { content: "E_BAD_INPUT: yield_time_ms must be an integer; wait_for must be output or exit", isError: true };
    const cursor = typeof input.cursor === "number" && Number.isFinite(input.cursor)
      ? Math.max(session.start, Math.min(session.end, input.cursor)) : session.start;
    const untilExit = input.wait_for === "exit";
    const pending = () => wait(session, ms, () => !!session.result || (!untilExit && session.end > cursor), ctx.signal);
    if (untilExit && !session.result) await withCommandWaitProgress(ctx, ms, pending);
    else await pending();
  } else if (action === "write") {
    if (session.result || !session.control) return { content: "E_PROCESS_NOT_RUNNING: process session is not running", isError: true };
    if (typeof input.chars !== "string" || input.chars.length > PROCESS_INPUT_MAX_CHARS) {
      return { content: `E_BAD_INPUT: chars must be a string of at most ${PROCESS_INPUT_MAX_CHARS} UTF-16 code units`, isError: true };
    }
    try { session.control.write(input.chars + (input.add_newline === true ? "\n" : "")); }
    catch { return { content: "E_PROCESS_WRITE: process stdin is closed", isError: true }; }
    return { content: JSON.stringify({ session_id: session.id, status: "running", written_chars: input.chars.length }) };
  } else if (action === "stop") {
    if (!session.result) {
      if (session.control) { session.stopRequested = true; session.control.stop(); }
      await session.completion;
    }
  }
  return receipt(session, input, ctx.state.acknowledgeCommandSpoolAdoption === true);
}

export interface HostExitCommand {
  pid(): number | undefined;
  settled: Promise<unknown>;
  kill(): void;
}

/** Host exit only: request a stop for every running command and hand back what the
 * caller needs to confirm or escalate it. Finished records keep their results. */
export function stopCommandSessionsForHostExit(): HostExitCommand[] {
  const running = [...sessions.values()].filter((session) => !session.result);
  for (const session of running) {
    session.stopRequested = true;
    session.control?.stop();
  }
  return running.map((session) => ({
    pid: () => session.control?.pid,
    settled: session.completion,
    kill: () => session.control?.kill(),
  }));
}

export async function resetCommandSessionsForTest(): Promise<void> {
  const all = [...sessions.values()];
  for (const session of all) session.control?.stop();
  await Promise.all(all.map((session) => session.completion));
  for (const session of all) release(session);
}
