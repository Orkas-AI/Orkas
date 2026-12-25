/** Host-only CLI maintenance. Fixed commands target the detected installation;
 * renderer input never supplies executable paths, packages, flags or scripts.
 * Automatic maintenance requires verified installation ownership. Unsupported
 * installations fail without modifying another executable or configuration.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { buildCliSpawnEnv, resolveCliCommand } from './spawn-command.js';
import { killProcessTree } from './backends/base.js';
import { resolveCli, invalidateCache, type LocalCliType, type LocalCliEntry } from './registry.js';
import { detectVersionResult, checkMinVersion, cliVersionAtLeast } from './version.js';
import { whichBin } from './which.js';
import { findManagedMcode, mcodeInstallerCommand, MCODE_NPM_UPDATE_ARGS, MCODE_PACKAGE, prepareMcodeInstaller, type McodeInstall } from './mcode-upgrade.js';
import { createLogger } from '../../logger.js';
import { sanitizeLogTextForUpload } from '../../util/log-sanitize.js';
import { redactPaths } from '../../util/redact.js';

const log = createLogger('local-cli-upgrade');

// Known manifests can legitimately exceed 64 KiB (e.g. OpenClaw 74 KiB).
const MAX_PACKAGE_MANIFEST_BYTES = 256 * 1024;
const PACKAGES: Partial<Record<LocalCliType, readonly string[]>> = {
  codex: ['@openai/codex'], claude: ['@anthropic-ai/claude-code'],
  opencode: ['opencode-ai', '@opencode/cli'], openclaw: ['openclaw'],
  kimi: ['@moonshot-ai/kimi-code'], dsh: ['@deepseek-ai/dsh'], copilot: ['@github/copilot'],
  mcode: [MCODE_PACKAGE], gemini: ['@google/gemini-cli'],
};
type UnavailableReason = 'path_missing' | 'path_unresolved' | 'bundled_app' | 'owner_unknown'
  | 'owner_tool_missing' | 'owner_mismatch' | 'native_command_unverified' | 'vendor_manual_only';
export type CliUpgradePlan = { method: 'native' | 'npm' | 'brew' | 'winget' | 'unavailable'; command?: string; args?: string[]; mcodeInstall?: McodeInstall; reason_code?: UnavailableReason };
const unavailable = (reason_code: UnavailableReason): CliUpgradePlan => ({ method: 'unavailable', reason_code });
export type CliUpgradeInfo = { type: LocalCliType; version: string | null; can_upgrade: boolean; method: CliUpgradePlan['method']; reason_code?: UnavailableReason };
type CliUpgradeOutcome = CliUpgradeInfo & { ok: boolean; outcome?: 'upgraded' | 'up_to_date'; error_code?: 'failed' | 'timeout' | 'output_limit' | 'verification_failed' | 'changed_installation' | 'unavailable'; error_detail?: string; entry?: LocalCliEntry };
export type CliUpgradeResult = CliUpgradeOutcome & { operation_id: number; duration_ms: number };
type CliUpgradePhase = 'checking' | 'upgrading' | 'verifying';
type CliUpgradeProgress = { phase: CliUpgradePhase; elapsed_ms: number };
type ProgressListener = (progress: CliUpgradeProgress) => void;
let operationCounter = 0;
const inFlight = new Map<LocalCliType, {
  result: Promise<CliUpgradeResult>;
  subscribe: (listener?: ProgressListener) => void;
}>();
type CommandFailureDiagnostic =
  | { phase: 'spawn'; spawn_code: string }
  | { phase: 'exit'; exit_code: number | null; signal: string };

/** Help capture stays private. Explicit maintenance may return a redacted failure
 * tail to the local UI only; output never enters logs or telemetry. */
