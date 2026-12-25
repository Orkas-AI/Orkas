/**
 * Pipe-backed interactive CLI sessions.
 *
 * This is for CLIs that need a short-lived stdin/stdout conversation during
 * an agent run: OAuth device/browser-code prompts, yes/no confirmations,
 * one-time setup commands, etc. It is intentionally not a full PTY yet; TUI
 * programs can be upgraded later with node-pty without changing the tool/UI
 * contract.
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  buildSandboxEnv,
  buildShellInvocation,
  decodeProcessOutput,
  defaultShellForPlatform,
  killProcessTree,
} from '../../../core-agent/src/sandbox/executor';
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import { registerUserSwitchHook } from '../../features/user-switch-hooks';

const log = createLogger('interactive-cli');

const OUTPUT_MAX_CHARS = 64 * 1024;
const COMMAND_PREVIEW_MAX = 800;
const PURPOSE_MAX = 120;
const DEFAULT_MAX_LIFETIME_MS = 30 * 60 * 1000;
const USER_ACTION_MIN_REMAINING_MS = 10 * 60 * 1000;
const MIN_MAX_LIFETIME_MS = USER_ACTION_MIN_REMAINING_MS;
const HARD_MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;
const EXITED_SESSION_KEEP_MS = 10 * 60 * 1000;
const INPUT_MAX_CHARS = 64 * 1024;
const PANEL_STATE_REPLY_MS = 250;
const PROMPT_TAIL_CHARS = 1200;
const DIAGNOSTIC_LIMIT = 32;
const DIAGNOSTIC_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EPIPE', 'EINVAL', 'EIO',
  'EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN', 'ENOSPC', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END']);

function diagnosticErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && DIAGNOSTIC_ERROR_CODES.has(code) ? code : 'unknown';
}

let rejectedDiagnosticWindow = 0;
let rejectedDiagnosticCount = 0;
/** Local diagnostics only. Never pass command text, identifiers or error messages. */
export function recordInteractiveCliStartRejection(
  code: 'invalid_command' | 'invalid_fields' | 'invalid_selector' | 'session_busy' | 'policy_rejected' | 'workspace_rejected' | 'spawn_failed',
): void {
  const now = Date.now();
  if (now - rejectedDiagnosticWindow >= 60_000) { rejectedDiagnosticWindow = now; rejectedDiagnosticCount = 0; }
  if (rejectedDiagnosticCount++ >= DIAGNOSTIC_LIMIT) return;
  log.warn('interactive CLI diagnostic', { version: 1, diagnostic_ref: crypto.randomUUID(),
    platform: process.platform, phase: 'start_rejected', session_created: false, process_started: false, error_code: code });
}

export type InteractiveCliStatus = 'running' | 'exited' | 'error' | 'closed';
export type InteractiveCliPanelState = 'available' | 'input_unavailable' | 'not_displayed' | 'unknown';
export type InteractiveCliStream = 'stdout' | 'stderr';
export type InteractiveCliPromptKind = 'auth_code' | 'secret' | 'confirm' | 'generic';
/** Host-owned UI capability. Unclassified processes have no interactive presentation. */
type InteractiveCliPresentation = 'agent_terminal' | 'browser_auth' | 'connector_input';

export interface InteractiveCliSessionView {
  session_id: string;
  purpose?: string;
  command: string;
  cwd: string;
  status: InteractiveCliStatus;
  created_at: string;
  updated_at: string;
  exit_code?: number | null;
  signal?: NodeJS.Signals | string | null;
  error?: string;
  output: string;
  urls: string[];
  prompt_kind?: InteractiveCliPromptKind;
  sensitive_hint?: boolean;
}

