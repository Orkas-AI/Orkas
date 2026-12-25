import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchAndReadWithTimeout } from '../../util/abort.js';
import { buildCliSpawnEnv } from './spawn-command.js';

export const MCODE_PACKAGE = '@minimax-ai/code';
const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const REGISTRIES = [PUBLIC_REGISTRY, 'https://registry.npmmirror.com/'];
// The vendor requires the optional native SQLite binding and these two lifecycle scripts.
export const MCODE_NPM_UPDATE_ARGS = ['--registry', PUBLIC_REGISTRY, '--include=optional',
  '--ignore-scripts=false', `--allow-scripts=${MCODE_PACKAGE},better-sqlite3`, '--foreground-scripts'];
const MAX_INSTALLER_BYTES = 256 * 1024;

export interface McodeInstall {
  prefix: string;
  registry: string;
  release: string;
}

async function readSmallFile(file: string, limit = 8192): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid MCode installation file');
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > limit) throw new Error('Invalid MCode installation file');
    return bytes.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The official bootstrap owns a stable launcher, receipt and release pointer. */
export async function findManagedMcode(realBin: string): Promise<McodeInstall | null> {
  const windows = process.platform === 'win32';
  const directory = path.dirname(realBin);
  const prefix = windows ? directory : path.dirname(directory);
  if (windows ? path.basename(realBin).toLowerCase() !== 'mcode.cmd'
    : path.basename(directory) !== 'bin' || path.basename(realBin) !== 'mcode') return null;

  try {
    const launcher = await readSmallFile(realBin);
    const target = windows ? 'CALL "%~dp0releases\\%MCODE_RELEASE%\\.mcode-launcher.cmd" %*'
      : 'exec "$root/releases/$release/.mcode-launcher" "$@"';
    if (!launcher.split(/\r?\n/).includes(target)) return null;
    const receipt = JSON.parse((await readSmallFile(path.join(prefix, 'install.json'))).replace(/^\uFEFF/, ''));
    if (receipt.schemaVersion !== 2 || receipt.layoutVersion !== 2
      || receipt.product !== 'minimax-code' || receipt.updateOwner !== 'npm-prefix'
      || receipt.packageManager !== 'npm' || receipt.packageName !== MCODE_PACKAGE
      || receipt.distTag !== 'latest' || receipt.releasesDirectory !== 'releases' || receipt.currentFile !== 'current'
      || !REGISTRIES.includes(receipt.registry) || !path.isAbsolute(receipt.prefix)
      || path.relative(prefix, await fs.realpath(receipt.prefix)) !== '') return null;

    const release = (await readSmallFile(path.join(prefix, 'current'), 256)).trim();
    if (!/^[a-z\d][a-z\d._-]*$/i.test(release)) return null;
    const versionDirectory = path.join(prefix, 'releases', release);
    if (path.relative(versionDirectory, await fs.realpath(versionDirectory)) !== '') return null;
    const manifest = path.join(versionDirectory, ...(windows ? [] : ['lib']), 'node_modules', MCODE_PACKAGE, 'package.json');
    if (path.relative(manifest, await fs.realpath(manifest)) !== '') return null;
    const pkg = JSON.parse(await readSmallFile(manifest, MAX_INSTALLER_BYTES));
    return pkg.name === MCODE_PACKAGE ? { prefix, registry: receipt.registry, release } : null;
  } catch {
    return null;
  }
}

export async function mcodeInstallerCommand(): Promise<string | null> {
  const command = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/bin/bash';
  if (!path.isAbsolute(command)) return null;
  return fs.access(command).then(() => command, () => null);
}

export async function prepareMcodeInstaller(directory: string, install: McodeInstall, bin: string): Promise<{
  args: string[];
  env: NodeJS.ProcessEnv;
}> {
  // `mcode update` exits without applying the change when stdio is not a TTY.
  // Rerun the same vendor bootstrap, which stages and activates its own release.
  const windows = process.platform === 'win32';
  const name = windows ? 'install.ps1' : 'install.sh';
  const file = path.join(directory, name);
  await fetchAndReadWithTimeout(`https://filecdn.minimax.chat/public/${name}`, {
    redirect: 'error', credentials: 'omit',
  }, 30_000, null, 'MCode installer download timed out', async response => {
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new Error('MCode installer download failed');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_INSTALLER_BYTES) throw new Error('MCode installer download is too large');
        chunks.push(value);
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    const script = Buffer.concat(chunks, size);
    if (!(windows ? /^\uFEFF?<#/ : /^#![^\r\n]*\bbash\b/).test(script.toString('utf8', 0, 128))) {
      throw new Error('Invalid MCode installer');
    }
    await fs.writeFile(file, script, { flag: 'wx', mode: 0o600 });
  });

  const env = buildCliSpawnEnv(bin);
  for (const key of Object.keys(env)) {
    if (/^(?:MCODE_|BASH_ENV$|ENV$)/i.test(key)) delete env[key];
  }
  env.MCODE_INSTALL_DIR = install.prefix;
  env.MCODE_NPM_REGISTRY = install.registry;
  env.MCODE_NO_MODIFY_PATH = '1';
  return {
    env,
    args: windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', file] : [file],
  };
}
