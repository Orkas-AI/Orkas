/**
 * Sandbox executor for safely running shell commands.
 *
 * Provides resource limits, directory restrictions, command filtering,
 * and timeout enforcement. Inspired by OpenClaw's sandbox execution layer.
 */
import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { createHash } from "node:crypto";
import { createLogger } from "../shared/logger.js";
import { errorCodeForLog } from "../shared/errors.js";
import { blockedCommand, type CheckedFileOperand } from "./command-policy.js";
import { queueWindowsTreeCleanup } from "./windows-cleanup-batch.js";
import { compilePowerShellChain, parsePowerShellChain } from "./powershell-chain.js";
import {
  ProcessOutputCapture,
  type StreamedToolOutput,
} from "./output-capture.js";

const log = createLogger("sandbox");

/** Configuration for the sandbox executor. */
export interface SandboxConfig {
  /** Working directory for commands. */
  workingDir: string;
  /** Maximum execution time in milliseconds (default: 60 min). */
  timeoutMs?: number;
  /** Maximum output buffer size in bytes (default: 1MB). */
  maxOutputBytes?: number;
  /** Session-scoped directory for streaming output beyond maxOutputBytes. */
  outputSpoolDir?: string;
  /** Hard per-stream safety limit when outputSpoolDir is available (default: 64MB). */
  maxSpoolBytes?: number;
  /** Allowed directories the sandbox can access (default: [workingDir]). */
  allowedDirs?: string[];
  /** Additional literal substring patterns blocked in every command. */
  blockedCommands?: string[];
  /** Per-call file operands already checked by the host authorization layer. */
  checkedFileOperand?: CheckedFileOperand;
  /** Whether to allow network access (default: true). */
  allowNetwork?: boolean;
  /** Environment variables to pass through. */
  env?: Record<string, string>;
  /** Abort signal used by the runner to stop a wedged tool without aborting the whole turn. */
  signal?: AbortSignal;
  /** Shell to use (default: /bin/sh on POSIX, PowerShell on Windows). */
  shell?: string;
}

/** Result of a sandboxed command execution. */
export interface SandboxResult {
  /** Standard output. */
  stdout: string;
  /** Standard error. */
  stderr: string;
  /** Exit code (null if killed). */
  exitCode: number | null;
  /** Whether the host failed to create the shell process. */
  startFailed: boolean;
  /** Whether the command was killed due to timeout. */
  timedOut: boolean;
  /** Whether the command was killed due to output limit. */
  outputLimitExceeded: boolean;
  /** Captured byte counts before UTF-8 normalization. */
  stdoutBytes: number;
  stderrBytes: number;
  /** Host-only temp files for streams larger than the in-memory threshold. */
  stdoutStreamedOutput?: StreamedToolOutput;
  stderrStreamedOutput?: StreamedToolOutput;
  /** Explicit cancellation, distinct from command failure or timeout. */
  aborted?: boolean;
  /** Host-only evidence that the owned Windows root and its tree were terminated. */
  rootTerminationConfirmed?: boolean;
  /** Execution duration in milliseconds. */
  durationMs: number;
}

/** Optional managed continuation; ordinary execute callers retain closed stdin. */
export interface SandboxContinuation {
  onStart(control: { pid?: number; write(chars: string): void; stop(): void; kill(): void }): void;
  onOutput(bytes: Buffer, stream: "stdout" | "stderr", env: NodeJS.ProcessEnv): void;
}

type ShellKind = "posix" | "cmd" | "powershell";
type KillableChild = Pick<ChildProcess, "kill" | "pid"> & Partial<Pick<ChildProcess, "exitCode" | "signalCode">>;
type ProcessKiller = typeof process.kill;
type SpawnFn = typeof spawn;

export const DEFAULT_SANDBOX_TIMEOUT_MS = 60 * 60_000;
const KILL_GRACE_MS = 5_000;
const KILL_SETTLE_GRACE_MS = KILL_GRACE_MS + 1_000;

export interface ShellInvocation {
  command: string;
  args: string[];
  kind: ShellKind;
}

type SpawnInvocation = {
  command: string;
  args: string[];
};

export function formatProcessStartFailure(error: unknown): string {
  const rawCode = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  const code = /^[A-Z0-9_]+$/.test(rawCode) ? rawCode : "";
  return `Failed to start shell process${code ? ` (${code})` : ""}. `
    + "The command was not executed; retry once or use another available tool.";
}