export interface StartInteractiveCliSessionOpts {
  uid: string;
  cid?: string;
  agentId?: string;
  agentName?: string;
  purpose?: string;
  /** Executable path or shell command. When `args` is present this is spawned directly without
   *  a shell, which is the required path for app-owned connector authorization helpers. */
  command: string;
  args?: string[];
  /** Only the Agent tool factory grants agent_terminal; never read from model arguments or output. */
  presentation?: InteractiveCliPresentation;
  cwd: string;
  sandboxEnv?: Record<string, string>;
  maxLifetimeMs?: number;
}

interface Session {
  diagnostic: { ref: string; startedAt: number; records: number; omitted: number;
    processStarted: boolean; panel?: InteractiveCliPanelState; inputAttempts: number; inputFailures: number; errorCode?: string };
  id: string;
  uid: string;
  cid: string;
  agentId: string;
  agentName: string;
  purpose: string;
  presentation?: InteractiveCliPresentation;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  child: ChildProcessWithoutNullStreams;
  status: InteractiveCliStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | string | null;
  error?: string;
  output: string;
  urls: string[];
  sensitiveInputs: string[];
  promptKind?: InteractiveCliPromptKind;
  promptOutputOffset: number;
  panelProbe?: {
    id: string;
    pending: Promise<InteractiveCliPanelState>;
    observed: 'unknown' | 'not_displayed' | 'input_unavailable';
    finish: (state: InteractiveCliPanelState) => void;
  };
  sensitiveHint?: boolean;
  lifetimeTimer: NodeJS.Timeout;
  cleanupTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  terminationPending?: boolean;
}

const _sessions = new Map<string, Session>();

function recordDiagnostic(s: Session,
  phase: 'created' | 'spawned' | 'waiting_input' | 'panel' | 'input_rejected' | 'input_queued' | 'input_written' | 'input_failed' | 'terminal' | 'process_closed',
  closedExitCode?: number | null,
): void {
  const d = s.diagnostic;
  // Reserve terminal evidence even when a noisy command exhausts its transition budget.
  if (phase !== 'terminal' && phase !== 'process_closed' && d.records >= DIAGNOSTIC_LIMIT) { d.omitted++; return; }
  d.records++;
  const fields = { version: 1, diagnostic_ref: d.ref, platform: process.platform, phase,
    elapsed_ms: Math.min(HARD_MAX_LIFETIME_MS, Math.max(0, Math.round(performance.now() - d.startedAt))),
    session_created: true, process_started: d.processStarted, status: s.status,
    waiting_input: s.status === 'running' && !!s.promptKind, termination_pending: !!s.terminationPending,
    panel_state: d.panel ?? 'unknown', exit_code: phase === 'process_closed' ? closedExitCode ?? null : s.exitCode ?? null,
    input_attempts: d.inputAttempts, input_failures: d.inputFailures,
    error_code: d.errorCode ?? null, omitted_records: d.omitted };
  if (phase === 'input_failed' || phase === 'input_rejected' || (phase === 'terminal' && s.status === 'error')) {
    log.warn('interactive CLI diagnostic', fields);
  } else log.info('interactive CLI diagnostic', fields);
}

let _broadcastOverride: ((channel: string, payload: unknown) => void) | null = null;
export function _setInteractiveCliBroadcastForTest(fn: ((channel: string, payload: unknown) => void) | null): void {
  _broadcastOverride = fn;
}

