/**
 * Device-local connector runtime for official user-authorized provider CLIs.
 *
 * The registry, installation, preferences and credentials are device-local. Every device must
 * install and authorize its own CLI profile.
 */
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app, shell } from 'electron';

import { t } from '../../i18n';
import { createLogger } from '../../logger';
import * as paths from '../../paths';
import { resolveBackgroundNodeRuntime, withBackgroundNodeEnv } from '../../util/background-node';
import { bundledNpxCli } from '../../util/bundled-runtime';
import { buildChildProxyEnvironment } from '../../util/proxy-dispatcher';
import { safeLocalCliAuthUrl } from '../../util/window-security';
import { getLanguageForUser } from '../config';
import { registerUserSwitchHook } from '../user-switch-hooks';
import { buildSandboxEnv, killProcessTree } from '../../../core-agent/src/sandbox/executor';
import {
  startInteractiveCliSession,
  waitInteractiveCliSession,
} from '../../model/core-agent/interactive-cli-sessions';
import { LOCAL_CLI_MANIFESTS } from './local-cli-manifest';
import { localCliAuthDiagnostic } from './local-cli-auth-error';
import { WPS365_EXECUTABLE, WPS365_VERSION, wps365NativeAsset } from './wps365-manifest';
import {
  installWps365Native, wps365ApplicationBound, wps365NativeEnvironment, wps365ProxyEnvironment,
  wps365VerifiedExecutable,
} from './wps365-runtime';
import type { CatalogEntry, LocalCliConfig, NpmLocalCliConfig, Transport } from './types';

export { LOCAL_CLI_MANIFESTS } from './local-cli-manifest';

const LOCAL_CLI_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const log = createLogger('connectors:local-cli');
const LOCAL_CLI_INSTALL_ERROR_CODES = new Set([
  'local_cli_runtime_missing',
  'local_cli_install_registry_unavailable',
  'local_cli_install_integrity_mismatch',
  'local_cli_install_timeout',
  'local_cli_install_failed',
]);

export interface LocalCliInstallStatus {
  installed: boolean;
  runtime_ready: boolean;
  package_name: string;
  package_version: string;
  executable: string;
}

interface LocalCliInstallRunResult {
  exitCode: number | null;
  stderr: string;
  timedOut?: boolean;
  spawnCode?: string;
  signal?: string;
}

function knownSystemCode(value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(os.constants.errno, value) ? value : undefined;
}

interface LocalCliInstallRunOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}

type LocalCliInstallRunner = (options: LocalCliInstallRunOptions) => Promise<LocalCliInstallRunResult>;

function localCliError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function pcDirForChild(): string {
  return app?.isPackaged
    ? paths.PC_ROOT.replace(/\bapp\.asar\b/, 'app.asar.unpacked')
    : paths.PC_ROOT;
}

function requireLocalCli(entry: CatalogEntry): LocalCliConfig {
  if (entry.auth_mode !== 'local_cli' || !entry.local_cli) {
    throw new Error(`catalog entry ${entry.id} is not an official local-CLI connector`);
  }
  const actual = entry.local_cli;
  if (actual.provider === 'wps365') {
    if (entry.id !== 'wps365' || actual.package_name !== WPS365_EXECUTABLE
      || actual.package_version !== WPS365_VERSION || actual.executable !== WPS365_EXECUTABLE
      || actual.allowed_domains.length !== 0) throw new Error('local_cli_manifest_mismatch:wps365');
    return actual;
  }
  const manifest = LOCAL_CLI_MANIFESTS[actual.provider];
  const exact = (
    actual.package_name === manifest.package_name
    && actual.package_version === manifest.package_version
    && actual.package_integrity === manifest.package_integrity
    && actual.executable === manifest.executable
    && JSON.stringify(actual.allowed_domains) === JSON.stringify(manifest.allowed_domains)
  );
  if (!exact) throw new Error(`local_cli_manifest_mismatch:${entry.id}`);
  if (actual.provider === 'lark' && !['feishu', 'lark'].includes(actual.brand || '')) {
    throw new Error(`local_cli_brand_missing:${entry.id}`);
  }
  return actual;
}