export function killProcessTree(
  child: KillableChild,
  signal: NodeJS.Signals = "SIGTERM",
  opts: {
    platform?: NodeJS.Platform;
    processKill?: ProcessKiller;
    spawnFn?: SpawnFn;
    onComplete?: () => void;
    onRootTerminated?: () => void;
  } = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32" && child.pid) {
    // Windows cannot traverse an exited root. A delayed retry must not target
    // a different process that has since acquired the same numeric PID.
    if (child.exitCode != null || child.signalCode != null) {
      opts.onComplete?.();
      return;
    }
    queueWindowsTreeCleanup(child, KILL_GRACE_MS, opts.spawnFn ?? spawn, (failed, terminated) => {
      if (failed) {
        log.warn("Shell process tree termination failed", {
          platform: "win32", fallback: "direct_child_only",
        });
        if (child.exitCode == null && child.signalCode == null) {
          try { child.kill(signal); } catch { /* Process may already be dead. */ }
        }
      }
      if (terminated) opts.onRootTerminated?.();
      opts.onComplete?.();
    });
    return;
  }

  try {
    if (platform !== "win32" && child.pid) {
      (opts.processKill ?? process.kill)(-child.pid, signal);
      opts.onComplete?.();
      return;
    }
  } catch {
    // Fall back to killing the shell process below.
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already be dead.
  }
  opts.onComplete?.();
}

type OutputEncodingEnv = {
  LANG?: string;
  LC_ALL?: string;
  ORKAS_UI_LANG?: string;
  [key: string]: string | undefined;
};

function shellBaseName(shell: string): string {
  return (shell.split(/[\\/]/).pop() || shell).toLowerCase();
}

function inferShellKind(shell: string, platform: NodeJS.Platform = process.platform): ShellKind {
  const base = shellBaseName(shell).replace(/\.exe$/i, "");
  if (platform !== "win32") return "posix";
  if (base === "cmd" || base === "comspec") return "cmd";
  if (base === "powershell" || base === "pwsh") return "powershell";
  return "posix";
}

export function defaultShellForPlatform(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return process.env.ORKAS_WINDOWS_SHELL || "powershell.exe";
  }
  return "/bin/sh";
}

/** Resolve the same shell identity for compatibility checks and execution. */
export function resolveShellTarget(shell: string, command: string, platform: NodeJS.Platform = process.platform) {
  const explicitCmd = platform === "win32" && /^\s*cmd(?:\.exe)?\s+(?:\/d\s+)?(?:\/s\s+)?\/c\b/i.test(command);
  const executable = explicitCmd ? "cmd.exe" : shell;
  const kind = inferShellKind(executable, platform);
  return { command: executable, kind, explicitCmd,
    legacyPowerShell: platform === "win32" && kind === "powershell"
      && shellBaseName(executable).replace(/\.exe$/i, "") === "powershell" };
}

/** PowerShell writes its own output, and decodes native output it relays, in
 * the console code page: cp857 on Turkish Windows, cp850 on Portuguese, cp866
 * on Russian. Without an explicit encoding, users saw `S™ZLšK` for `SÖZLÜK` and copied the
 * garbled names back into paths and files (U005, 2026-11-30). Ask for UTF-8
 * (no BOM) before the command runs. `$OutputEncoding` also covers text piped
 * from PowerShell into programs such as `python -`. A host without a console
 * keeps its previous encoding instead of failing the command. */
export const POWERSHELL_UTF8_PRELUDE = [
  "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }",
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
].join("\n");

export function buildShellInvocation(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
): ShellInvocation {
  const target = resolveShellTarget(shell, command, platform);
  if (target.explicitCmd) return { command: target.command, args: ["/d", "/s", "/c", command], kind: target.kind };
  const kind = target.kind;
  if (platform === "win32" && kind === "powershell") {
    const chain = target.legacyPowerShell
      ? parsePowerShellChain(command) : { kind: "none" as const };
    const executableCommand = chain.kind === "chain" ? compilePowerShellChain(chain) : command;
    // powershell.exe otherwise normalizes a failed native child's exit code to
    // 1. Preserve $LASTEXITCODE so process tools can report the real code.
    const powershellCommand = [
      POWERSHELL_UTF8_PRELUDE,
      "& {",
      executableCommand,
      "$orkasCommandSucceeded = $?",
      "$orkasNativeExitCode = $LASTEXITCODE",
      "if ($null -ne $orkasNativeExitCode) { exit $orkasNativeExitCode }",
      "if (-not $orkasCommandSucceeded) { exit 1 }",
      "}",
    ].join("\n");
    return {
      command: shell,
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        powershellCommand,
      ],
      kind,
    };
  }
  if (platform === "win32" && kind === "cmd") {
    return {
      command: shell,
      args: ["/d", "/s", "/c", command],
      kind,
    };
  }
  return {
    command: shell,
    args: [platform === "win32" ? "-lc" : "-c", command],
    kind,
  };
}