export function _resetInteractiveCliSessionsForTest(): void {
  for (const s of _sessions.values()) {
    s.panelProbe?.finish('unknown');
    killInteractiveProcessTree(s.child, 'SIGKILL');
    clearTimers(s);
  }
  _sessions.clear();
  rejectedDiagnosticWindow = 0;
  rejectedDiagnosticCount = 0;
  _broadcastOverride = null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function boundedLifetimeMs(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_LIFETIME_MS;
  return Math.max(MIN_MAX_LIFETIME_MS, Math.min(HARD_MAX_LIFETIME_MS, Math.round(n)));
}

function commandPreview(command: string): string {
  const s = String(command || '');
  if (s.length <= COMMAND_PREVIEW_MAX) return s;
  return `${s.slice(0, COMMAND_PREVIEW_MAX)}...`;
}

function purposePreview(purpose: unknown): string {
  const s = String(purpose || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length <= PURPOSE_MAX) return s;
  return `${s.slice(0, PURPOSE_MAX)}...`;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactOutput(input: string, sensitiveValues: readonly string[] = []): string {
  let out = String(input || '');
  for (const value of sensitiveValues) {
    if (!value || value.length < 2) continue;
    out = out.replace(new RegExp(escapeRegExp(value), 'g'), '[redacted]');
  }
  out = out.replace(/([?&#](?:code|access_token|refresh_token|id_token|token|client_secret)=)[^&\s"'<>]+/gi, '$1[redacted]');
  out = out.replace(/\b((?:access|refresh|id)[_-]?token\s*[:=]\s*)[^\s"'<>]+/gi, '$1[redacted]');
  out = out.replace(/\b((?:client_secret|api[_-]?key|authorization|password|passwd)\s*[:=]\s*)[^\s"'<>]+/gi, '$1[redacted]');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[redacted]');
  return out;
}

function safeUrlForUser(raw: string): string | null {
  let s = String(raw || '').trim();
  while (/[),.;\]]$/.test(s)) s = s.slice(0, -1);
  if (!/^https?:\/\//i.test(s)) return null;
  if (/[?&#](?:code|access_token|refresh_token|id_token|token|client_secret)=/i.test(s)) return null;
  return s;
}

function detectUrls(text: string): string[] {
  const out: string[] = [];
  const re = /https?:\/\/[^\s<>"']+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const url = safeUrlForUser(m[0]);
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
}

function detectPrompt(text: string): { kind: InteractiveCliPromptKind; sensitive: boolean } | null {
  const tail = String(text || '').slice(-PROMPT_TAIL_CHARS);
  if (!tail.trim()) return null;
  if (
    /\b(?:enter|paste|input|provide|type)\b.{0,60}\b(?:verification|authorization|auth|device)\s+code\b/i.test(tail)
    || /\b(?:verification|authorization|auth|device)\s+code\s*[:?]\s*$/i.test(tail)
  ) {
    return { kind: 'auth_code', sensitive: true };
  }
  if (
    /\b(?:enter|paste|input|provide|type)\b.{0,60}\b(?:password|passcode|client\s+secret|secret|token|api\s*key|private\s+key)\b/i.test(tail)
    || /\b(?:password|passcode|client\s+secret|secret|token|api\s*key|private\s+key)\s*[:?]\s*$/i.test(tail)
    || /\breading\b.{0,60}\b(?:password|passcode|client\s+secret|secret|token|api\s*key|private\s+key)\b.{0,30}\bfrom\s+stdin\b/i.test(tail)
  ) {
    return { kind: 'secret', sensitive: true };
  }
  if (/(press\s+enter|hit\s+enter|continue\?|continue\s+\[|y\/n|yes\/no|\[y\/n\])/i.test(tail)) {
    return { kind: 'confirm', sensitive: false };
  }
  if (/([?:]\s*)$/.test(tail)) return { kind: 'generic', sensitive: false };
  return null;
}

function broadcast(s: Session, payload: Record<string, unknown>): boolean {
  const scopedPayload = {
    ...payload,
    ...(s.presentation ? { presentation: s.presentation } : {}),
    user_id: s.uid,
    conversation_id: s.cid,
  };
  if (_broadcastOverride) {
    _broadcastOverride('interactive-cli:event', scopedPayload);
    return true;
  }
  try {
    // Lazy lookup avoids a static model -> ipc import cycle.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const ipc = require('../../ipc') as { broadcastToRenderer?: (channel: string, payload: unknown) => boolean };
    return ipc.broadcastToRenderer?.('interactive-cli:event', scopedPayload) === true;
  } catch { return false; /* headless tests / early boot: session still works via tools */ }
}

function touch(s: Session): void {
  s.updatedAt = Date.now();
}

function installLifetimeTimer(s: Session, delayMs: number, message: string): void {
  s.lifetimeTimer = setTimeout(() => {
    appendOutput(s, 'stderr', message);
    killSession(s);
    finishSession(s, 'closed', { signal: 'timeout' });
  }, delayMs);
  if (typeof s.lifetimeTimer.unref === 'function') s.lifetimeTimer.unref();
}

function ensureUserActionLifetime(s: Session): void {
  if (s.status !== 'running') return;
  const now = Date.now();
  const target = Math.min(s.createdAt + HARD_MAX_LIFETIME_MS, now + USER_ACTION_MIN_REMAINING_MS);
  if (target <= s.expiresAt + 1000) return;
  clearTimeout(s.lifetimeTimer);
  s.expiresAt = target;
  installLifetimeTimer(
    s,
    Math.max(1, target - now),
    `\n[Orkas] Interactive CLI session timed out after waiting ${USER_ACTION_MIN_REMAINING_MS}ms for user action.\n`,
  );
}

function appendOutput(s: Session, stream: InteractiveCliStream, raw: Buffer | string): void {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
  const decoded = decodeProcessOutput(buf, process.platform, s.env);
  const text = redactOutput(decoded, s.sensitiveInputs);
  if (!text) return;
  s.output += text;
  const overflow = s.output.length - OUTPUT_MAX_CHARS;
  if (overflow > 0) {
    s.output = s.output.slice(overflow);
    s.promptOutputOffset = Math.max(0, s.promptOutputOffset - overflow);
  }
  let detectedUrl = false;
  for (const url of detectUrls(decoded)) {
    detectedUrl = true;
    if (!s.urls.includes(url)) s.urls.push(url);
    if (s.urls.length > 12) s.urls.shift();
  }
  const prompt = detectPrompt(decoded)
    || detectPrompt(s.output.slice(Math.max(s.promptOutputOffset, s.output.length - PROMPT_TAIL_CHARS)));
  if (prompt) {
    const changed = s.promptKind !== prompt.kind;
    s.promptKind = prompt.kind;
    s.sensitiveHint = prompt.sensitive;
    if (changed) recordDiagnostic(s, 'waiting_input');
  }
  if (
    prompt
    || detectedUrl
    || /browser has been opened|opened to visit|complete the sign-in prompts|accounts\.google\.com\/o\/oauth2|redirect_uri=http/i.test(decoded)
  ) {
    ensureUserActionLifetime(s);
  }
  touch(s);
  broadcast(s, {
    type: 'output',
    session_id: s.id,
    stream,
    text,
    urls: s.urls,
    prompt_kind: s.promptKind,
    sensitive_hint: !!s.sensitiveHint,
    status: s.status,
  });
  if (prompt) {
    broadcast(s, {
      type: 'waiting_input',
      session_id: s.id,
      prompt_kind: prompt.kind,
      sensitive_hint: prompt.sensitive,
      urls: s.urls,
      status: s.status,
    });
  }
}

function clearTimers(s: Session): void {
  clearTimeout(s.lifetimeTimer);
  if (s.cleanupTimer) clearTimeout(s.cleanupTimer);
  if (s.killTimer) clearTimeout(s.killTimer);
}

function scheduleCleanup(s: Session): void {
  if (s.terminationPending) return;
  if (s.cleanupTimer) clearTimeout(s.cleanupTimer);
  s.cleanupTimer = setTimeout(() => {
    const current = _sessions.get(s.id);
    if (current === s && current.status !== 'running') {
      clearTimers(current);
      _sessions.delete(current.id);
    }
  }, EXITED_SESSION_KEEP_MS);
  if (typeof s.cleanupTimer.unref === 'function') s.cleanupTimer.unref();
}

function finishSession(
  s: Session,
  status: InteractiveCliStatus,
  patch: { exitCode?: number | null; signal?: NodeJS.Signals | string | null; error?: string } = {},
): void {
  if (s.status !== 'running') return;
  s.status = status;
  s.panelProbe?.finish('unknown');
  if ('exitCode' in patch) s.exitCode = patch.exitCode;
  if ('signal' in patch) s.signal = patch.signal;
  if (patch.error) s.error = patch.error;
  recordDiagnostic(s, 'terminal');
  touch(s);
  clearTimeout(s.lifetimeTimer);
  scheduleCleanup(s);
  broadcast(s, {
    type: status,
    session_id: s.id,
    status: s.status,
    exit_code: s.exitCode ?? null,
    signal: s.signal ?? null,
    error: s.error,
    urls: s.urls,
  });
}

function killSession(s: Session, signal: NodeJS.Signals = 'SIGTERM'): void {
  // Closing the panel revokes stdin immediately. Keep ownership of the child
  // and its fallback timer until the subprocess actually closes.
  s.terminationPending = true;
  killInteractiveProcessTree(s.child, signal);
  if (s.killTimer) clearTimeout(s.killTimer);
  s.killTimer = setTimeout(() => {
    killInteractiveProcessTree(s.child, 'SIGKILL');
  }, 5000);
  if (typeof s.killTimer.unref === 'function') s.killTimer.unref();
}

function killInteractiveProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== 'win32' || !child.pid) {
    try { killProcessTree(child, signal); } catch { /* best effort */ }
    return;
  }
  if (child.exitCode != null || child.signalCode != null) return;
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  try {
    const result = spawnSync(
      path.win32.join(windowsRoot, 'System32', 'taskkill.exe'),
      ['/pid', String(child.pid), '/t', '/f'],
      { stdio: 'ignore', windowsHide: true },
    );
    if (!result.error && result.status === 0) return;
  } catch { /* fall through to the direct child */ }
  try { child.kill(signal); } catch { /* process may already be dead */ }
}

function findOwnSession(uid: string, id: string): Session | undefined {
  const session = _sessions.get(id);
  return session?.uid === String(uid || '') ? session : undefined;
}

function assertOwnSession(uid: string, sessionId: string): Session {
  const id = String(sessionId || '').trim();
  if (!id) throw new Error('missing session_id');
  const s = findOwnSession(uid, id);
  if (!s) throw new Error('interactive CLI session not found');
  return s;
}

function viewOf(s: Session): InteractiveCliSessionView {
  return {
    session_id: s.id,
    ...(s.purpose ? { purpose: s.purpose } : {}),
    command: commandPreview(s.command),
    cwd: s.cwd,
    status: s.status,
    created_at: new Date(s.createdAt).toISOString(),
    updated_at: new Date(s.updatedAt).toISOString(),
    exit_code: s.exitCode ?? null,
    signal: s.signal ?? null,
    ...(s.error ? { error: s.error } : {}),
    output: s.output,
    urls: s.urls.slice(),
    ...(s.promptKind ? { prompt_kind: s.promptKind } : {}),
    ...(typeof s.sensitiveHint === 'boolean' ? { sensitive_hint: s.sensitiveHint } : {}),
  };
}

export function startInteractiveCliSession(opts: StartInteractiveCliSessionOpts): InteractiveCliSessionView {
  const command = String(opts.command || '').trim();
  if (!command) { recordInteractiveCliStartRejection('invalid_command'); throw new Error('missing command'); }
  const startedAt = performance.now();
  const directArgs = Array.isArray(opts.args) ? opts.args.map((arg) => String(arg)) : null;
  const displayCommand = directArgs
    ? [command, ...directArgs].map((part) => JSON.stringify(part)).join(' ')
    : command;
  const cwd = path.resolve(String(opts.cwd || process.cwd()));
  try { fs.mkdirSync(cwd, { recursive: true }); } catch { /* spawn will report */ }
  const env = buildSandboxEnv(opts.sandboxEnv ?? {});
  const invocation = directArgs
    ? { command, args: directArgs }
    : buildShellInvocation(
      process.platform === 'win32'
        ? defaultShellForPlatform()
        : (process.env.SHELL || defaultShellForPlatform()),
      command,
    );
  let child: ChildProcessWithoutNullStreams;
  try { child = spawn(invocation.command, invocation.args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams; }
  catch (error) { recordInteractiveCliStartRejection('spawn_failed'); throw error; }

  const id = crypto.randomUUID();
  const maxLifetimeMs = boundedLifetimeMs(opts.maxLifetimeMs);
  const now = Date.now();
  const session: Session = {
    diagnostic: { ref: crypto.randomUUID(), startedAt, records: 0, omitted: 0,
      processStarted: false, inputAttempts: 0, inputFailures: 0 },
    id,
    uid: String(opts.uid || ''),
    cid: String(opts.cid || ''),
    agentId: String(opts.agentId || ''),
    agentName: String(opts.agentName || ''),
    purpose: purposePreview(opts.purpose),
    // A terminal is a task-owned surface. Non-task callers cannot grant it just
    // by supplying an Agent label or presentation; command execution is unchanged.
    presentation: opts.presentation === 'agent_terminal'
      ? (typeof opts.cid === 'string' && opts.cid.trim() ? opts.presentation : undefined)
      : opts.presentation === 'browser_auth' || opts.presentation === 'connector_input' ? opts.presentation : undefined,
    command: displayCommand,
    cwd,
    env,
    child,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + maxLifetimeMs,
    output: '',
    promptOutputOffset: 0,
    urls: [],
    sensitiveInputs: [],
    lifetimeTimer: setTimeout(() => {}, maxLifetimeMs),
  };
  clearTimeout(session.lifetimeTimer);
  installLifetimeTimer(session, maxLifetimeMs, `\n[Orkas] Interactive CLI session timed out after ${maxLifetimeMs}ms.\n`);
  _sessions.set(id, session);
  recordDiagnostic(session, 'created');

  child.once('spawn', () => { session.diagnostic.processStarted = true; recordDiagnostic(session, 'spawned'); });
  child.stdout.on('data', (data: Buffer) => appendOutput(session, 'stdout', data));
  child.stderr.on('data', (data: Buffer) => appendOutput(session, 'stderr', data));
  child.stdin.on('error', (err) => {
    log.warn('interactive CLI stdin error', {
      session_id: maskId(session.id),
      user_id: maskId(session.uid),
      error: logErrorRef(err),
    });
  });
  child.on('error', (err) => {
    session.diagnostic.errorCode = diagnosticErrorCode(err);
    log.warn('interactive CLI start/runtime error', {
      session_id: maskId(session.id),
      user_id: maskId(session.uid),
      error: logErrorRef(err),
    });
    finishSession(session, 'error', { error: err.message });
  });
  child.on('close', (code, signal) => {
    if (session.terminationPending) {
      session.terminationPending = false;
      clearTimeout(session.killTimer);
      session.killTimer = undefined;
      recordDiagnostic(session, 'process_closed', code);
      scheduleCleanup(session);
      return;
    }
    finishSession(session, code === 0 ? 'exited' : 'error', {
      exitCode: code,
      signal: signal ?? null,
    });
  });

  broadcast(session, {
    type: 'started',
    session_id: id,
    ...(session.purpose ? { purpose: session.purpose } : {}),
    command: commandPreview(displayCommand),
    cwd,
    status: 'running',
    agent_name: session.agentName,
    created_at: nowIso(),
  });
  log.info('interactive CLI session started', {
    session_id: maskId(id),
    user_id: maskId(session.uid),
    cid: maskId(session.cid),
    agent_id: maskId(session.agentId),
    command_chars: displayCommand.length,
  });
  return viewOf(session);
}

/** Wait for an app-owned interactive flow without polling. The renderer continues receiving
 *  output/prompt events while this promise is pending. */
export function waitInteractiveCliSession(
  uid: string,
  sessionId: string,
): Promise<InteractiveCliSessionView> {
  const session = assertOwnSession(uid, sessionId);
  if (session.status !== 'running') return Promise.resolve(viewOf(session));
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      // The module's close/error listeners were registered before this waiter and have already
      // finalized status/output by the time the queued callback runs.
      setImmediate(() => resolve(viewOf(session)));
    };
    session.child.once('close', done);
    session.child.once('error', done);
  });
}

export function readInteractiveCliSession(uid: string, sessionId: string): InteractiveCliSessionView {
  return viewOf(assertOwnSession(uid, sessionId));
}

export function interactiveCliStartConflict(uid: string, sessionId: string): 'running' | 'closing' | undefined {
  const session = findOwnSession(uid, sessionId.trim());
  if (session?.terminationPending) return 'closing';
  return session?.status === 'running' ? 'running' : undefined;
}

export function listInteractiveCliSessions(uid: string): InteractiveCliSessionView[] {
  const owner = String(uid || '');
  return Array.from(_sessions.values())
    .filter((s) => s.uid === owner)
    .map(viewOf);
}

/** Renderer recovery uses host-owned scope, never a command label or model claim. */
export function listInteractiveCliPanelSnapshots(uid: string): Array<{
  session_id: string;
  user_id: string;
  conversation_id: string;
  presentation: 'agent_terminal';
  status: 'running';
  purpose: string;
  output: string;
  urls: string[];
  prompt_kind?: InteractiveCliPromptKind;
  sensitive_hint: boolean;
}> {
  return Array.from(_sessions.values())
    .filter(s => s.uid === uid && s.status === 'running' && !s.terminationPending
      && s.presentation === 'agent_terminal' && !!s.cid.trim())
    .map(s => ({
      session_id: s.id, user_id: s.uid, conversation_id: s.cid,
      presentation: 'agent_terminal', status: 'running', purpose: s.purpose,
      output: s.output, urls: s.urls.slice(),
      ...(s.promptKind ? { prompt_kind: s.promptKind } : {}),
      sensitive_hint: !!s.sensitiveHint,
    }));
}

/** Sample the current renderer view. A missed push must never leave a stale
 * visible state behind after a navigation or reload. */
export async function readInteractiveCliPanelState(
  uid: string, cid: string | undefined, sessionId: string,
): Promise<InteractiveCliPanelState> {
  const s = _sessions.get(sessionId);
  if (!s || !cid || s.uid !== uid || s.cid !== cid
    || s.status !== 'running' || s.presentation !== 'agent_terminal') return 'unknown';
  if (s.panelProbe) return s.panelProbe.pending;

  const id = crypto.randomUUID();
  let resolve!: (state: InteractiveCliPanelState) => void;
  const pending = new Promise<InteractiveCliPanelState>((done) => { resolve = done; });
  const timer = setTimeout(() => {
    const probe = s.panelProbe;
    if (probe) probe.finish(probe.observed);
  }, PANEL_STATE_REPLY_MS);
  s.panelProbe = {
    id,
    pending,
    observed: 'unknown',
    finish(state) {
      clearTimeout(timer);
      delete s.panelProbe;
      if (s.diagnostic.panel !== state) { s.diagnostic.panel = state; recordDiagnostic(s, 'panel'); }
      resolve(state);
    },
  };
  if (!broadcast(s, { type: 'panel_state_request', request_id: id, session_id: s.id })) {
    s.panelProbe?.finish('unknown');
  }
  return pending;
}

export function reportInteractiveCliPanelState(
  uid: string, cid: unknown, sessionId: string, requestId: unknown, state: unknown,
): boolean {
  const s = _sessions.get(sessionId);
  const probe = s?.panelProbe;
  if (!s || s.uid !== uid || s.cid !== cid || !probe || probe.id !== requestId) return false;
  if (state === 'available') probe.finish(state);
  else if (state === 'input_unavailable') probe.observed = state;
  else if (state === 'not_displayed') {
    if (probe.observed === 'unknown') probe.observed = state;
  } else return false;
  return true;
}

export function sendInteractiveCliInput(
  uid: string,
  sessionId: string,
  input: string,
  opts: { addNewline?: boolean; sensitive?: boolean } = {},
): InteractiveCliSessionView {
  const s = assertOwnSession(uid, sessionId);
  if (s.status !== 'running') {
    s.diagnostic.errorCode = 'not_running'; recordDiagnostic(s, 'input_rejected');
    throw new Error(`interactive CLI session is not running (${s.status})`);
  }
  const text = String(input ?? '');
  if (text.length > INPUT_MAX_CHARS) {
    s.diagnostic.errorCode = 'input_too_large'; recordDiagnostic(s, 'input_rejected');
    throw new Error('input too large');
  }
  const payload = opts.addNewline === false ? text : `${text}\n`;
  if (opts.sensitive === true && text.trim()) {
    s.sensitiveInputs.push(text);
    if (s.sensitiveInputs.length > 20) s.sensitiveInputs.shift();
  }
  s.diagnostic.inputAttempts++;
  recordDiagnostic(s, 'input_queued');
  try {
    // Completion means accepted by the pipe, never that authentication succeeded.
    s.child.stdin.write(payload, 'utf8', error => {
      if (error) { s.diagnostic.inputFailures++; s.diagnostic.errorCode = diagnosticErrorCode(error); }
      recordDiagnostic(s, error ? 'input_failed' : 'input_written');
    });
  } catch (err) {
    s.diagnostic.inputFailures++; s.diagnostic.errorCode = diagnosticErrorCode(err);
    recordDiagnostic(s, 'input_failed');
    throw new Error(`failed to write stdin: ${(err as Error).message}`);
  }
  const submittedDesktopInput = s.presentation === 'agent_terminal' && payload.length > 0;
  if (submittedDesktopInput) {
    // Keep the transcript intact, but detect subsequent prompts only in new output.
    s.promptOutputOffset = s.output.length;
    delete s.promptKind;
  }
  touch(s);
  broadcast(s, {
    type: 'input_sent',
    session_id: s.id,
    status: s.status,
    sensitive: opts.sensitive === true,
    ...(submittedDesktopInput ? { prompt_kind: null } : {}),
  });
  log.info('interactive CLI input sent', {
    session_id: maskId(s.id),
    user_id: maskId(s.uid),
    chars: text.length,
    sensitive: opts.sensitive === true,
  });
  return viewOf(s);
}

export function closeInteractiveCliSession(uid: string, sessionId: string): InteractiveCliSessionView {
  const s = assertOwnSession(uid, sessionId);
  if (s.status === 'running') {
    killSession(s);
    finishSession(s, 'closed', { signal: 'user' });
  } else {
    scheduleCleanup(s);
  }
  return viewOf(s);
}

export function closeInteractiveCliSessionsForUser(uid: string): number {
  const owner = String(uid || '');
  let closed = 0;
  for (const s of _sessions.values()) {
    if (s.uid !== owner) continue;
    if (s.terminationPending) {
      killSession(s, 'SIGKILL');
      continue;
    }
    if (s.status !== 'running') continue;
    killSession(s, 'SIGKILL');
    finishSession(s, 'closed', { signal: 'account_switch' });
    closed++;
  }
  return closed;
}

registerUserSwitchHook('interactive-cli-sessions', (previousUid) => {
  closeInteractiveCliSessionsForUser(previousUid);
});