export function localCliRuntimeDir(uid: string, catalogId: string): string {
  const safeId = String(catalogId || '').trim();
  if (!/^[a-z0-9_-]+$/.test(safeId)) throw new Error('invalid local CLI catalog id');
  return path.join(paths.userLocalConfigDir(uid), 'connector-cli', safeId);
}

export function localCliProfileName(uid: string, catalogId: string): string {
  const digest = crypto.createHash('sha256')
    .update(`${String(uid)}\0${String(catalogId)}`)
    .digest('hex')
    .slice(0, 16);
  return `orkas-${digest}`;
}

/** Read-only recovery state; the renderer receives no scope list or profile data. */
export function localCliReauthorizationRequired(uid: string, catalogId: string): boolean {
  return localCliMissingPermissions(uid, catalogId) !== null;
}

/** Only missing scope identifiers may cross IPC; never return granted scopes or identities. */
export function localCliMissingPermissions(uid: string, catalogId: string): string[] | null {
  return localCliPermissionRecovery(uid, catalogId).missingPermissions;
}

/** One bounded local read for both consent and advisory state. Only closed
 * recovery kinds and missing user scopes cross IPC, never provider details. */
export function localCliPermissionRecovery(uid: string, catalogId: string): {
  missingPermissions: string[] | null; accessAdvisories: string[];
} {
  const empty = { missingPermissions: null, accessAdvisories: [] };
  if (!uid || !['feishu', 'lark', 'dingtalk', 'wecom', 'xero'].includes(catalogId)) return empty;
  const contract = require(path.join(pcDirForChild(), 'bin/local-cli-permissions.cjs')) as {
    readPermissionRequest: (env: Record<string, string>) => { scopes: string[]; pat_scopes?: string[];
      missing_scope_overflow?: boolean; admin_required?: boolean; plan_missing?: boolean;
      connector_level?: boolean; identity_denied?: boolean } | null;
    larkAccessIssues: (pending: unknown) => Array<{ recovery: string; scopes?: string[] }>;
  };
  const pending = contract.readPermissionRequest({
    ORKAS_LOCAL_CLI_RUNTIME_DIR: localCliRuntimeDir(uid, catalogId),
    ORKAS_LOCAL_CLI_PROFILE: localCliProfileName(uid, catalogId),
  });
  if (!pending) return empty;
  if (catalogId === 'feishu' || catalogId === 'lark') {
    const issues = contract.larkAccessIssues(pending).filter(issue => issue.recovery === 'check_app_permissions');
    return {
      missingPermissions: pending.scopes.length || issues.length || pending.missing_scope_overflow
        ? [...new Set([...pending.scopes, ...issues.flatMap(issue => issue.scopes || [])])].sort() : null,
      accessAdvisories: [],
    };
  }
  const missing = [...new Set([...pending.scopes, ...(pending.pat_scopes || [])])].sort();
  return { missingPermissions: catalogId === 'xero' || missing.length || pending.admin_required
    || pending.plan_missing || pending.connector_level || pending.identity_denied ? missing : null, accessAdvisories: [] };
}

const permissionChecks = new Map<string, { checkedAt: number; running?: Promise<void>; abort: AbortController }>();
const PERMISSION_CHECK_TTL_MS = 60_000;
registerUserSwitchHook('connector-permission-checks', () => {
  for (const state of permissionChecks.values()) state.abort.abort();
  permissionChecks.clear();
});

/** Called by the Connectors page and the completed authorization flow, never on a timer.
 * Missing access is advisory and never rewrites the connector's usable status. */
