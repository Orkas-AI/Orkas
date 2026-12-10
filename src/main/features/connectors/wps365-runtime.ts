import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import AdmZip from 'adm-zip';
import { buildChildProxyEnvironment, downloadBinaryWithProxyPolicy, resolveProxyRouteForUrl } from '../../util/proxy-dispatcher';
import { buildSandboxEnv } from '../../../core-agent/src/sandbox/executor';
import { WPS365_EXECUTABLE, WPS365_VERSION, wps365NativeAsset } from './wps365-manifest';

const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
const MAX_PROCESS_OUTPUT = 64 * 1024;
const validationCache = new Map<string, { fingerprint: string; valid: boolean }>();
const downloadHosts = new Set(['open-docs.wpscdn.cn', 'github.com', 'release-assets.githubusercontent.com']);
const apiOrigins = ['https://openapi.wps.cn', 'https://open.wps.cn', 'https://open-docs.wpscdn.cn'];

function error(code: string) {
  return Object.assign(new Error(code), { code });
}

function sha256(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

function executableName() {
  return process.platform === 'win32' ? `${WPS365_EXECUTABLE}.exe` : WPS365_EXECUTABLE;
}

function binaryPath(directory: string) {
  return path.join(directory, WPS365_VERSION, executableName());
}

export function wps365VerifiedExecutable(directory: string): string | undefined {
  const asset = wps365NativeAsset();
  if (!asset) return undefined;
  const executable = binaryPath(directory);
  try {
    const stat = fs.lstatSync(executable);
    if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) return undefined;
    const fingerprint = [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
    const known = validationCache.get(executable);
    if (known?.fingerprint === fingerprint) return known.valid ? executable : undefined;
    const valid = sha256(fs.readFileSync(executable)) === asset.executableSha256;
    if (validationCache.size >= 128) validationCache.clear();
    validationCache.set(executable, { fingerprint, valid });
    return valid ? executable : undefined;
  } catch {
    validationCache.delete(executable);
    return undefined;
  }
}

function validDownloadUrl(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && downloadHosts.has(url.hostname);
}

export async function installWps365Native(directory: string): Promise<void> {
  const asset = wps365NativeAsset();
  if (!asset) throw error('local_cli_runtime_missing');
  if (wps365VerifiedExecutable(directory)) return;
  const versionPath = `v${WPS365_VERSION}/${asset.archive}`;
  let archive: Buffer | undefined;
  const signal = AbortSignal.timeout(10 * 60 * 1000);
  for (const source of [
    'https://open-docs.wpscdn.cn/cli/releases/download',
    'https://github.com/wps365-open/cli/releases/download',
  ]) {
    try {
      const result = await downloadBinaryWithProxyPolicy(`${source}/${versionPath}`, {
        label: 'WPS 365 CLI', signal, maxBytes: MAX_BUNDLE_BYTES, validateRedirectUrl: validDownloadUrl,
        retries: 0,
      });
      if (sha256(result.body) !== asset.archiveSha256) throw error('local_cli_install_integrity_mismatch');
      archive = result.body;
      break;
    } catch (failure) {
      if ((failure as { code?: string })?.code === 'local_cli_install_integrity_mismatch') throw failure;
      if (signal.aborted) throw error('local_cli_install_timeout');
    }
  }
  if (!archive) throw error('local_cli_install_failed');
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await fs.promises.mkdtemp(path.join(directory, '.download-'));
  try {
    const name = executableName();
    let executable: Buffer | undefined;
    if (asset.archive.endsWith('.zip')) {
      executable = new AdmZip(archive).getEntry(name)?.getData();
    } else {
      const bundle = path.join(staging, asset.archive);
      await fs.promises.writeFile(bundle, archive, { mode: 0o600 });
      const extracted = await promisify(execFile)('/usr/bin/tar', ['-xOzf', bundle, name], {
        encoding: 'buffer', timeout: 30_000, maxBuffer: MAX_BUNDLE_BYTES, windowsHide: true,
      });
      executable = extracted.stdout;
    }
    if (!executable || sha256(executable) !== asset.executableSha256) throw error('local_cli_install_integrity_mismatch');
    const temporary = path.join(staging, name);
    await fs.promises.writeFile(temporary, executable, { mode: 0o700 });
    const destination = binaryPath(directory);
    await fs.promises.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await fs.promises.rename(temporary, destination);
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

export function wps365NativeEnvironment(directory: string) {
  return {
    HOME: directory,
    WPS365_CONFIG_DIR: path.join(directory, 'profile'),
    WPS365_KEYRING_BACKEND: 'file',
    WPS365_AUTH: 'delegated',
    WPS365_TIMEOUT: '60s',
  };
}

export async function wps365ProxyEnvironment() {
  const supplied = await buildChildProxyEnvironment();
  if (supplied.ORKAS_PROXY_MODE === 'env') return supplied;
  for (const origin of apiOrigins) {
    if ((await resolveProxyRouteForUrl(origin)).kind !== 'direct') throw error('wps365_requires_explicit_proxy');
  }
  return {};
}

export async function wps365ApplicationBound(exe: string, cwd: string, env: Record<string, string>) {
  try {
    const { stdout } = await promisify(execFile)(exe, ['auth', 'status', '--output', 'json'], {
      cwd, env: buildSandboxEnv(env), encoding: 'utf8', timeout: 15_000, maxBuffer: MAX_PROCESS_OUTPUT, windowsHide: true,
    });
    const status = JSON.parse(stdout);
    return status?.client_id_configured === true && status?.client_secret_configured === true;
  } catch {
    throw error('local_cli_authorization_failed');
  }
}