export function runUpgradeCommand(command: string, args: string[], timeoutMs: number, capture: boolean | 'failure' = false, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; text: string; error?: 'failed' | 'timeout' | 'output_limit'; error_detail?: string; diagnostic?: CommandFailureDiagnostic }> {
  return new Promise(resolve => {
    const launch = resolveCliCommand(command, args);
    let settled = false; let bytes = 0; let text = '';
    let tail = ''; let tailTruncated = false;
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    let timer: NodeJS.Timeout | undefined;
    const child = spawn(launch.command, launch.args, {
      cwd: os.homedir(), env: env ?? buildCliSpawnEnv(command), stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments,
      detached: process.platform !== 'win32',
    });
    const finish = (ok: boolean, error?: 'failed' | 'timeout' | 'output_limit', kill = false, diagnostic?: CommandFailureDiagnostic) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      let detail = '';
      if (!ok && capture === 'failure') {
        // Drop a partial leading line before redaction so a cut credential cannot
        // lose its field/prefix and escape the existing privacy filters.
        const firstLineEnd = tail.indexOf('\n');
        const completeTail = tailTruncated ? (firstLineEnd < 0 ? '' : tail.slice(firstLineEnd + 1)) : tail;
        const clean = stripVTControlCharacters(completeTail).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
        detail = redactPaths(sanitizeLogTextForUpload(clean)).trim();
        if (detail && (detail.length > 8192 || tailTruncated)) {
          let start = Math.max(0, detail.length - 8191);
          // Keep the tail within its UI budget without splitting a UTF-16 pair.
          const first = detail.charCodeAt(start);
          if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start++;
          detail = '…' + detail.slice(start);
        }
        if (!detail && diagnostic) detail = diagnostic.phase === 'spawn'
          ? diagnostic.spawn_code : `exit_code=${diagnostic.exit_code}, signal=${diagnostic.signal}`;
      }
      const done = () => resolve({ ok, text, ...(error ? { error } : {}), ...(detail ? { error_detail: detail } : {}), ...(diagnostic ? { diagnostic } : {}) });
      if (kill) killProcessTree(child, 'SIGKILL', { onComplete: done }); else done();
    };
    const read = (chunk: Buffer, stream: 'stdout' | 'stderr') => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > 1024 * 1024) return finish(false, 'output_limit', true);
      if (capture === true && text.length < 64 * 1024) text += chunk.toString('utf8').slice(0, 64 * 1024 - text.length);
      if (capture === 'failure') {
        tail += decoders[stream].write(chunk);
        if (tail.length > 32 * 1024) { tail = tail.slice(-32 * 1024); tailTruncated = true; }
      }
    };
    child.stdout?.on('data', chunk => read(chunk, 'stdout'));
    child.stderr?.on('data', chunk => read(chunk, 'stderr'));
    child.on('error', (error: NodeJS.ErrnoException) => finish(false, 'failed', false, {
      phase: 'spawn', spawn_code: error.code && Object.hasOwn(os.constants.errno, error.code) ? error.code : 'unknown',
    }));
    child.on('close', (code, signal) => finish(code === 0, code === 0 ? undefined : 'failed', false,
      code === 0 ? undefined : {
        phase: 'exit', exit_code: Number.isSafeInteger(code) ? code : null,
        signal: signal ? (Object.hasOwn(os.constants.signals, signal) ? signal : 'unknown') : 'none',
      }));
    timer = setTimeout(() => finish(false, 'timeout', true), timeoutMs); timer.unref?.();
  });
}

/** npm cmd-shim also publishes native executable bins. The normal launch
 * resolver deliberately resolves only Node entries; inspect the fixed native
 * shim target and the package's declared bin without executing either. */
async function nativeNpmShimTarget(type: LocalCliType, binPath: string): Promise<string | null> {
  if (!/\.cmd$/i.test(binPath)) return null;
  try {
    if ((await fs.stat(binPath)).size > 8192) return null;
    const source = await fs.readFile(binPath, 'utf8');
    const match = source.match(/^"%dp0%\\(node_modules\\[^"\r\n]+\.exe)"[ \t]+%\*[ \t]*\r?$/im);
    const expectedHeader = '@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n';
    if (!match || source.replace(/\r\n/g, '\n').trimEnd() !== (expectedHeader + match[0]).replace(/\r/g, '').trimEnd()) return null;
    const relative = match[1].split('\\');
    if (relative.some(part => part === '..' || part === '.' || !part)) return null;
    const alias = path.basename(binPath, path.extname(binPath)).toLowerCase();
    for (const name of PACKAGES[type] || []) {
      const pkgRoot = path.join(path.dirname(binPath), 'node_modules', name);
      const manifest = path.join(pkgRoot, 'package.json');
      const stat = await fs.stat(manifest).catch(() => null);
      if (!stat || stat.size > MAX_PACKAGE_MANIFEST_BYTES) continue;
      const pkg = JSON.parse(await fs.readFile(manifest, 'utf8').catch(() => '{}'));
      const declared = typeof pkg.bin === 'object' && pkg.bin !== null ? pkg.bin[alias] : null;
      if (pkg.name !== name || typeof declared !== 'string') continue;
      const target = path.join(path.dirname(binPath), ...relative);
      if (path.resolve(pkgRoot, declared) !== path.resolve(target)) continue;
      const actual = await fs.realpath(target);
      const root = await fs.realpath(pkgRoot);
      if (!actual.startsWith(root + path.sep)) return null;
      return actual;
    }
  } catch { /* An incomplete or nonstandard shim has no proven owner. */ }
  return null;
}