export async function checkLocalCliPermissions(
  uid: string, entry: CatalogEntry, force = false, runner: LocalCliInstallRunner = runLocalCliProcess,
): Promise<void> {
  if (!uid || !['lark', 'dingtalk', 'wecom'].includes(entry.local_cli?.provider || '')
    || !localCliInstallStatus(uid, entry).installed) return;
  const key = JSON.stringify([uid, entry.id]);
  const prior = permissionChecks.get(key);
  if (prior?.running) {
    await prior.running;
    // A refresh after consent must observe the new grant, not reuse a check
    // which started before the user granted it.
    if (!force || prior.abort.signal.aborted) return;
  }
  if (!force && prior && Date.now() - prior.checkedAt < PERMISSION_CHECK_TTL_MS) return;
  const state: { checkedAt: number; running?: Promise<void>; abort: AbortController } = {
    checkedAt: Date.now(), abort: new AbortController(),
  };
  const run = (async () => {
    try {
      const proxyEnv = await buildChildProxyEnvironment();
      // The user may disconnect while proxy setup is pending. Do not recreate its runtime.
      if (state.abort.signal.aborted || !localCliInstallStatus(uid, entry).installed) return;
      const result = await runner({
        command: resolveBackgroundNodeRuntime().executable,
        args: [path.join(pcDirForChild(), 'bin/local-cli-auth.cjs')],
        cwd: localCliRuntimeDir(uid, entry.id),
        env: buildSandboxEnv({ ...localCliEnv(uid, entry), ...proxyEnv, ORKAS_LOCAL_CLI_CHECK_PERMISSIONS_ONLY: '1' }),
        timeoutMs: 60_000,
        signal: state.abort.signal,
      });
      if (!state.abort.signal.aborted && (result.timedOut || result.exitCode !== 0)) {
        log.warn('permission_check_unavailable', {
          catalog_id: entry.id, status: result.timedOut ? 'timeout' : 'exit', exit_code: result.exitCode,
        });
      }
    } catch {
      // Preserve the last known permission state; provider output may contain credentials.
      if (!state.abort.signal.aborted) log.warn('permission_check_unavailable', {
        catalog_id: entry.id, status: 'exception',
      });
    }
  })();
  state.running = run;
  permissionChecks.set(key, state);
  try { await run; } finally { state.running = undefined; state.checkedAt = Date.now(); }
}