function countMatches(input: string, re: RegExp): number {
  const matches = input.match(re);
  return matches ? matches.length : 0;
}

function decodeWithEncoding(bytes: Buffer, encoding: string): string | null {
  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    return null;
  }
}

function canonicalSandboxPath(input: string): string {
  const abs = path.resolve(input);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function uniqueSandboxDirs(input: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of input ?? []) {
    if (!dir) continue;
    const abs = canonicalSandboxPath(dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

function escapeSandboxString(input: string): string {
  return input.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

function macWriteSandboxAvailable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
}

function macWriteSandboxProfile(allowedDirs: readonly string[]): string {
  const forms = [
    '(literal "/dev/null")',
    ...allowedDirs.map((dir) => `(subpath "${escapeSandboxString(dir)}")`),
  ];
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${forms.join(" ")})`,
  ].join("\n");
}

function maybeWrapWithMacWriteSandbox(
  invocation: ShellInvocation,
  allowedDirs: readonly string[] | undefined,
): SpawnInvocation {
  const dirs = uniqueSandboxDirs(allowedDirs);
  if (!dirs.length || !macWriteSandboxAvailable()) {
    return { command: invocation.command, args: invocation.args };
  }
  return {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", macWriteSandboxProfile(dirs), invocation.command, ...invocation.args],
  };
}

/** Build the same shell invocation and optional macOS write sandbox used by
 * SandboxExecutor. Persistent process tools reuse this so moving a command
 * from foreground execution to a long-lived session does not widen its file
 * access. */
export function buildSandboxedShellInvocation(
  shell: string,
  command: string,
  allowedDirs?: readonly string[],
  platform: NodeJS.Platform = process.platform,
): SpawnInvocation {
  const invocation = buildShellInvocation(shell, command, platform);
  if (platform !== process.platform) return invocation;
  return maybeWrapWithMacWriteSandbox(invocation, allowedDirs);
}

function decodedTextScore(text: string): number {
  if (!text) return 0;
  let score = countMatches(text, /\uFFFD/g) * 100;
  score += countMatches(text, /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) * 20;
  // Common mojibake produced when UTF-8 text is decoded with a legacy ANSI
  // code page. Keep this as a light penalty so valid English/ASCII remains
  // neutral while obviously broken mixed output loses ties.
  score += countMatches(text, /(?:Ã.|Â.|å.|æ.|ç.|ä.)/g) * 2;
  return score;
}

// A locale name or UI language alone cannot distinguish ANSI and OEM output.
function explicitCyrillicEncoding(env: OutputEncodingEnv): string | undefined {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  const charset = locale.split("@", 1)[0].split(".").pop()?.toLowerCase();
  switch (charset) {
    case "866": case "cp866": case "ibm866": return "ibm866";
    case "1251": case "cp1251": case "windows-1251": return "windows-1251";
    default: return undefined;
  }
}

function windowsFallbackEncodings(env: OutputEncodingEnv = process.env): string[] {
  const lang = String(env.ORKAS_UI_LANG || env.LC_ALL || env.LANG || "").toLowerCase();
  const preferred = lang.startsWith("ja")
    ? ["shift_jis"]
    : lang.startsWith("ko")
      ? ["euc-kr"]
      : lang.includes("tw") || lang.includes("hk") || lang.includes("hant")
        ? ["big5", "gb18030"]
        : ["gb18030", "big5"];
  const out: string[] = [];
  for (const encoding of [...preferred, "shift_jis", "euc-kr", "windows-1252"]) {
    if (!out.includes(encoding)) out.push(encoding);
  }
  return out;
}

export function decodeProcessOutput(
  bytes: Buffer,
  platform: NodeJS.Platform = process.platform,
  env: OutputEncodingEnv = process.env,
): string {
  if (bytes.length === 0) return "";
  const utf8 = decodeWithEncoding(bytes, "utf-8") ?? bytes.toString("utf8");
  if (platform !== "win32" || isUtf8(bytes)) return utf8;
  const encoding = explicitCyrillicEncoding(env);
  if (encoding) {
    const decoded = decodeWithEncoding(bytes, encoding);
    if (decoded != null) return decoded;
  }

  const utf8Score = decodedTextScore(utf8);
  if (utf8Score === 0) return utf8;

  let best = utf8;
  let bestScore = utf8Score;
  for (const encoding of windowsFallbackEncodings(env)) {
    const decoded = decodeWithEncoding(bytes, encoding);
    if (decoded == null) continue;
    const score = decodedTextScore(decoded);
    if (score < bestScore) {
      best = decoded;
      bestScore = score;
    }
  }
  return best;
}

/** One decoder per pipe: UTF-8 characters may span arbitrary data events.
 * Windows retains its existing fallback for bytes that are not valid UTF-8. */
export function createProcessOutputDecoder(
  platform: NodeJS.Platform = process.platform,
  env: OutputEncodingEnv = process.env,
): { write(bytes: Buffer, env?: OutputEncodingEnv): string; end(): string } {
  if (platform !== "win32") return new StringDecoder("utf8");

  // Preserve the BOM while counting consumed bytes; strip it only at stream start.
  const fresh = () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let decoder = fresh();
  // Once this pipe has disproved UTF-8, a later fragment of the same legacy
  // filename can coincidentally be valid UTF-8. Keep its declared encoding.
  let legacy: TextDecoder | undefined;
  let pending = Buffer.alloc(0);
  let atStart = true;
  const textAtStart = (text: string) => {
    if (!text || !atStart) return text;
    atStart = false;
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  };
  return {
    write(bytes, currentEnv = env) {
      if (!bytes.length) return "";
      if (legacy) return legacy.decode(bytes);
      env = currentEnv;
      const input = pending.length ? Buffer.concat([pending, bytes]) : bytes;
      let text: string;
      try {
        text = decoder.decode(bytes, { stream: true });
      } catch {
        decoder = fresh();
        pending = Buffer.alloc(0);
        const encoding = explicitCyrillicEncoding(env);
        if (encoding) {
          try { legacy = new TextDecoder(encoding); } catch { /* Use the existing fallback without ICU support. */ }
        }
        return textAtStart(legacy ? legacy.decode(input) : decodeProcessOutput(input, platform, env));
      }
      // A valid UTF-8 stream retains at most three trailing bytes. Copy that
      // tail so it cannot keep an otherwise consumed pipe buffer alive.
      pending = Buffer.from(input.subarray(Buffer.byteLength(text, "utf8")));
      return textAtStart(text);
    },
    end() {
      legacy = undefined;
      const tail = pending;
      pending = Buffer.alloc(0);
      decoder = fresh();
      return textAtStart(decodeProcessOutput(tail, platform, env));
    },
  };
}

function buildWindowsCanonicalPathEntries(env: NodeJS.ProcessEnv): string[] {
  const root = getEnvValue(env, ["SystemRoot", "WINDIR"]) || "C:\\Windows";
  const programFiles = getEnvValue(env, ["ProgramFiles"]) || "C:\\Program Files";
  const programFilesX86 = getEnvValue(env, ["ProgramFiles(x86)"]) || "C:\\Program Files (x86)";
  const appData = getEnvValue(env, ["APPDATA"]);
  const localAppData = getEnvValue(env, ["LOCALAPPDATA"]);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (entry: string | undefined) => {
    if (!entry) return;
    const normalized = path.win32.normalize(entry);
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(normalized);
  };

  add(path.win32.join(root, "System32"));
  add(root);
  add(path.win32.join(root, "System32", "WindowsPowerShell", "v1.0"));
  add(path.win32.join(programFiles, "nodejs"));
  add(path.win32.join(programFilesX86, "nodejs"));
  add(path.win32.join(programFiles, "Git", "cmd"));
  add(path.win32.join(programFiles, "Git", "bin"));
  add(path.win32.join(programFilesX86, "Git", "cmd"));
  add(path.win32.join(programFilesX86, "Git", "bin"));
  if (appData) add(path.win32.join(appData, "npm"));
  if (localAppData) {
    add(path.win32.join(localAppData, "npm"));
    add(path.win32.join(localAppData, "Programs", "nodejs"));
    add(path.win32.join(localAppData, "Programs", "Git", "cmd"));
    add(path.win32.join(localAppData, "Programs", "Git", "bin"));
    add(path.win32.join(localAppData, "Programs", "OpenAI", "Codex", "bin"));
    addPythonInstallDirs(path.win32.join(localAppData, "Programs", "Python"), add);
  }
  addPythonInstallDirs(programFiles, add);

  return out;
}

function buildPosixCanonicalPathEntries(env: NodeJS.ProcessEnv): string[] {
  const home = getEnvValue(env, ["HOME"]);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (entry: string | undefined) => {
    if (!entry) return;
    const normalized = path.posix.normalize(entry);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };

  // Keep the shell tool's command discovery aligned with local-agent
  // discovery. Finder-launched macOS apps commonly inherit a PATH without
  // these user-level install roots, even though the local-agent registry can
  // resolve and launch CLIs from them by absolute path.
  if (home) {
    add(path.posix.join(home, ".local", "bin"));
    add(path.posix.join(home, ".npm-global", "bin"));
    add(path.posix.join(home, "bin"));
  }
  for (const entry of CANONICAL_PATH_ENTRIES) add(entry);
  add("/opt/homebrew/share/google-cloud-sdk/bin");
  add("/usr/local/share/google-cloud-sdk/bin");
  add("/opt/google-cloud-sdk/bin");
  if (home) add(path.posix.join(home, "google-cloud-sdk", "bin"));
  return out;
}

function addPythonInstallDirs(root: string | undefined, add: (entry: string | undefined) => void): void {
  if (!root) return;
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^Python\d+/i.test(entry)) continue;
    const dir = path.win32.join(root, entry);
    add(dir);
    add(path.win32.join(dir, "Scripts"));
  }
}

function getEnvValue(env: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string") return value;
  }
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  for (const [key, value] of Object.entries(env)) {
    if (wanted.has(key.toLowerCase()) && typeof value === "string") return value;
  }
  return undefined;
}

function windowsHostEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_ARCHITEW6432",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
  ]) {
    const value = getEnvValue(env, [key]);
    if (value) out[key] = value;
  }
  return out;
}

export function buildSandboxEnv(
  injected: Record<string, string> | undefined,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const hostPath = getEnvValue(process.env, ["PATH", "Path"]);
  const env: Record<string, string> = {
    ...(platform === "win32" ? windowsHostEnv(process.env) : {}),
    HOME: process.env.HOME ?? process.env.USERPROFILE ?? (platform === "win32" ? "C:\\" : "/tmp"),
    PATH: augmentPath(hostPath, platform, process.env),
    TERM: "dumb",
    LANG: process.env.LANG ?? "en_US.UTF-8",
    ...(platform === "win32" ? {
      PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? "utf-8",
      PYTHONUTF8: process.env.PYTHONUTF8 ?? "1",
    } : {}),
    ...(injected ?? {}),
  };

  if (env.ORKAS_PATH_PREPEND) {
    const delimiter = platform === "win32" ? ";" : ":";
    env.PATH = `${env.ORKAS_PATH_PREPEND}${delimiter}${env.PATH}`;
  }

  return env;
}

/**
 * SandboxExecutor wraps command execution with safety controls.
 *
 * Features:
 * - Timeout enforcement with SIGTERM → SIGKILL escalation
 * - Output size limits to prevent memory exhaustion
 * - Command blocklist for dangerous operations
 * - Working directory restriction
 * - Environment variable filtering
 */
export class SandboxExecutor {
  private readonly config: Required<
    Pick<SandboxConfig, "workingDir" | "timeoutMs" | "maxOutputBytes" | "shell">
  > & SandboxConfig;

  constructor(config: SandboxConfig) {
    this.config = {
      timeoutMs: DEFAULT_SANDBOX_TIMEOUT_MS,
      maxOutputBytes: 1024 * 1024, // 1MB
      shell: defaultShellForPlatform(),
      ...config,
      workingDir: path.resolve(config.workingDir),
      allowedDirs: uniqueSandboxDirs(config.allowedDirs),
      blockedCommands: [...(config.blockedCommands ?? [])],
    };
  }

  /**
   * Execute a command inside the sandbox.
   *
   * The command runs as a child process with:
   * - Timeout enforcement (SIGTERM after timeout, SIGKILL after 5s grace)
   * - Output buffer size limit
   * - Blocked command check
   * - Working directory restriction
   */
  async execute(command: string, continuation?: SandboxContinuation): Promise<SandboxResult> {
    const startTime = Date.now();
    const logStartFailure = (error: unknown) => log.warn("Shell process failed to start", {
      phase: "spawn",
      error_code: errorCodeForLog(error),
      platform: process.platform,
      command_hash: createHash("sha256").update(command).digest("hex").slice(0, 12),
    });

    if (this.config.signal?.aborted) {
      return { stdout: "", stderr: "Command cancelled before execution.", exitCode: null,
        startFailed: false, timedOut: false, aborted: true, outputLimitExceeded: false,
        stdoutBytes: 0, stderrBytes: 0, durationMs: 0 };
    }
    // Check for blocked commands
    const violation = this.checkBlockedCommand(command);
    if (violation) {
      log.warn(`Blocked command: ${violation}`);
      return {
        stdout: "",
        stderr: `Command blocked by sandbox policy: ${violation}`,
        exitCode: 1,
        startFailed: false,
        timedOut: false,
        outputLimitExceeded: false,
        stdoutBytes: 0,
        stderrBytes: 0,
        durationMs: Date.now() - startTime,
      };
    }

    // Validate working directory
    const cwd = this.config.workingDir;

    return new Promise<SandboxResult>((resolve) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let outputLimitExceeded = false;
      let killed = false;
      let aborted = false;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let settled = false;
      let treeCleanupPending = false;
      let rootTerminationConfirmed = false;
      let pendingFinish: { code: number | null; startFailed: boolean } | undefined;
      let forceSettleTimer: NodeJS.Timeout | null = null;
      let abortListener: (() => void) | null = null;

      const env = buildSandboxEnv(this.config.env);
      const outputSpoolDir = typeof this.config.outputSpoolDir === "string"
        ? this.config.outputSpoolDir
        : undefined;
      const stdoutCapture = outputSpoolDir
        ? new ProcessOutputCapture({
          spoolDir: outputSpoolDir,
          prefix: "bash-stdout",
          memoryBytes: this.config.maxOutputBytes,
          maxSpoolBytes: this.config.maxSpoolBytes,
        })
        : null;
      const stderrCapture = outputSpoolDir
        ? new ProcessOutputCapture({
          spoolDir: outputSpoolDir,
          prefix: "bash-stderr",
          memoryBytes: this.config.maxOutputBytes,
          maxSpoolBytes: this.config.maxSpoolBytes,
        })
        : null;

      // Restrict network if configured
      if (this.config.allowNetwork === false) {
        // On macOS/Linux, we can't easily block network without sandboxing tools
        // but we can set a flag for documentation
        env.SANDBOX_NO_NETWORK = "1";
      }

      const invocation = maybeWrapWithMacWriteSandbox(
        buildShellInvocation(this.config.shell, command),
        this.config.allowedDirs,
      );
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(invocation.command, invocation.args, {
          cwd,
          env,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        }) as ChildProcessWithoutNullStreams;
      } catch (error) {
        logStartFailure(error);
        stdoutCapture?.discard();
        stderrCapture?.discard();
        const stderr = formatProcessStartFailure(error);
        resolve({
          stdout: "",
          stderr,
          exitCode: null,
          startFailed: true,
          timedOut: false,
          outputLimitExceeded: false,
          stdoutBytes: 0,
          stderrBytes: Buffer.byteLength(stderr),
          durationMs: Date.now() - startTime,
        });
        return;
      }

      const abortSignal = this.config.signal;
      child.stdin.on("error", () => undefined);

      // Collect stdout with size limit
      child.stdout.on("data", (data: Buffer) => {
        if (settled || outputLimitExceeded) return;
        continuation?.onOutput(data, "stdout", env);
        if (stdoutCapture) {
          if (!stdoutCapture.append(data)) {
            outputLimitExceeded = true;
            stdoutTruncated = true;
            killChild();
          }
          return;
        }
        stdoutBytes += data.length;
        if (stdoutBytes > this.config.maxOutputBytes) {
          outputLimitExceeded = true;
          stdoutTruncated = true;
          const allowed = Math.max(0, data.length - (stdoutBytes - this.config.maxOutputBytes));
          if (allowed > 0) stdoutChunks.push(data.subarray(0, allowed));
          killChild();
          return;
        }
        stdoutChunks.push(data);
      });

      // Collect stderr with size limit
      child.stderr.on("data", (data: Buffer) => {
        if (settled || outputLimitExceeded) return;
        continuation?.onOutput(data, "stderr", env);
        if (stderrCapture) {
          if (!stderrCapture.append(data)) {
            outputLimitExceeded = true;
            stderrTruncated = true;
            killChild();
          }
          return;
        }
        stderrBytes += data.length;
        if (stderrBytes > this.config.maxOutputBytes) {
          outputLimitExceeded = true;
          stderrTruncated = true;
          const allowed = Math.max(0, data.length - (stderrBytes - this.config.maxOutputBytes));
          if (allowed > 0) stderrChunks.push(data.subarray(0, allowed));
          killChild();
          return;
        }
        stderrChunks.push(data);
      });

      // Timeout handler
      const timeoutId = setTimeout(() => {
        timedOut = true;
        killChild();
      }, this.config.timeoutMs);

      const finish = (code: number | null, startFailed = false) => {
        if (settled) return;
        if (treeCleanupPending) {
          pendingFinish = { code, startFailed };
          return;
        }
        settled = true;
        clearTimeout(timeoutId);
        if (forceSettleTimer) clearTimeout(forceSettleTimer);
        if (abortSignal && abortListener) abortSignal.removeEventListener("abort", abortListener);
        let stdout: string;
        let stderr: string;
        let stdoutStreamedOutput: StreamedToolOutput | undefined;
        let stderrStreamedOutput: StreamedToolOutput | undefined;
        if (stdoutCapture && stderrCapture) {
          const decode = (bytes: Buffer) => decodeProcessOutput(bytes, process.platform, env);
          const capturedStdout = stdoutCapture.finish({
            decode,
            normalizeSpoolToUtf8: process.platform === "win32",
          });
          const capturedStderr = stderrCapture.finish({
            decode,
            normalizeSpoolToUtf8: process.platform === "win32",
          });
          stdout = capturedStdout.text;
          stderr = capturedStderr.text;
          stdoutBytes = capturedStdout.bytes;
          stderrBytes = capturedStderr.bytes;
          stdoutStreamedOutput = capturedStdout.streamedOutput;
          stderrStreamedOutput = capturedStderr.streamedOutput;
        } else {
          stdout = decodeProcessOutput(Buffer.concat(stdoutChunks), process.platform, env);
          stderr = decodeProcessOutput(Buffer.concat(stderrChunks), process.platform, env);
          if (stdoutTruncated) stdout += "\n... [output truncated by sandbox]";
          if (stderrTruncated) stderr += "\n... [stderr truncated by sandbox]";
        }
        resolve({
          stdout,
          stderr,
          exitCode: code,
          startFailed,
          ...(aborted ? { aborted: true } : {}),
          ...(rootTerminationConfirmed ? { rootTerminationConfirmed: true } : {}),
          timedOut,
          outputLimitExceeded,
          stdoutBytes,
          stderrBytes,
          ...(stdoutStreamedOutput ? { stdoutStreamedOutput } : {}),
          ...(stderrStreamedOutput ? { stderrStreamedOutput } : {}),
          durationMs: Date.now() - startTime,
        });
      };

      function killChild() {
        if (killed || settled) return;
        killed = true;
        treeCleanupPending = process.platform === "win32";
        killProcessTree(child, "SIGTERM", { onRootTerminated: () => { rootTerminationConfirmed = true; }, onComplete: () => {
          treeCleanupPending = false;
          if (pendingFinish) finish(pendingFinish.code, pendingFinish.startFailed);
        } });
        // Windows already uses forceful tree cleanup with a bounded lifetime.
        // POSIX still needs group escalation if a descendant ignores TERM,
        // including when the shell's close has already settled the result.
        if (process.platform !== "win32") {
          const killTimer = setTimeout(() => killProcessTree(child, "SIGKILL"), KILL_GRACE_MS);
          if (typeof killTimer.unref === "function") killTimer.unref();
        }
        if (settled) return;
        forceSettleTimer = setTimeout(() => {
          if (settled) return;
          // Bounded return is not proof that descendants released their pipes.
          log.warn("Shell process cleanup was not confirmed", {
            platform: process.platform, phase: "cleanup_deadline",
            root_exit_observed: child.exitCode != null || child.signalCode != null,
            stdout_open: !child.stdout.destroyed,
            stderr_open: !child.stderr.destroyed,
          });
          treeCleanupPending = false;
          finish(pendingFinish?.code ?? null, pendingFinish?.startFailed ?? false);
          // Escaped descendants can keep inherited pipes open after the bounded
          // return. Release host handles without claiming those processes exited.
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }, KILL_SETTLE_GRACE_MS);
        if (typeof forceSettleTimer.unref === "function") forceSettleTimer.unref();
      }

      child.on("close", (code) => {
        finish(code);
      });

      child.on("error", (err) => {
        if (settled) return;
        logStartFailure(err);
        const message = formatProcessStartFailure(err);
        if (stderrCapture) stderrCapture.append(Buffer.from(message));
        else {
          stderrChunks.push(Buffer.from(message));
          stderrBytes += Buffer.byteLength(message);
        }
        finish(null, true);
      });
      // Install cancellation only after finish/timers exist: a pre-aborted
      // signal must never enter killChild's temporal dead zone.
      if (abortSignal) {
        abortListener = () => { aborted = true; killChild(); };
        if (abortSignal.aborted) abortListener();
        else abortSignal.addEventListener("abort", abortListener, { once: true });
      }
      if (continuation) {
        continuation.onStart({
          pid: child.pid,
          write: (chars) => {
            if (settled || killed || child.stdin.destroyed) throw new Error("Process is not running");
            child.stdin.write(chars, "utf8");
          },
          stop: () => { aborted = true; killChild(); },
          // Host exit cannot rely on killChild's escalation timer, which dies with the host.
          kill: () => killProcessTree(child, "SIGKILL"),
        });
      } else child.stdin.end();

    });
  }

  /**
   * Launch a command detached, with stdout+stderr appended to `logPath`.
   * Same env construction (PATH augmentation + ORKAS_PATH_PREPEND) and
   * blocked-command policy as `execute`, but no timeout and no output
   * buffering — the process intentionally outlives the agent turn (long
   * builds, renders, downloads). The caller reports `pid` + `logPath` to
   * the model, which polls the log and may `kill <pid>` to stop it.
   */
  executeBackground(command: string, logPath: string): { pid: number | null; error?: string } {
    const violation = this.checkBlockedCommand(command);
    if (violation) {
      return { pid: null, error: `Command blocked by sandbox policy: ${violation}` };
    }
    const env = buildSandboxEnv(this.config.env);
    let logFd: number;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require("node:fs") as typeof import("node:fs");
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      logFd = fs.openSync(logPath, "a");
    } catch (err) {
      return { pid: null, error: `cannot open log file: ${(err as Error).message}` };
    }
    try {
      const invocation = maybeWrapWithMacWriteSandbox(
        buildShellInvocation(this.config.shell, command),
        this.config.allowedDirs,
      );
      const child = spawn(invocation.command, invocation.args, {
        cwd: this.config.workingDir,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
      });
      child.unref();
      const pid = child.pid ?? null;
      log.info(`background command started pid=${pid}`);
      return { pid };
    } catch (err) {
      return { pid: null, error: (err as Error).message };
    } finally {
      // The child holds its own duplicated descriptors after spawn.
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require("node:fs") as typeof import("node:fs")).closeSync(logFd);
      } catch { /* already closed */ }
    }
  }

  /** Check if a command matches the blocklist. */
  private checkBlockedCommand(command: string): string | null {
    // Use the selected executable, including Windows cmd-wrapper overrides.
    // PowerShell, cmd and unknown/custom shells retain the prior policy.
    const executable = buildShellInvocation(this.config.shell, command).command;
    const shell = shellBaseName(executable).replace(/\.exe$/, "");
    const posixLiterals = ["sh", "bash", "dash", "ksh", "zsh"].includes(shell);
    const env = this.config.env;
    // The default noninteractive shell receives the same injected variables at
    // spawn. Custom shells and startup overrides cannot supply this proof.
    const outputDir = env?.ORKAS_OUTPUT_DIR;
    const files = process.platform !== "win32" && executable === "/bin/sh" && this.config.checkedFileOperand && outputDir && env
      && !Object.keys(env).some(key => key === "ENV" || key === "BASH_ENV" || key.startsWith("BASH_FUNC_"))
      ? { variables: { ORKAS_OUTPUT_DIR: outputDir }, allows: this.config.checkedFileOperand } : undefined;
    return blockedCommand(command, this.config.blockedCommands, posixLiterals, files);
  }
}

/**
 * Prepend canonical shell PATH entries that aren't already present. Applied
 * to every sandboxed command so Electron-launched processes (which inherit
 * Finder's minimal PATH) can still find brew / fnm / pyenv-installed tools.
 * Order matters: `/opt/homebrew/...` goes first so Apple-Silicon brew wins
 * when both x86_64 and arm64 brews are installed.
 */
const CANONICAL_PATH_ENTRIES = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

export function augmentPath(
  input: string | undefined,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const delimiter = platform === "win32" ? ";" : ":";
  const canonical = platform === "win32"
    ? buildWindowsCanonicalPathEntries(env)
    : buildPosixCanonicalPathEntries(env);
  const existing = (input ?? "").split(delimiter).filter(Boolean);
  const existingSet = new Set(existing);
  const missing = canonical.filter((p) => !existingSet.has(p));
  const merged = [...missing, ...existing];
  return merged.length ? merged.join(delimiter) : canonical.join(delimiter);
}