// The default installer layouts are taken from the publishers' installers.
// Native updater capability is checked separately before dispatch.
async function nativeUpgradeSpec(type: LocalCliType, real: string): Promise<{ command: string; aliases: string[]; flags?: string[] } | null> {
  const segments = real.split(path.sep);
  const lower = segments.map(part => part.toLowerCase());
  const filename = path.basename(real).toLowerCase().replace(/\.(?:exe|cmd)$/, '');
  const home = os.homedir();
  const realHome = await fs.realpath(home).catch(() => home);
  const at = (...parts: string[]) => path.relative(path.join(realHome, ...parts), real) === '';
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const realLocalAppData = await fs.realpath(localAppData).catch(() => localAppData);
  const atLocalAppData = (...parts: string[]) => path.relative(path.join(realLocalAppData, ...parts), real) === '';
  const beneath = (base: string, ...parts: string[]) => {
    const relative = path.relative(path.join(base, ...parts), real);
    return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  };
  const nativeBin = (name: string) => at('.local', 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
  const hasSequence = (...parts: string[]) => lower.some((_, i) => parts.every((part, j) => lower[i + j] === part));
  if (type === 'codex' && segments.includes('standalone') && segments.includes('packages')) return { command: 'update', aliases: ['codex'] };
  if (type === 'claude' && (hasSequence('claude', 'versions') || (process.platform === 'win32' && nativeBin('claude')))) return { command: 'update', aliases: ['claude'] };
  if (type === 'opencode' && hasSequence('.opencode', 'bin') && filename === 'opencode') return { command: 'upgrade', aliases: ['opencode'] };
  if (type === 'kimi' && at('.kimi-code', 'bin', 'kimi' + (process.platform === 'win32' ? '.exe' : ''))) return { command: 'upgrade', aliases: ['kimi'], flags: ['--yes'] };
  if (type === 'traecli' && filename === 'traecli' && (beneath(realHome, '.local', 'share', 'traecli', 'releases') || atLocalAppData('Programs', 'TraeCLI', 'bin', 'traecli.exe'))) return { command: 'update', aliases: ['traecli'] };
  if (type === 'copilot' && nativeBin('copilot') && filename === 'copilot') return { command: 'update', aliases: ['copilot'] };
  if (type === 'cursor' && ['cursor-agent', 'agent'].includes(filename)
      && (beneath(realHome, '.local', 'share', 'cursor-agent', 'versions')
        || (process.platform === 'win32' && beneath(realLocalAppData, 'cursor-agent')))) return { command: 'update', aliases: ['agent', 'cursor-agent'] };
  if (type === 'antigravity' && (nativeBin('agy') || atLocalAppData('agy', 'bin', 'agy.exe'))) return { command: 'update', aliases: ['agy'] };
  if (type === 'hermes' && process.platform === 'win32'
      && (at('.hermes', 'bin', 'hermes.exe') || at('.hermes', 'bin', 'hermes.cmd'))
      && await fs.stat(path.join(home, '.hermes', 'hermes-agent', '.git')).catch(() => null)) {
    // Official source installer publishes here; the vendor updater independently
    // refuses package-owned bundles and uses the active source checkout.
    return { command: 'update', aliases: ['hermes'], flags: ['--yes'] };
  }
  if (type === 'hermes' && nativeBin('hermes') && process.platform !== 'win32') {
    // Source installation's official launcher targets its own checkout.
    const checkout = path.join(home, '.hermes', 'hermes-agent');
    try {
      if ((await fs.stat(real)).size > 8192) return null;
      const launcher = await fs.readFile(real, 'utf8');
      const lines = launcher.split(/\r?\n/);
      const durable = path.join(checkout, '.hermes', 'bin', 'hermes');
      const legacy = lines.includes(`exec "${path.join(checkout, 'venv', 'bin', 'python')}" "${path.join(checkout, 'hermes')}" "$@"`);
      // Current source installs publish a convenience launcher that forwards
      // to the checkout-owned durable launcher instead of pinning Python.
      const forwards = lines.some(line => [durable, `'${durable}'`, `"${durable}"`].some(target => line === `exec ${target} "$@"`))
        && !!await fs.stat(durable).catch(() => null);
      if ((legacy || forwards) && await fs.stat(path.join(checkout, '.git')).catch(() => null)) {
        return { command: 'update', aliases: ['hermes'], flags: ['--yes'] };
      }
    } catch { /* No verified managed checkout. */ }
  }
  return null;
}

export async function planCliUpgrade(type: LocalCliType, binPath: string): Promise<CliUpgradePlan> {
  let real: string;
  try { real = await fs.realpath(binPath); } catch { return unavailable('path_unresolved'); }
  if (process.platform === 'win32') {
    const launch = resolveCliCommand(binPath, []);
    const nodeEntry = launch.args[0];
    // The resolver also validates extension-less Node entrypoints by shebang.
    if (nodeEntry && launch.command !== binPath && launch.args.length === 1 && path.isAbsolute(nodeEntry)) {
      try { real = await fs.realpath(nodeEntry); } catch { return unavailable('path_unresolved'); }
    } else {
      real = await nativeNpmShimTarget(type, binPath) || real;
    }
  }
  const segments = real.split(path.sep);
  if (segments.some(s => s.endsWith('.app')) && segments.includes('Contents')) return unavailable('bundled_app');
  // ZCode's independent distribution installer uses a publisher-specific base URL;
  // its installed launcher contains no update source. Do not guess the URL or
  // use the separate desktop/server updater on this CLI.
  if (type === 'zcode') return unavailable('vendor_manual_only');
  if (process.platform === 'win32') {
    const owner = segments.findIndex((part, i) => part.toLowerCase() === 'packages' && segments[i - 1]?.toLowerCase() === 'winget');
    if (owner >= 0) {
      const id = type === 'claude' ? 'Anthropic.ClaudeCode' : type === 'copilot' ? 'GitHub.Copilot' : null;
      const expected = id && `${id}_Microsoft.Winget.Source_8wekyb3d8bbwe`;
      const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      const packages = await fs.realpath(path.join(local, 'Microsoft', 'WinGet', 'Packages')).catch(() => null);
      if (!expected || !packages || path.relative(packages, segments.slice(0, owner + 1).join(path.sep)) !== ''
          || segments[owner + 1]?.toLowerCase() !== expected.toLowerCase()) return unavailable('owner_mismatch');
      const winget = await whichBin('winget', { extraDirs: [path.join(local, 'Microsoft', 'WindowsApps')] });
      if (!winget) return unavailable('owner_tool_missing');
      return { method: 'winget', command: winget, args: ['upgrade', '--id', id!, '--exact', '--scope', 'user', '--source', 'winget', '--silent', '--disable-interactivity'] };
    }
  }
  // Homebrew owns its formula even when it wraps a global npm installation.
  const cellar = segments.indexOf('Cellar'); const cask = segments.indexOf('Caskroom');
  const owner = cellar >= 0 ? cellar : cask;
  const brewNames: Partial<Record<LocalCliType, readonly string[]>> = {
    codex: ['codex'], claude: ['claude-code'], opencode: ['opencode'], openclaw: ['openclaw'], kimi: ['kimi-code'], copilot: ['copilot-cli'],
    gemini: ['gemini-cli'],
  };
  if (owner >= 0 && brewNames[type]?.includes(segments[owner + 1])) {
    const brew = path.join(segments.slice(0, owner).join(path.sep), 'bin', 'brew');
    try { await fs.access(brew); return { method: 'brew', command: brew, args: ['upgrade', ...(cask >= 0 ? ['--cask'] : []), segments[owner + 1]] }; }
    catch { return unavailable('owner_tool_missing'); }
  }
  if (owner >= 0) return unavailable('owner_mismatch');
  // Package ownership is established by both package identity and its global layout.
  let dir = path.dirname(real);
  for (let depth = 0; depth < 8; depth++) {
    try {
      const manifest = path.join(dir, 'package.json');
      if ((await fs.stat(manifest)).size > MAX_PACKAGE_MANIFEST_BYTES) return unavailable('owner_unknown');
      const pkg = JSON.parse(await fs.readFile(manifest, 'utf8'));
      if (PACKAGES[type]?.includes(pkg.name)) {
        const parts = dir.split(path.sep); const nm = parts.lastIndexOf('node_modules');
        if (nm >= 0) {
          const parent = parts.slice(0, nm).join(path.sep) || path.parse(dir).root;
          const prefix = path.basename(parent) === 'lib' ? path.dirname(parent) : parent;
          // POSIX global bin is <prefix>/bin; Windows npm shims live at <prefix>.
          const expected = process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
          if (await fs.realpath(path.dirname(binPath)) !== await fs.realpath(expected)) return unavailable('owner_mismatch');
          const npm = await whichBin('npm', { extraDirs: [expected] });
          if (npm) return { method: 'npm', command: npm, args: ['install', '--global', `${pkg.name}@latest`, '--prefix', prefix, '--no-audit', '--no-fund',
            ...(type === 'mcode' ? MCODE_NPM_UPDATE_ARGS : [])] };
          return unavailable('owner_tool_missing');
        }
        return unavailable('owner_unknown');
      }
    } catch { /* bounded ancestor walk; no user content is returned */ }
    const parent = path.dirname(dir); if (parent === dir) break; dir = parent;
  }
  if (segments.includes('node_modules')) return unavailable('owner_mismatch');
  if (type === 'mcode') {
    const mcodeInstall = await findManagedMcode(real);
    if (!mcodeInstall) return unavailable('owner_unknown');
    const command = await mcodeInstallerCommand();
    return command ? { method: 'native', command, args: [], mcodeInstall } : unavailable('owner_tool_missing');
  }
  const native = await nativeUpgradeSpec(type, real);
  if (!native) return unavailable('owner_unknown');
  const { command, aliases, flags = [] } = native;
  const help = await runUpgradeCommand(binPath, ['--help'], 15_000, true);
  // Commander-style help can list aliases in one command token.
  const commandRow = new RegExp(`^[ \\t]*(?:[a-z][a-z0-9-]*\\|)*${command}(?:\\|[a-z][a-z0-9-]*)*(?:[ \\t]|$)`, 'm');
  if (!flags.length && help.ok && commandRow.test(help.text)) {
    return { method: 'native', command: binPath, args: [command] };
  }
  // Some native builds truncate root help. Require exact short usage; verify
  // an explicit noninteractive flag against the installed version as well.
  const detail = await runUpgradeCommand(binPath, [command, '--help'], 15_000, true);
  const usage = new RegExp(`^Usage:[ \\t]+(?:${aliases.join('|')})[ \\t]+(?:[a-z][a-z0-9-]*\\|)*${command}(?:\\|[a-z][a-z0-9-]*)*(?:[ \\t]|$)`, 'mi');
  const flagSupported = flags.every(flag => new RegExp(`(?:^|[\\s,])${flag}(?:[\\s,=]|$)`, 'm').test(detail.text));
  if (detail.ok && (usage.test(detail.text) || (help.ok && commandRow.test(help.text))) && flagSupported) {
    return { method: 'native', command: binPath, args: [command, ...flags] };
  }
  return unavailable('native_command_unverified');
}

function info(entry: LocalCliEntry, plan: CliUpgradePlan): CliUpgradeInfo {
  return { type: entry.type, version: entry.fullVersion || entry.version, can_upgrade: !!plan.command,
    method: plan.method, ...(plan.reason_code ? { reason_code: plan.reason_code } : {}) };
}
export async function getCliUpgradeInfo(type: LocalCliType): Promise<CliUpgradeInfo> {
  const entry = await resolveCli(type, { force: true });
  return info(entry, entry.path ? await planCliUpgrade(type, entry.path) : unavailable('path_missing'));
}
export function upgradeLocalCli(type: LocalCliType, onProgress?: ProgressListener): Promise<CliUpgradeResult> {
  const pending = inFlight.get(type);
  if (pending) {
    pending.subscribe(onProgress);
    return pending.result;
  }
  const operationId = ++operationCounter;
  const startedAt = performance.now();
  const elapsed = () => Math.floor(performance.now() - startedAt);
  const listeners = new Set<ProgressListener>();
  let phase: CliUpgradePhase = 'checking';
  const notify = (listener: ProgressListener) => {
    try { listener({ phase, elapsed_ms: elapsed() }); }
    catch { /* Progress delivery cannot change the maintenance outcome. */ }
  };
  const subscribe = (listener?: ProgressListener) => {
    if (!listener || listeners.has(listener)) return;
    listeners.add(listener);
    notify(listener);
  };
  const advance = (next: CliUpgradePhase) => {
    phase = next;
    for (const listener of [...listeners]) notify(listener);
  };
  const result = (async (): Promise<CliUpgradeOutcome> => {
    const entry = await resolveCli(type, { force: true });
    const plan = entry.path ? await planCliUpgrade(type, entry.path) : unavailable('path_missing');
    const metadata = info(entry, plan);
    if (!entry.path || !plan.command || !plan.args) return { ...metadata, ok: false, error_code: 'unavailable' };
    // An external installer may have changed the binding while help was probed.
    const fresh = await resolveCli(type, { force: true });
    if (fresh.path !== entry.path || fresh.fullVersion !== entry.fullVersion || fresh.version !== entry.version) {
      return { ...metadata, ok: false, error_code: 'changed_installation' };
    }
    advance('upgrading');
    let result: Awaited<ReturnType<typeof runUpgradeCommand>>;
    let installerDirectory: string | undefined;
    try {
      if (plan.mcodeInstall) {
        installerDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-mcode-upgrade-'));
        const { args, env } = await prepareMcodeInstaller(installerDirectory, plan.mcodeInstall, entry.path);
        // The download can take time. Do not use a stale launcher or receipt.
        const real = await fs.realpath(entry.path).catch(() => null);
        const active = real && await findManagedMcode(real);
        if (!active || active.prefix !== plan.mcodeInstall.prefix || active.release !== plan.mcodeInstall.release
          || active.registry !== plan.mcodeInstall.registry) {
          return { ...metadata, ok: false, error_code: 'changed_installation' };
        }
        result = await runUpgradeCommand(plan.command, args, 10 * 60_000, 'failure', env);
      } else {
        result = await runUpgradeCommand(plan.command, plan.args, 10 * 60_000, 'failure');
      }
    } catch {
      result = { ok: false, text: '', error: 'failed' };
    } finally {
      if (installerDirectory) await fs.rm(installerDirectory, { recursive: true, force: true }).catch(() => {});
    }
    invalidateCache(type);
    if (!result.ok) {
      // Only explicit maintenance logs one bounded receipt. Capability probes
      // remain quiet; paths, arguments, output and raw errors are never logged.
      log.warn('CLI upgrade command failed', {
        cli: type, method: plan.method, reason: result.error || 'failed',
        ...(result.diagnostic || { phase: 'limit' }),
      });
      return { ...metadata, ok: false, error_code: result.error || 'failed',
        ...(result.error_detail ? { error_detail: result.error_detail } : {}) };
    }
    // Verify the original entry point, not a newly discovered higher-priority install.
    advance('verifying');
    const probe = await detectVersionResult(entry.path);
    if (probe.status !== 'success' || checkMinVersion(type, probe.version)
      || (entry.version && !cliVersionAtLeast(probe.version, entry.version))) {
      return { ...metadata, ok: false, error_code: 'verification_failed' };
    }
    const after = await resolveCli(type, { force: true });
    if (after.path !== entry.path || after.version !== probe.version || !after.available) {
      return { ...metadata, ok: false, error_code: 'changed_installation' };
    }
    // A successful updater may be a no-op. Compare verified versions only
    // after all health/identity checks, preserving prerelease distinctions.
    const current = info(after, plan);
    return { ...current, ok: true, outcome: metadata.version === current.version ? 'up_to_date' : 'upgraded', entry: after };
  })().then(outcome => ({ ...outcome, operation_id: operationId, duration_ms: elapsed() }));
  const job = { result, subscribe };
  inFlight.set(type, job);
  void result.finally(() => { if (inFlight.get(type) === job) inFlight.delete(type); }).catch(() => {});
  subscribe(onProgress);
  return result;
}