function localCliEnv(uid: string, entry: CatalogEntry, config = requireLocalCli(entry)): Record<string, string> {
  if (config.provider === 'wps365') return wps365NativeEnvironment(localCliRuntimeDir(uid, entry.id));
  const runtime = resolveBackgroundNodeRuntime();
  const npxCli = bundledNpxCli();
  if (!npxCli) throw Object.assign(new Error('Bundled npx runtime is required for local CLI connectors.'), {
    code: 'E_BUNDLED_NPX_MISSING',
  });
  const runtimeDir = localCliRuntimeDir(uid, entry.id);
  const workDir = path.join(runtimeDir, 'work');
  const profile = localCliProfileName(uid, entry.id);
  const npmCacheDir = path.join(runtimeDir, 'npm-cache');
  const lang = getLanguageForUser(uid);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  return withBackgroundNodeEnv({
    // npm lifecycle scripts and Windows command shims invoke bare `node`.
    // Keep their runtime aligned with the explicitly selected helper runtime.
    PATH: [path.dirname(runtime.executable), buildSandboxEnv(undefined).PATH].join(path.delimiter),
    ORKAS_LOCAL_CLI_PROVIDER: config.provider,
    ORKAS_LOCAL_CLI_BRAND: config.brand || '',
    ORKAS_LOCAL_CLI_PACKAGE: `${config.package_name}@${config.package_version}`,
    ORKAS_LOCAL_CLI_PACKAGE_INTEGRITY: config.package_integrity,
    ORKAS_LOCAL_CLI_EXECUTABLE: config.executable,
    ORKAS_LOCAL_CLI_ALLOWED_DOMAINS_JSON: JSON.stringify(config.allowed_domains),
    ORKAS_LOCAL_CLI_NPX_CLI: npxCli,
    ORKAS_LOCAL_CLI_RUNTIME_DIR: runtimeDir,
    ORKAS_LOCAL_CLI_WORK_DIR: workDir,
    ORKAS_LOCAL_CLI_INTEGRITY_MARKER: path.join(runtimeDir, '.orkas-cli-integrity.json'),
    ORKAS_LOCAL_CLI_PROFILE: profile,
    ORKAS_UI_LANG: lang,
    ORKAS_LOCAL_CLI_MESSAGE_START: t('connectors.local_cli.auth_start', { cli: config.executable }, lang),
    ORKAS_LOCAL_CLI_MESSAGE_DONE: t('connectors.local_cli.auth_done', undefined, lang),
    ORKAS_LOCAL_CLI_ALLOWED_FILE_ROOTS_JSON: JSON.stringify([
      paths.DEFAULT_USER_WORKSPACE,
      paths.userChatAttachmentsDir(uid),
      paths.userChatAttachmentDraftsDir(uid),
      paths.userToolResultsDir(uid),
    ]),
    WECOM_CLI_CONFIG_DIR: runtimeDir,
    WECOM_CLI_TMP_DIR: path.join(runtimeDir, 'tmp'),
    WECOM_CLI_LOG_DIR: path.join(runtimeDir, 'logs'),
    LARKSUITE_CLI_CONFIG_DIR: runtimeDir,
    DWS_CONFIG_DIR: runtimeDir,
    DWS_AGENT_PRODUCT: 'Orkas',
    DWS_AUDIT: '1',
    DWS_RUNTIME_CONTENT_SCAN: '1',
    DWS_RUNTIME_CONTENT_SCAN_ENFORCE: '1',
    NO_UPDATE_NOTIFIER: '1',
    NPM_CONFIG_CACHE: npmCacheDir,
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    npm_config_cache: npmCacheDir,
    npm_config_update_notifier: 'false',
  }, runtime);
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function hasExactInstalledPackage(runtimeDir: string, config: NpmLocalCliConfig): boolean {
  const marker = readJsonObject(path.join(runtimeDir, '.orkas-cli-integrity.json'));
  const packageSpec = `${config.package_name}@${config.package_version}`;
  if (marker?.package !== packageSpec || marker?.integrity !== config.package_integrity) return false;

  const npxRoot = path.join(runtimeDir, 'npm-cache', '_npx');
  let installs: fs.Dirent[] = [];
  try { installs = fs.readdirSync(npxRoot, { withFileTypes: true }); }
  catch { return false; }
  const packageSegments = config.package_name.split('/');
  for (const install of installs) {
    if (!install.isDirectory()) continue;
    const packageDir = path.join(npxRoot, install.name, 'node_modules', ...packageSegments);
    const packageJson = readJsonObject(path.join(packageDir, 'package.json'));
    if (packageJson?.name !== config.package_name || packageJson?.version !== config.package_version) continue;
    const bin = packageJson.bin;
    const relativeBin = typeof bin === 'string'
      ? bin
      : (bin && typeof bin === 'object' && !Array.isArray(bin)
        ? (bin as Record<string, unknown>)[config.executable]
        : undefined);
    if (typeof relativeBin !== 'string' || !relativeBin) continue;
    const executable = path.resolve(packageDir, relativeBin);
    const relative = path.relative(packageDir, executable);
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    try {
      if (fs.statSync(executable).isFile()) return true;
    } catch { /* try another npx cache entry */ }
  }
  return false;
}

function installedPreviousXero(runtimeDir: string, config: NpmLocalCliConfig): NpmLocalCliConfig | undefined {
  if (config.provider !== 'xero') return undefined;
  const previous = { ...config, package_version: '0.0.7',
    package_integrity: 'sha512-H0GITjyzP7Zek/6zinvpOjY/Ed7nyf21c9n+hzi81lTFrRp/foMRwL6Gx7IktsOyeo0DSJ4Y/y6VqNrwyiodEA==' };
  return hasExactInstalledPackage(runtimeDir, previous) ? previous : undefined;
}

export function localCliInstallStatus(uid: string, entry: CatalogEntry): LocalCliInstallStatus {
  const config = requireLocalCli(entry);
  if (config.provider === 'wps365') {
    return {
      installed: !!wps365VerifiedExecutable(localCliRuntimeDir(uid, entry.id)),
      runtime_ready: !!wps365NativeAsset(),
      package_name: config.package_name, package_version: config.package_version, executable: config.executable,
    };
  }
  let runtimeReady = false;
  try {
    runtimeReady = !!resolveBackgroundNodeRuntime().executable && !!bundledNpxCli();
  } catch { /* surfaced as a stable renderer-safe status */ }
  return {
    installed: runtimeReady && hasExactInstalledPackage(localCliRuntimeDir(uid, entry.id), config),
    runtime_ready: runtimeReady,
    package_name: config.package_name,
    package_version: config.package_version,
    executable: config.executable,
  };
}

function runLocalCliProcess(options: LocalCliInstallRunOptions): Promise<LocalCliInstallRunResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) { resolve({ exitCode: null, stderr: '' }); return; }
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let terminating = false;
    let cleanupPending = false;
    let closed = false;
    let closeCode: number | null = null;
    let spawnCode: string | undefined;
    let closeSignal: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const finish = (exitCode: number | null) => {
      if (settled || cleanupPending) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      resolve({ exitCode, stderr, timedOut, ...(spawnCode ? { spawnCode } : {}),
        ...(closeSignal ? { signal: closeSignal } : {}) });
    };
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += String(chunk).slice(0, 64 * 1024 - stderr.length);
    });
    child.once('error', (error) => {
      spawnCode = knownSystemCode((error as NodeJS.ErrnoException)?.code);
      stderr = String(error && error.message ? error.message : error).slice(0, 64 * 1024);
      finish(null);
    });
    child.once('close', (code, signal) => {
      closed = true;
      closeCode = code;
      if (signal && Object.hasOwn(os.constants.signals, signal)) closeSignal = signal;
      finish(code);
    });
    const abort = () => {
      if (settled || terminating) return;
      terminating = true;
      cleanupPending = true;
      clearTimeout(timer);
      // The root can close before the Windows helper finishes its descendant
      // sweep. Keep ownership until that receipt and the child's close event.
      // The helper has a five-second deadline; retain a bounded settlement tail.
      timer = setTimeout(() => { cleanupPending = false; finish(null); }, 6000);
      timer.unref?.();
      const cleanupComplete = () => {
        cleanupPending = false;
        if (closed) finish(closeCode);
      };
      try { killProcessTree(child, 'SIGKILL', { onComplete: cleanupComplete }); }
      catch { cleanupComplete(); }
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { timedOut = true; abort(); }, options.timeoutMs);
    timer.unref?.();
  });
}

function classifyLocalCliInstallError(result: LocalCliInstallRunResult): string {
  if (result.timedOut) return 'local_cli_install_timeout';
  const stderr = String(result.stderr || '').toLowerCase();
  if (stderr.includes('does not match') || stderr.includes('integrity mismatch')) {
    return 'local_cli_install_integrity_mismatch';
  }
  if (stderr.includes('unable to verify') || stderr.includes('integrity verifier is unavailable')) {
    return 'local_cli_install_registry_unavailable';
  }
  return 'local_cli_install_failed';
}

const localCliInstallLocks = new Map<string, Promise<LocalCliInstallStatus>>();

/** Download the exact reviewed CLI into the connector-owned npm cache. Never installs globally. */
export function installLocalCli(
  uid: string,
  entry: CatalogEntry,
  options: { runHelper?: LocalCliInstallRunner } = {},
): Promise<LocalCliInstallStatus> {
  const config = requireLocalCli(entry);
  const key = `${uid}\0${entry.id}`;
  const active = localCliInstallLocks.get(key);
  if (active) return active;
  // One bounded local receipt per failed install, including coalesced callers.
  // Never retain installer output, paths, account identity or untrusted codes.
  let phase = 'preflight';
  let processResult: LocalCliInstallRunResult | undefined;
  const task = (async () => {
    const before = localCliInstallStatus(uid, entry);
    if (before.installed) return before;
    if (!before.runtime_ready) throw localCliError('local_cli_runtime_missing');
    if (config.provider === 'wps365') {
      phase = 'execute';
      await installWps365Native(localCliRuntimeDir(uid, entry.id));
      phase = 'verify';
      const status = localCliInstallStatus(uid, entry);
      if (!status.installed) throw localCliError('local_cli_install_failed');
      return status;
    }

    const runtime = resolveBackgroundNodeRuntime();
    phase = 'proxy';
    const proxyEnv = await buildChildProxyEnvironment();
    phase = 'cache_cleanup';
    const cwd = localCliRuntimeDir(uid, entry.id);
    // A prior interrupted or tampered npx extraction must not poison every retry. These paths are
    // fully connector-owned; credentials/config elsewhere in runtimeDir are deliberately kept.
    if (!installedPreviousXero(cwd, config)) {
      fs.rmSync(path.join(cwd, 'npm-cache', '_npx'), { recursive: true, force: true });
      fs.rmSync(path.join(cwd, '.orkas-cli-integrity.json'), { force: true });
    }
    phase = 'environment';
    const env = buildSandboxEnv({
      ...localCliEnv(uid, entry),
      ...proxyEnv,
      ORKAS_LOCAL_CLI_INSTALL_ONLY: '1',
    });
    phase = 'execute';
    const result = await (options.runHelper || runLocalCliProcess)({
      command: runtime.executable,
      args: [path.join(pcDirForChild(), 'bin/local-cli-auth.cjs')],
      cwd,
      env,
      timeoutMs: LOCAL_CLI_INSTALL_TIMEOUT_MS,
    });
    processResult = result;
    if (result.timedOut || result.exitCode !== 0) throw localCliError(classifyLocalCliInstallError(result));
    phase = 'verify';
    const after = localCliInstallStatus(uid, entry);
    if (!after.installed) throw localCliError('local_cli_install_failed');
    return after;
  })().catch((error: unknown) => {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';
    const errorCode = LOCAL_CLI_INSTALL_ERROR_CODES.has(code) ? code : 'local_cli_install_failed';
    const systemCode = knownSystemCode(code) || knownSystemCode(processResult?.spawnCode);
    const signal = processResult?.signal;
    log.warn('Official CLI installation failed', {
      provider: config.provider, phase, error_code: errorCode,
      ...(processResult ? { exit_code: Number.isSafeInteger(processResult.exitCode) ? processResult.exitCode : null } : {}),
      ...(systemCode ? { system_code: systemCode } : {}),
      ...(signal && Object.hasOwn(os.constants.signals, signal) ? { signal } : {}),
    });
    throw LOCAL_CLI_INSTALL_ERROR_CODES.has(code) ? error : localCliError(errorCode);
  }).finally(() => {
    localCliInstallLocks.delete(key);
  });
  localCliInstallLocks.set(key, task);
  return task;
}

export function localCliTransport(uid: string, entry: CatalogEntry, nativeProxyEnv?: Record<string, string>): Transport {
  const config = requireLocalCli(entry);
  const directory = localCliRuntimeDir(uid, entry.id);
  if (config.provider === 'wps365') {
    const command = wps365VerifiedExecutable(directory);
    if (!command) throw localCliError('local_cli_install_required');
    return { kind: 'stdio', command, args: ['mcp', 'serve'], cwd: directory,
      env: { ...wps365NativeEnvironment(directory), ...nativeProxyEnv } };
  }
  const runtime = resolveBackgroundNodeRuntime();
  const selected = installedPreviousXero(directory, config) || config;
  return {
    kind: 'stdio',
    command: runtime.executable,
    args: [path.join(pcDirForChild(), 'bin/local-cli-mcp-server.cjs')],
    cwd: directory,
    env: localCliEnv(uid, entry, selected),
  };
}

/** Open only an official local CLI authorization route in the system browser. */
export async function openLocalCliAuthorizationUrl(raw: unknown): Promise<void> {
  const target = safeLocalCliAuthUrl(raw);
  if (!target) throw localCliError('local_cli_auth_url_invalid');
  try {
    await shell.openExternal(target);
  } catch {
    throw localCliError('local_cli_auth_url_open_failed');
  }
}

export async function authorizeLocalCli(uid: string, entry: CatalogEntry): Promise<void> {
  const config = requireLocalCli(entry);
  if (!localCliInstallStatus(uid, entry).installed) throw localCliError('local_cli_install_required');
  const cwd = localCliRuntimeDir(uid, entry.id);
  const lang = getLanguageForUser(uid);
  const displayName = String(lang).startsWith('zh')
    ? (entry.display_name_zh || entry.display_name)
    : (entry.display_name_en || entry.display_name);
  if (config.provider === 'wps365') {
    const command = wps365VerifiedExecutable(cwd);
    if (!command) throw localCliError('local_cli_install_required');
    const env = { ...wps365NativeEnvironment(cwd), ...await wps365ProxyEnvironment() };
    const bound = await wps365ApplicationBound(command, cwd, env);
    const loginSteps = bound ? [['auth', 'login', '--device']] : [['config', 'init'], ['auth', 'login', '--device']];
    for (const args of loginSteps) {
      const session = startInteractiveCliSession({
        uid, command, args, cwd, sandboxEnv: env, presentation: 'browser_auth',
        purpose: t('connectors.local_cli.auth_purpose', { connector: displayName }, lang),
        maxLifetimeMs: 30 * 60 * 1000,
      });
      const terminal = await waitInteractiveCliSession(uid, session.session_id);
      if (terminal.status === 'closed') throw localCliError('user_cancelled');
      if (terminal.status !== 'exited' || terminal.exit_code !== 0) throw localCliError('local_cli_authorization_failed');
    }
    const result = await runLocalCliProcess({
      command, args: ['user', 'me', '--token-type', 'delegated'], cwd, env: buildSandboxEnv(env), timeoutMs: 30_000,
    });
    if (result.timedOut || result.exitCode !== 0) throw localCliError('local_cli_authorization_failed');
    return;
  }
  const runtime = resolveBackgroundNodeRuntime();
  const proxyEnv = await buildChildProxyEnvironment();
  const session = startInteractiveCliSession({
    uid,
    purpose: t('connectors.local_cli.auth_purpose', { connector: displayName }, lang),
    command: runtime.executable,
    args: [path.join(pcDirForChild(), 'bin/local-cli-auth.cjs')],
    cwd,
    // Connector authorization never grants a terminal. Xero additionally needs a setup form.
    presentation: config.provider === 'xero' ? 'connector_input' : 'browser_auth',
    sandboxEnv: { ...localCliEnv(uid, entry), ...proxyEnv },
    maxLifetimeMs: 30 * 60 * 1000,
  });
  const terminal = await waitInteractiveCliSession(uid, session.session_id);
  if (terminal.status !== 'exited' || terminal.exit_code !== 0) {
    const cancelled = terminal.status === 'closed';
    const diagnostic = localCliAuthDiagnostic(cancelled ? '' : terminal.output);
    if (!cancelled) log.warn('Official CLI authorization failed', {
      provider: config.provider, exit_code: terminal.exit_code,
      category: diagnostic.category, provider_exit_code: diagnostic.provider_exit_code,
      has_detail: !!diagnostic.detail,
    });
    throw Object.assign(new Error(`local_cli_authorization_failed:${config.provider}`), {
      code: cancelled ? 'user_cancelled' : 'local_cli_authorization_failed',
      ...(diagnostic.detail ? { authorization_detail: diagnostic.detail } : {}),
    });
  }
}

/** Provider logout is best-effort because some official CLIs only expose local config removal.
 *  The exact connector-owned directory is removed after logout; no parent/glob path is accepted. */
export async function removeLocalCliAuthorization(uid: string, entry: CatalogEntry): Promise<void> {
  permissionChecks.get(JSON.stringify([uid, entry.id]))?.abort.abort();
  permissionChecks.delete(JSON.stringify([uid, entry.id]));
  const config = requireLocalCli(entry);
  const runtimeDir = localCliRuntimeDir(uid, entry.id);
  if (config.provider === 'wps365') {
    const command = wps365VerifiedExecutable(runtimeDir);
    if (command) await runLocalCliProcess({
      command, args: ['auth', 'logout'], cwd: runtimeDir,
      env: buildSandboxEnv(wps365NativeEnvironment(runtimeDir)), timeoutMs: 30_000,
    });
    await fs.promises.rm(runtimeDir, { recursive: true, force: true });
    return;
  }
  const npxCli = bundledNpxCli();
  const runtime = resolveBackgroundNodeRuntime();
  const installed = installedPreviousXero(runtimeDir, config)
    || (localCliInstallStatus(uid, entry).installed ? config : undefined);
  if (npxCli && installed) {
    const profile = localCliProfileName(uid, entry.id);
    const providerCommands = config.provider === 'lark'
      ? [['auth', 'logout', '--profile', profile]]
      : config.provider === 'xero'
        ? [['logout', '--profile', profile], ['profile', 'remove', profile]]
        : [['auth', 'logout']];
    for (const providerArgs of providerCommands) {
      try {
        await runLocalCliProcess({
          command: runtime.executable,
          args: [npxCli, '--offline', '-y', `${installed.package_name}@${installed.package_version}`, ...providerArgs],
          cwd: runtimeDir,
          env: buildSandboxEnv(localCliEnv(uid, entry, installed)),
          timeoutMs: 30_000,
        });
      } catch { /* exact local cleanup below remains authoritative */ }
    }
  }
  try { await fs.promises.rm(runtimeDir, { recursive: true, force: true }); } catch { /* best effort */ }
}
