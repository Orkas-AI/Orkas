import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as spawnCommand from '../../../../src/main/features/local_agents/spawn-command';
import * as which from '../../../../src/main/features/local_agents/which';
import { planCliUpgrade, runUpgradeCommand, upgradeLocalCli } from '../../../../src/main/features/local_agents/upgrade';
import { invalidateCache } from '../../../../src/main/features/local_agents/registry';
import { findManagedMcode } from '../../../../src/main/features/local_agents/mcode-upgrade';
const warningLog = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({
  warn: warningLog, info: vi.fn(), debug: vi.fn(), error: vi.fn(),
}) }));
const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;
let root = ''; let previous: string | undefined;
function executable(file: string, source: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${TEST_NODE}\n${source}\n`); fs.chmodSync(file, 0o755); return file;
}
function managedMcode(prefix: string, windows: boolean) {
  const registry = 'https://registry.npmjs.org/';
  const bin = path.join(prefix, ...(windows ? ['mcode.cmd'] : ['bin', 'mcode']));
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, windows
    ? '@ECHO off\r\nSETLOCAL\r\nSET /P MCODE_RELEASE=<"%~dp0current"\r\nCALL "%~dp0releases\\%MCODE_RELEASE%\\.mcode-launcher.cmd" %*\r\n'
    : '#!/bin/sh\nroot=$(cd -- "$(dirname -- "$0")/.." && pwd -P)\nrelease=$(cat "$root/current")\nexec "$root/releases/$release/.mcode-launcher" "$@"\n', { mode: 0o700 });
  const receipt = { schemaVersion: 2, product: 'minimax-code', updateOwner: 'npm-prefix', packageManager: 'npm',
    packageName: '@minimax-ai/code', registry, distTag: 'latest', prefix, layoutVersion: 2, releasesDirectory: 'releases', currentFile: 'current' };
  fs.writeFileSync(path.join(prefix, 'install.json'), (windows ? '\uFEFF' : '') + JSON.stringify(receipt));
  function release(version: string) {
    const destination = path.join(prefix, 'releases', version);
    const packageRoot = path.join(destination, ...(windows ? [] : ['lib']), 'node_modules', '@minimax-ai/code');
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@minimax-ai/code', version }));
    if (windows) fs.writeFileSync(path.join(destination, '.mcode-launcher.cmd'), `@ECHO off\r\nECHO ${version}\r\n`);
    else executable(path.join(destination, '.mcode-launcher'), `console.log('${version}');`);
  }
  release('0.8.4');
  release('0.8.8');
  fs.writeFileSync(path.join(prefix, 'current'), '0.8.4\n');
  return { bin, prefix, registry, receipt };
}
beforeEach(() => { warningLog.mockClear(); root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-upgrade-')); previous = process.env.ORKAS_CODEX_PATH; invalidateCache(); });
afterEach(() => { vi.restoreAllMocks(); if (previous === undefined) delete process.env.ORKAS_CODEX_PATH; else process.env.ORKAS_CODEX_PATH = previous; invalidateCache(); fs.rmSync(root, { recursive: true, force: true }); });
describe('CLI maintenance failure evidence', () => {
  it('retains a safe spawn code without the missing path or raw error', async () => {
    const missing = path.join(root, process.platform === 'win32' ? 'private-missing.exe' : 'private-missing');
    const result = await runUpgradeCommand(missing, [], 3000);
    expect(result).toEqual({ ok: false, text: '', error: 'failed', diagnostic: { phase: 'spawn', spawn_code: 'ENOENT' } });
    expect(JSON.stringify(result)).not.toContain(missing);
    expect(warningLog).not.toHaveBeenCalled(); // Background capability probes never add warnings.
  });

  it('distinguishes a real updater exit from spawn failure without retaining output', async () => {
    const result = await runUpgradeCommand(TEST_NODE,
      ['-e', "process.stderr.write('PRIVATE_UPDATER_OUTPUT'); process.exit(7)"], 3000);
    expect(result).toEqual({ ok: false, text: '', error: 'failed', diagnostic: { phase: 'exit', exit_code: 7, signal: 'none' } });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_UPDATER_OUTPUT');
    expect(warningLog).not.toHaveBeenCalled();
  });

  it('returns bounded, redacted installer diagnostics only for explicit failed maintenance', async () => {
    const message = '\u001b[31mOpenClaw requires Node >=24.22.1; current: 24.13.0\u001b[0m\n'
      + 'Authorization: Bearer example-private-token\n'
      + 'token=example-secret\n/Users/test/private/install.log\nC:\\Users\\example\\install.log';
    const result = await runUpgradeCommand(TEST_NODE,
      ['-e', `process.stderr.write(${JSON.stringify(message)}); process.exit(7)`], 3000, 'failure');
    expect(result).toMatchObject({ ok: false, text: '', error: 'failed' });
    expect(result.error_detail).toContain('OpenClaw requires Node >=24.22.1; current: 24.13.0');
    for (const secret of ['\u001b', 'example-private-token', 'example-secret', '/Users/test', 'C:\\Users\\example']) {
      expect(result.error_detail).not.toContain(secret);
    }
    expect(warningLog).not.toHaveBeenCalled();
    const success = await runUpgradeCommand(TEST_NODE,
      ['-e', `process.stderr.write(${JSON.stringify(message)})`], 3000, 'failure');
    expect(success).toMatchObject({ ok: true, text: '' });
    expect(success).not.toHaveProperty('error_detail');
  });

  it('retains the terminal error after long output and supports stdout-only installers', async () => {
    for (const stream of ['stdout', 'stderr']) {
      const result = await runUpgradeCommand(TEST_NODE, ['-e',
        `process.${stream}.write('progress\\n'.repeat(10000) + 'Network unavailable: retry later'); process.exitCode = 1;`,
      ], 3000, 'failure');
      expect(result.error_detail).toContain('Network unavailable: retry later');
      expect(result.error_detail!.length).toBeLessThanOrEqual(8192);
      expect(result.text).toBe('');
    }
  });

  it.each([8191, 8192, 8193])('bounds a %i-character diagnostic without losing its final cause', async length => {
    const message = 'x'.repeat(length - 17) + 'Download refused.';
    const result = await runUpgradeCommand(TEST_NODE,
      ['-e', `process.stderr.write(${JSON.stringify(message)}); process.exitCode = 1;`], 3000, 'failure');
    expect(result).toMatchObject({ ok: false, error: 'failed', text: '' });
    expect(result.error_detail).toBe(length <= 8192 ? message : '…' + message.slice(-8191));
  });

  it.each([8189, 8190, 8191])('keeps Unicode intact when truncation meets a surrogate pair (%i trailing characters)', async trailing => {
    const message = 'prefix'.repeat(20) + '😀' + 'z'.repeat(trailing);
    const result = await runUpgradeCommand(TEST_NODE,
      ['-e', `process.stderr.write(${JSON.stringify(message)}); process.exitCode = 1;`], 3000, 'failure');
    const detail = result.error_detail!;
    expect(detail.length).toBeLessThanOrEqual(8192);
    expect(detail.startsWith('…')).toBe(true);
    // UTF-8 round-trip replaces lone surrogates, independently detecting damage.
    expect(Buffer.from(detail, 'utf8').toString('utf8')).toBe(detail);
    expect(detail.endsWith('z'.repeat(trailing))).toBe(true);
  });

  it.each([32767, 32768, 32769])('does not expose a credential crossing the %i-character capture boundary', async length => {
    const suffix = '\nInstallation refused';
    const secret = 'private'.repeat(Math.ceil(length / 7));
    const message = 'Authorization: Bearer ' + secret.slice(0, length - 22 - suffix.length) + suffix;
    expect(message.length).toBe(length);
    // Keep the fixture below Windows' command-line limit; the output itself is
    // deliberately larger than a safe process argument on that platform.
    const file = path.join(root, 'diagnostic.txt'); fs.writeFileSync(file, message);
    const result = await runUpgradeCommand(TEST_NODE,
      ['-e', `process.stderr.write(require('node:fs').readFileSync(${JSON.stringify(file)})); process.exitCode = 1;`], 3000, 'failure');
    expect(result.error_detail).toContain('Installation refused');
    expect(result.error_detail).not.toContain('private');
    expect(result.error_detail!.length).toBeLessThanOrEqual(8192);
  });

  it('decodes split UTF-8 and redacts split terminal escapes and credentials on both streams', async () => {
    const message = '\u001b[31m安装失败 😀\u001b[0m\nAuthorization: Bearer private-token\n';
    // One byte per write, spaced over event-loop turns, exercises partial UTF-8
    // sequences and redaction prefixes instead of relying on pipe chunk sizes.
    for (const stream of ['stdout', 'stderr']) {
      const result = await runUpgradeCommand(TEST_NODE, ['-e', `
const bytes = Buffer.from(${JSON.stringify(message)}); let index = 0;
const timer = setInterval(() => {
  process.${stream}.write(bytes.subarray(index, ++index));
  if (index === bytes.length) { clearInterval(timer); process.exitCode = 7; }
}, 2);`], 3000, 'failure');
      expect(result.error_detail).toContain('安装失败 😀');
      expect(result.error_detail).not.toContain('\u001b');
      expect(result.error_detail).not.toContain('private-token');
      expect(result.error_detail).not.toContain('�');
    }
  });

  it.each(['', ' \n\t\r ', '\u001b[31m\u001b[0m\u0000'])('provides a safe exit diagnostic for empty or invisible output (%j)', async output => {
    const result = await runUpgradeCommand(TEST_NODE,
      ['-e', `process.stderr.write(${JSON.stringify(output)}); process.exitCode = 7;`], 3000, 'failure');
    expect(result).toMatchObject({ ok: false, error: 'failed', error_detail: 'exit_code=7, signal=none' });
  });

  it('provides a safe user-visible diagnostic when an installer cannot spawn', async () => {
    const missing = path.join(root, 'private-missing');
    const result = await runUpgradeCommand(missing, [], 3000, 'failure');
    expect(result).toMatchObject({ ok: false, error: 'failed', error_detail: 'ENOENT' });
    expect(JSON.stringify(result)).not.toContain(missing);
  });

  it.each([1048575, 1048576, 1048577])('enforces the combined stdout/stderr byte budget at %i bytes', async bytes => {
    const result = await runUpgradeCommand(TEST_NODE, ['-e', `
process.stdout.write('progress\\n'.repeat(65536), () => {
  process.stderr.write('x'.repeat(${bytes} - 589824)); process.exitCode = 7;
});`], 5000, 'failure');
    expect(result).toMatchObject({ ok: false, text: '', error: bytes > 1048576 ? 'output_limit' : 'failed' });
    expect(result.error_detail?.length || 0).toBeLessThanOrEqual(8192);
  });

  it('preserves redacted evidence when a verbose installer hangs', async () => {
    const result = await runUpgradeCommand(TEST_NODE, ['-e', `
process.stderr.write('Download stalled\\nAuthorization: Bearer private-token\\n');
setInterval(() => {}, 1000);`], 1000, 'failure');
    expect(result).toMatchObject({ ok: false, error: 'timeout', text: '' });
    expect(result.error_detail).toContain('Download stalled');
    expect(result.error_detail).not.toContain('private-token');
  });
});

describe('CLI installation ownership', () => {
  it('binds the official MiniMax Code launcher to its active release and validated receipt', async () => {
    // Use the same canonical path form as the updater. In particular, the
    // hosted Windows runner may expose a short 8.3 path through its temp root.
    const prefix = await fs.promises.realpath(root);
    const { bin, registry, receipt } = managedMcode(prefix, process.platform === 'win32');
    const launcher = await fs.promises.realpath(bin);
    expect(await findManagedMcode(launcher)).toEqual({ prefix, registry, release: '0.8.4' });
    fs.writeFileSync(path.join(prefix, 'install.json'), JSON.stringify({ ...receipt, registry: 'https://example.test/' }));
    expect(await findManagedMcode(launcher)).toBeNull();
    fs.writeFileSync(path.join(prefix, 'install.json'), JSON.stringify(receipt));
    fs.writeFileSync(path.join(prefix, 'current'), '../another-install');
    expect(await findManagedMcode(launcher)).toBeNull();
    fs.writeFileSync(path.join(prefix, 'current'), '0.8.4');
    fs.writeFileSync(bin, 'unrelated wrapper');
    expect(await findManagedMcode(launcher)).toBeNull();
  });
  it.each([
    ['claude', '@anthropic-ai/claude-code', 'claude'],
    ['opencode', '@opencode/cli', 'opencode'],
    ['opencode', 'opencode-ai', 'opencode'],
  ] as const)('recognizes the official Windows npm native executable shim: %s %s', async (type, pkg, alias) => {
    const packageRoot = path.join(root, 'node_modules', pkg);
    const entry = executable(path.join(packageRoot, 'bin', alias + '.exe'), '');
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pkg, bin: { [alias]: 'bin/' + alias + '.exe' } }));
    const bin = path.join(root, alias + '.cmd');
    const header = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0'].join('\r\n');
    const target = path.relative(root, entry).split(path.sep).join('\\');
    const shim = header + '\r\n"%dp0%\\' + target + '"  %*\r\n';
    fs.writeFileSync(bin, shim);
    const npm = executable(path.join(root, 'npm.cmd'), '');
    vi.spyOn(spawnCommand, 'resolveCliCommand').mockReturnValue({ command: 'cmd.exe', args: ['/d', '/c', bin] });
    vi.spyOn(which, 'whichBin').mockResolvedValue(npm);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
      expect(await planCliUpgrade(type, bin)).toEqual({ method: 'npm', command: npm,
        args: ['install', '--global', pkg + '@latest', '--prefix', fs.realpathSync(root), '--no-audit', '--no-fund'] });
      // A nonstandard launcher must not upgrade an unrelated installed package.
      fs.writeFileSync(bin, shim + 'echo different command\r\n');
      expect(await planCliUpgrade(type, bin)).toEqual({ method: 'unavailable', reason_code: 'owner_unknown' });
      fs.writeFileSync(bin, shim);
      fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pkg, bin: { [alias]: 'bin/other.exe' } }));
      expect(await planCliUpgrade(type, bin)).toEqual({ method: 'unavailable', reason_code: 'owner_unknown' });
    } finally { Object.defineProperty(process, 'platform', descriptor); }
  });
  it.skipIf(process.platform === 'win32').each([
    ['dsh', '@deepseek-ai/dsh', 'dsh'],
    ['kimi', '@moonshot-ai/kimi-code', 'kimi'],
    ['copilot', '@github/copilot', 'copilot'],
    ['mcode', '@minimax-ai/code', 'mcode'],
    ['gemini', '@google/gemini-cli', 'gemini'],
  ] as const)('updates the owning npm prefix for %s', async (type, pkg, alias) => {
    const packageRoot = path.join(root, 'lib', 'node_modules', pkg);
    const entry = executable(path.join(packageRoot, 'bin', alias), '');
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pkg, bin: { [alias]: 'bin/' + alias } }));
    const npm = executable(path.join(root, 'bin', 'npm'), '');
    const bin = path.join(root, 'bin', alias);
    fs.symlinkSync(entry, bin);
    vi.spyOn(which, 'whichBin').mockResolvedValue(npm);
    const args = ['install', '--global', pkg + '@latest', '--prefix', fs.realpathSync(root), '--no-audit', '--no-fund'];
    if (type === 'mcode') args.push('--registry', 'https://registry.npmjs.org/', '--include=optional', '--ignore-scripts=false', '--allow-scripts=@minimax-ai/code,better-sqlite3', '--foreground-scripts');
    expect(await planCliUpgrade(type, bin)).toEqual({ method: 'npm', command: npm, args });
    vi.spyOn(which, 'whichBin').mockResolvedValue(null);
    expect(await planCliUpgrade(type, bin)).toEqual({ method: 'unavailable', reason_code: 'owner_tool_missing' });
  });
  it.skipIf(process.platform === 'win32').each([
    ['kimi', '.kimi-code/bin/kimi', 'upgrade', '--yes', 'kimi'],
    ['traecli', '.local/share/traecli/releases/current/traecli', 'update', '', 'traecli'],
    ['cursor', '.local/share/cursor-agent/versions/current/cursor-agent', 'update', '', 'agent'],
    ['copilot', '.local/bin/copilot', 'update', '', 'copilot'],
    ['antigravity', '.local/bin/agy', 'update', '', 'agy'],
    ['hermes', '.local/bin/hermes', 'update', '--yes', 'hermes'],
  ] as const)('uses only the advertised native command and verified ownership for %s', async (type, relative, command, flag, alias) => {
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    const help = `Usage: ${alias} ${command} [options]\n  ${flag}  noninteractive`;
    const source = `console.log(${JSON.stringify(help)});`;
    const bin = executable(path.join(root, relative), source);
    if (type === 'hermes') {
      const checkout = path.join(root, '.hermes', 'hermes-agent');
      fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
      // Create the exact official launcher with a controlled Python stand-in.
      const python = executable(path.join(checkout, 'venv', 'bin', 'python'), source);
      fs.writeFileSync(bin, `#!/bin/sh\nexec "${python}" "${path.join(checkout, 'hermes')}" "$@"\n`);
    }
    expect(await planCliUpgrade(type, bin)).toEqual({ method: 'native', command: bin, args: [command, ...(flag ? [flag] : [])] });
    const unknown = executable(path.join(root, 'unmanaged', alias), source);
    expect(await planCliUpgrade(type, unknown)).toEqual({ method: 'unavailable', reason_code: 'owner_unknown' });
  });
  it.skipIf(process.platform === 'win32')('supports the official Hermes durable source launcher without another checkout', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    const checkout = path.join(root, '.hermes', 'hermes-agent');
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
    const target = executable(path.join(checkout, '.hermes', 'bin', 'hermes'),
      'console.log("Usage: hermes update [options]\\n  --yes");');
    const bin = executable(path.join(root, '.local', 'bin', 'hermes'), '');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${target}" "$@"\n`);
    expect(await planCliUpgrade('hermes', bin)).toEqual({ method: 'native', command: bin, args: ['update', '--yes'] });
    const other = executable(path.join(root, 'other', 'hermes'), 'console.log("Usage: hermes update [options]\\n  --yes");');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${other}" "$@"\n`);
    expect(await planCliUpgrade('hermes', bin)).toEqual({ method: 'unavailable', reason_code: 'owner_unknown' });
  });
  it.skipIf(process.platform === 'win32')('keeps a real-sized OpenClaw manifest within the bounded package check', async () => {
    const pkg = 'openclaw';
    const packageRoot = path.join(root, 'lib', 'node_modules', pkg);
    const entry = executable(path.join(packageRoot, 'openclaw.mjs'), '');
    const manifest = path.join(packageRoot, 'package.json');
    fs.writeFileSync(manifest, JSON.stringify({ name: pkg, bin: { openclaw: 'openclaw.mjs' }, description: 'x'.repeat(75000) }));
    const npm = executable(path.join(root, 'bin', 'npm'), '');
    const bin = path.join(root, 'bin', 'openclaw'); fs.symlinkSync(entry, bin);
    vi.spyOn(which, 'whichBin').mockResolvedValue(npm);
    expect(await planCliUpgrade('openclaw', bin)).toMatchObject({ method: 'npm', command: npm,
      args: ['install', '--global', 'openclaw@latest', '--prefix', fs.realpathSync(root), '--no-audit', '--no-fund'] });
    fs.writeFileSync(manifest, JSON.stringify({ name: pkg, description: 'x'.repeat(256 * 1024) }));
    expect(await planCliUpgrade('openclaw', bin)).toEqual({ method: 'unavailable', reason_code: 'owner_unknown' });
  });
  it.each([
    ['claude', 'Anthropic.ClaudeCode'],
    ['copilot', 'GitHub.Copilot'],
  ] as const)('maintains the exact user-scope WinGet portable owner for %s', async (type, id) => {
    const local = path.join(root, 'AppData', 'Local');
    const bin = executable(path.join(local, 'Microsoft', 'WinGet', 'Packages',
      id + '_Microsoft.Winget.Source_8wekyb3d8bbwe', type + '.exe'), '');
    const winget = executable(path.join(root, 'winget.exe'), '');
    const old = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = local;
    vi.spyOn(spawnCommand, 'resolveCliCommand').mockReturnValue({ command: bin, args: [] });
    vi.spyOn(which, 'whichBin').mockResolvedValue(winget);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
      expect(await planCliUpgrade(type, bin)).toEqual({ method: 'winget', command: winget,
        args: ['upgrade', '--id', id, '--exact', '--scope', 'user', '--source', 'winget', '--silent', '--disable-interactivity'] });
      expect(await planCliUpgrade(type === 'claude' ? 'copilot' : 'claude', bin)).toEqual({ method: 'unavailable', reason_code: 'owner_mismatch' });
      vi.spyOn(which, 'whichBin').mockResolvedValue(null);
      expect(await planCliUpgrade(type, bin)).toEqual({ method: 'unavailable', reason_code: 'owner_tool_missing' });
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
      if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    }
  });
  it.skipIf(process.platform === 'win32').each([
    ['claude', '.local/bin/claude.exe', 'claude'],
    ['traecli', 'AppData/Local/Programs/TraeCLI/bin/traecli.exe', 'traecli'],
    ['cursor', 'AppData/Local/cursor-agent/agent.cmd', 'agent'],
    ['antigravity', 'AppData/Local/agy/bin/agy.exe', 'agy'],
    ['hermes', '.hermes/bin/hermes.exe', 'hermes'],
  ] as const)('recognizes the official Windows default native layout for %s', async (type, relative, alias) => {
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = path.join(root, 'AppData', 'Local');
    if (type === 'hermes') fs.mkdirSync(path.join(root, '.hermes', 'hermes-agent', '.git'), { recursive: true });
    const bin = executable(path.join(root, relative), `console.log("Usage: ${alias} update [options]\\n  --yes  noninteractive");`);
    vi.spyOn(spawnCommand, 'resolveCliCommand').mockImplementation((command, args) => ({ command, args: [...args] }));
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
      expect(await planCliUpgrade(type, bin)).toEqual({ method: 'native', command: bin, args: ['update', ...(type === 'hermes' ? ['--yes'] : [])] });
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
      if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    }
  });
  it('does not treat the ZCode desktop updater or arbitrary distribution as an in-place CLI updater', async () => {
    const bin = executable(path.join(root, '.zcode', 'runtime', 'bin', 'zcode'), 'console.log("  update")');
    expect(await planCliUpgrade('zcode', bin)).toEqual({ method: 'unavailable', reason_code: 'vendor_manual_only' });
  });

  it.runIf(process.platform === 'win32')('plans a real extension-less Windows npm launcher without running an installer', async () => {
    const packageRoot = path.join(root, 'node_modules', 'opencode-ai');
    const entry = path.join(packageRoot, 'bin', 'opencode');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '#!/usr/bin/env node\nconsole.log("1.2.27");\n');
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai' }));
    const bin = path.join(root, 'opencode.cmd');
    fs.writeFileSync(bin, '@echo off\r\nnode.exe "%~dp0node_modules\\opencode-ai\\bin\\opencode" %*\r\n');
    fs.writeFileSync(path.join(root, 'opencode.ps1'), '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\r\n& "node.exe" "$basedir/node_modules/opencode-ai/bin/opencode" $args\r\n');
    const npm = path.join(root, 'npm.cmd');
    const marker = path.join(root, 'installer-ran');
    fs.writeFileSync(npm, `@echo off\r\necho unexpected>"${marker}"\r\nexit /b 9\r\n`);
    const saved = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, ORKAS_TEST_NODE: process.env.ORKAS_TEST_NODE };
    try {
      process.env.PATH = root; process.env.PATHEXT = '.CMD;.EXE'; process.env.ORKAS_TEST_NODE = TEST_NODE;
      expect(spawnCommand.resolveCliCommand(bin, [])).toEqual({ command: TEST_NODE, args: [entry] });
      const plan = await planCliUpgrade('opencode', bin);
      // PATHEXT may return .CMD for the same case-insensitive Windows file.
      expect(plan.command?.toLowerCase()).toBe(npm.toLowerCase());
      expect(plan).toMatchObject({ method: 'npm',
        args: ['install', '--global', 'opencode-ai@latest', '--prefix', fs.realpathSync(root), '--no-audit', '--no-fund'] });
      expect(await planCliUpgrade('claude', bin)).toMatchObject({ method: 'unavailable' });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });

  it.each(['cli.js', 'opencode'])('follows an already-validated Windows npm Node entry regardless of its extension: %s', async filename => {
    // Filesystem and package ownership are real; the resolver's Windows receipt
    // is supplied at its boundary so this contract also runs on POSIX hosts.
    const packageRoot = path.join(root, 'node_modules', 'opencode-ai');
    const entry = executable(path.join(packageRoot, 'bin', filename), '');
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai' }));
    const bin = executable(path.join(root, 'opencode.cmd'), '');
    const npm = executable(path.join(root, 'npm.cmd'), '');
    vi.spyOn(spawnCommand, 'resolveCliCommand').mockReturnValue({ command: TEST_NODE, args: [entry] });
    vi.spyOn(which, 'whichBin').mockResolvedValue(npm);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
      expect(await planCliUpgrade('opencode', bin)).toEqual({ method: 'npm', command: npm,
        args: ['install', '--global', 'opencode-ai@latest', '--prefix', fs.realpathSync(root), '--no-audit', '--no-fund'] });
      expect(await planCliUpgrade('claude', bin)).toMatchObject({ method: 'unavailable' });
    } finally { Object.defineProperty(process, 'platform', descriptor); }
  });

  it.skipIf(process.platform === 'win32').each([
    ['opencode', 'opencode', 'opencode-ai'],
    ['gemini', 'gemini-cli', '@google/gemini-cli'],
  ] as const)('keeps Homebrew ownership when the %s formula wraps a global npm layout', async (cli, formula, pkg) => {
    const prefix = path.join(root, 'Cellar', formula, '1.2.27', 'libexec');
    const packageRoot = path.join(prefix, 'lib', 'node_modules', pkg);
    const entry = executable(path.join(packageRoot, 'bin', cli), '');
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pkg }));
    executable(path.join(prefix, 'bin', 'npm'), '');
    const brew = executable(path.join(root, 'bin', 'brew'), '');
    const bin = path.join(root, 'bin', cli); fs.symlinkSync(entry, bin);
    expect(await planCliUpgrade(cli, bin)).toEqual({ method: 'brew', command: fs.realpathSync(brew), args: ['upgrade', formula] });
    fs.unlinkSync(brew);
    expect(await planCliUpgrade(cli, bin)).toMatchObject({ method: 'unavailable' });
  });

  it('does not modify source or bundled application binaries', async () => {
    for (const file of ['source/codex', 'Codex.app/Contents/bin/codex']) {
      const bin = executable(path.join(root, file), `console.log('  update Upgrade Codex');`);
      expect(await planCliUpgrade('codex', bin)).toMatchObject({ method: 'unavailable' });
    }
  });
  it.skipIf(process.platform === 'win32')('requires an advertised native updater', async () => {
    const bin = executable(path.join(root, '.codex/packages/standalone/current/bin/codex'), `console.log('Usage: codex');`);
    expect(await planCliUpgrade('codex', bin)).toMatchObject({ method: 'unavailable' });
    executable(bin, `console.log('Commands:\\n  update  Upgrade Codex');`);
    expect(await planCliUpgrade('codex', bin)).toEqual({ method: 'native', command: bin, args: ['update'] });
  });
  it.skipIf(process.platform === 'win32').each([
    ['update|upgrade', true], ['upgrade|update', true],
    ['update-all|upgrade', false], ['self-update|upgrade', false],
    ['doctor  Check update|upgrade availability', false], ['--update', false],
  ])('recognizes exact native Claude command aliases: %s', async (command, supported) => {
    const bin = executable(path.join(root, '.local/share/claude/versions/2.1.112'),
      `console.log(${JSON.stringify('Commands:\n  ' + command + '  Check for updates and install if available')});`);
    expect(await planCliUpgrade('claude', bin)).toMatchObject(supported
      ? { method: 'native', command: bin, args: ['update'] } : { method: 'unavailable' });
  });
  it.skipIf(process.platform === 'win32').each([
    ['Usage: claude update|upgrade [options]', 0, true],
    ['Usage: claude [options] [command] [prompt]', 0, false],
    ['Usage: claude update-all [options]', 0, false],
    ['Usage: claude update|upgrade [options]', 1, false],
  ])('uses exact short command help when root help is truncated: %s / %s', async (usage, code, supported) => {
    const bin = executable(path.join(root, '.local/share/claude/versions/2.1.112'), `
if (process.argv.slice(2).join(' ') === 'update --help') {
  console.log(${JSON.stringify(usage)}); process.exitCode = ${code};
} else if (process.argv.slice(2).join(' ') === '--help') console.log('Usage: claude [options] [command]');
else process.exit(9);`);
    expect(await planCliUpgrade('claude', bin)).toMatchObject(supported
      ? { method: 'native', command: bin, args: ['update'] } : { method: 'unavailable' });
  });
  it.skipIf(process.platform === 'win32')('targets the owning global npm prefix and exact known package', async () => {
    const packageRoot = path.join(root, 'lib/node_modules/@openai/codex');
    const entry = executable(path.join(packageRoot, 'bin/codex.js'), '');
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex' }));
    fs.mkdirSync(path.join(root, 'bin')); executable(path.join(root, 'bin/npm'), ''); const bin = path.join(root, 'bin/codex'); fs.symlinkSync(entry, bin);
    const plan = await planCliUpgrade('codex', bin);
    expect(plan.method).toBe('npm');
    expect(plan.args).toEqual(['install', '--global', '@openai/codex@latest', '--prefix', fs.realpathSync(root), '--no-audit', '--no-fund']);
    expect(await planCliUpgrade('claude', bin)).toMatchObject({ method: 'unavailable' });
    fs.mkdirSync(path.join(root, 'other')); const other = path.join(root, 'other/codex'); fs.symlinkSync(entry, other);
    expect(await planCliUpgrade('codex', other)).toMatchObject({ method: 'unavailable' });
  });
  it.skipIf(process.platform === 'win32')('uses only the owning Homebrew installation and registered formula or cask', async () => {
    const brew = executable(path.join(root, 'bin/brew'), '');
    for (const [store, args] of [['Cellar', ['upgrade', 'codex']], ['Caskroom', ['upgrade', '--cask', 'codex']]] as const) {
      const bin = executable(path.join(root, store, 'codex/0.156.1/bin/codex'), '');
      expect(await planCliUpgrade('codex', bin)).toEqual({ method: 'brew', command: fs.realpathSync(brew), args });
      expect(await planCliUpgrade('claude', bin)).toMatchObject({ method: 'unavailable' });
    }
    fs.unlinkSync(brew);
    expect(await planCliUpgrade('codex', path.join(root, 'Cellar/codex/0.156.1/bin/codex'))).toMatchObject({ method: 'unavailable' });
  });
});
it.runIf(process.platform === 'win32')('upgrades a managed MiniMax Code release through Windows PowerShell', async () => {
  const { bin } = managedMcode(fs.realpathSync(root), true);
  vi.stubEnv('ORKAS_MCODE_PATH', bin);
  const download = vi.fn(async () => new Response(`<# Fixture. #>
$ErrorActionPreference = 'Stop'
if ($env:MCODE_NO_MODIFY_PATH -ne '1') { throw 'Persistent PATH updates must be disabled.' }
Set-Content -LiteralPath (Join-Path $env:MCODE_INSTALL_DIR 'current') -Value '0.8.8' -Encoding ASCII
`));
  vi.stubGlobal('fetch', download);
  try {
    expect(await upgradeLocalCli('mcode')).toMatchObject({ ok: true, method: 'native', outcome: 'upgraded', version: '0.8.8' });
    expect(download).toHaveBeenCalledExactlyOnceWith('https://filecdn.minimax.chat/public/install.ps1', expect.objectContaining({ redirect: 'error' }));
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});
describe.skipIf(process.platform === 'win32')('CLI maintenance lifecycle', () => {
  it('upgrades a managed MiniMax Code release through its existing installation and verifies the same launcher', async () => {
    const { bin, prefix } = managedMcode(fs.realpathSync(root), false);
    vi.stubEnv('ORKAS_MCODE_PATH', bin);
    vi.stubEnv('MCODE_NATIVE_MANIFEST_URL', 'https://example.test/');
    const receiptBefore = fs.readFileSync(path.join(prefix, 'install.json'), 'utf8');
    const download = vi.fn(async () => new Response(`#!/bin/bash
set -eu
[[ "$MCODE_INSTALL_DIR" == ${JSON.stringify(prefix)} ]]
[[ "$MCODE_NO_MODIFY_PATH" == 1 && -z "\${MCODE_NATIVE_MANIFEST_URL:-}" ]]
printf '0.8.8\\n' > "$MCODE_INSTALL_DIR/current"
`));
    vi.stubGlobal('fetch', download);
    try {
      const plan = await planCliUpgrade('mcode', bin);
      expect(plan).toMatchObject({ method: 'native', mcodeInstall: { prefix, release: '0.8.4' } });
      expect(download).not.toHaveBeenCalled();
      const progress = vi.fn();
      const upgrading = upgradeLocalCli('mcode', progress);
      expect(upgradeLocalCli('mcode')).toBe(upgrading);
      expect(await upgrading).toMatchObject({ ok: true, method: 'native', outcome: 'upgraded', version: '0.8.8', entry: { path: bin } });
      expect(progress.mock.calls.map(([event]) => event.phase)).toEqual(['checking', 'upgrading', 'verifying']);
      expect(download).toHaveBeenCalledExactlyOnceWith('https://filecdn.minimax.chat/public/install.sh', expect.objectContaining({ redirect: 'error' }));
      expect(fs.readFileSync(path.join(prefix, 'install.json'), 'utf8')).toBe(receiptBefore);
      expect(await upgradeLocalCli('mcode')).toMatchObject({ ok: true, outcome: 'up_to_date', version: '0.8.8' });
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it('leaves MiniMax Code usable after an invalid installer download and allows recovery on retry', async () => {
    const { bin, prefix } = managedMcode(fs.realpathSync(root), false);
    vi.stubEnv('ORKAS_MCODE_PATH', bin);
    const download = vi.fn().mockResolvedValueOnce(new Response('invalid installer'))
      .mockResolvedValueOnce(new Response('#!/bin/bash\nprintf "0.8.8\\n" > "$MCODE_INSTALL_DIR/current"\n'));
    vi.stubGlobal('fetch', download);
    try {
      expect(await upgradeLocalCli('mcode')).toMatchObject({ ok: false, error_code: 'failed', version: '0.8.4' });
      expect(fs.readFileSync(path.join(prefix, 'current'), 'utf8').trim()).toBe('0.8.4');
      expect(await upgradeLocalCli('mcode')).toMatchObject({ ok: true, outcome: 'upgraded', version: '0.8.8' });
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
  it('does not run a downloaded MiniMax Code installer if another updater already changed the active release', async () => {
    const { bin, prefix } = managedMcode(fs.realpathSync(root), false);
    vi.stubEnv('ORKAS_MCODE_PATH', bin);
    vi.stubGlobal('fetch', vi.fn(async () => {
      fs.writeFileSync(path.join(prefix, 'current'), '0.8.8\n');
      return new Response('#!/bin/bash\nprintf "0.8.4\\n" > "$MCODE_INSTALL_DIR/current"\n');
    }));
    try {
      expect(await upgradeLocalCli('mcode')).toMatchObject({ ok: false, error_code: 'changed_installation' });
      expect(fs.readFileSync(path.join(prefix, 'current'), 'utf8').trim()).toBe('0.8.8');
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  function native(mode: string, initialVersion = '0.144.0') {
    const state = path.join(root, 'version'); fs.writeFileSync(state, initialVersion);
    const updates = path.join(root, 'updates');
    const bin = executable(path.join(root, '.codex/packages/standalone/current/bin/codex'), `
const fs = require('node:fs'); const state = ${JSON.stringify(state)};
if (process.argv.includes('--version')) console.log(fs.readFileSync(state, 'utf8'));
else if (process.argv.includes('--help')) console.log('Commands:\\n  update  Upgrade Codex');
else if (process.argv.includes('update')) {
  fs.appendFileSync(${JSON.stringify(updates)}, 'update\\n');
  setTimeout(() => { ${mode === 'failure' ? "process.stderr.write('Installer could not download the update'); process.exit(7);" : `fs.writeFileSync(state, '${mode === 'unchanged' ? initialVersion : '0.159.3'}');`} }, 200);
} else process.exit(8);`);
    process.env.ORKAS_CODEX_PATH = bin; return { bin, updates };
  }
  it('recovers an outdated DSH through its owning npm installation and verifies the original entry point', async () => {
    const pkg = '@deepseek-ai/dsh';
    const packageRoot = path.join(root, 'lib', 'node_modules', pkg);
    const state = path.join(root, 'dsh-version'); fs.writeFileSync(state, '0.2.1');
    const marker = path.join(root, 'dsh-updates');
    const entry = executable(path.join(packageRoot, 'lib', 'bin.js'),
      `console.log(require('node:fs').readFileSync(${JSON.stringify(state)}, 'utf8'));`);
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pkg, bin: { dsh: 'lib/bin.js' } }));
    const bin = path.join(root, 'bin', 'dsh');
    executable(path.join(root, 'bin', 'npm'), `
const fs = require('node:fs'); const args = process.argv.slice(2);
if (JSON.stringify(args) !== ${JSON.stringify(JSON.stringify(['install', '--global', pkg + '@latest', '--prefix', fs.realpathSync(root), '--no-audit', '--no-fund']))}) process.exit(8);
fs.appendFileSync(${JSON.stringify(marker)}, 'update\\n');
fs.writeFileSync(${JSON.stringify(state)}, '0.2.2-rc.5');`);
    fs.symlinkSync(entry, bin);
    const saved = { ORKAS_DSH_PATH: process.env.ORKAS_DSH_PATH, PATH: process.env.PATH };
    process.env.ORKAS_DSH_PATH = bin;
    process.env.PATH = path.join(root, 'bin') + path.delimiter + (saved.PATH || '');
    try {
      const progress = vi.fn();
      expect(await upgradeLocalCli('dsh', progress)).toMatchObject({
        ok: true, method: 'npm', outcome: 'upgraded', version: '0.2.2-rc.5', entry: { path: bin, available: true },
      });
      expect(fs.readFileSync(marker, 'utf8')).toBe('update\n');
      expect(progress.mock.calls.map(([event]) => event.phase)).toEqual(['checking', 'upgrading', 'verifying']);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
  it('coalesces surfaces and verifies the original executable after upgrade', async () => {
    const { bin, updates } = native('success');
    const joined = vi.fn();
    let two: ReturnType<typeof upgradeLocalCli> | undefined;
    const progress = vi.fn(({ phase }: { phase: string }) => {
      if (phase === 'upgrading') two = upgradeLocalCli('codex', joined);
    });
    const one = upgradeLocalCli('codex', progress);
    const opening = progress.mock.calls.slice();
    const result = await one;
    expect(opening).toEqual([[expect.objectContaining({ phase: 'checking' })]]);
    expect(two).toBe(one);
    expect(result).toMatchObject({ ok: true, outcome: 'upgraded', method: 'native', version: '0.159.3', entry: { path: bin, available: true } });
    expect(progress.mock.calls.map(([event]) => event.phase)).toEqual(['checking', 'upgrading', 'verifying']);
    expect(joined.mock.calls.map(([event]) => event.phase)).toEqual(['upgrading', 'verifying']);
    expect(joined.mock.calls[0][0].elapsed_ms).toBeGreaterThanOrEqual(progress.mock.calls[1][0].elapsed_ms);
    expect(fs.readFileSync(updates, 'utf8')).toBe('update\n');
  });
  it('reports an already-current supported CLI without claiming an upgrade', async () => {
    const { bin, updates } = native('unchanged', '0.159.3');
    expect(await upgradeLocalCli('codex')).toMatchObject({
      ok: true, outcome: 'up_to_date', version: '0.159.3', entry: { path: bin, available: true },
    });
    expect(fs.readFileSync(updates, 'utf8')).toBe('update\n');
  });
  it('reports the same stages when Homebrew owns the CLI update', async () => {
    const state = path.join(root, 'brew-version');
    fs.writeFileSync(state, '0.144.0');
    const bin = executable(path.join(root, 'Caskroom/codex/0.144.0/bin/codex'),
      `console.log(require('node:fs').readFileSync(${JSON.stringify(state)}, 'utf8'));`);
    process.env.ORKAS_CODEX_PATH = bin;
    executable(path.join(root, 'bin/brew'), `
if (process.argv.slice(2).join(' ') !== 'upgrade --cask codex') process.exit(8);
require('node:fs').writeFileSync(${JSON.stringify(state)}, '0.159.3');`);
    const progress = vi.fn();
    await expect(upgradeLocalCli('codex', progress)).resolves.toMatchObject({
      ok: true, method: 'brew', outcome: 'upgraded', version: '0.159.3', entry: { path: bin, available: true },
    });
    expect(progress.mock.calls.map(([event]) => event.phase)).toEqual(['checking', 'upgrading', 'verifying']);
  });
  it('reports a prerelease-to-stable change as an upgrade even with the same core version', async () => {
    native('success', '0.159.3-beta.1');
    expect(await upgradeLocalCli('codex')).toMatchObject({ ok: true, outcome: 'upgraded', version: '0.159.3' });
  });
  it('does not report up to date when the updater fails on a supported version', async () => {
    native('failure', '0.159.3');
    const result = await upgradeLocalCli('codex');
    expect(result).toMatchObject({ ok: false, error_code: 'failed' });
    expect(result.error_detail).toBe('Installer could not download the update');
    expect(JSON.stringify(warningLog.mock.calls)).not.toContain('Installer could not download');
    expect(result).not.toHaveProperty('outcome');
  });
  it('releases a failed operation for retry and clears its previous error after success', async () => {
    const { bin, updates } = native('failure');
    const failed = await upgradeLocalCli('codex');
    expect(failed).toMatchObject({ ok: false, error_detail: 'Installer could not download the update' });
    native('success');
    const retried = upgradeLocalCli('codex');
    expect(upgradeLocalCli('codex')).toBe(retried);
    const result = await retried;
    expect(result).toMatchObject({ ok: true, outcome: 'upgraded', entry: { path: bin, available: true } });
    expect(result.operation_id).not.toBe(failed.operation_id);
    expect(result).not.toHaveProperty('error_detail');
    expect(result).not.toHaveProperty('error_code');
    expect(fs.readFileSync(updates, 'utf8')).toBe('update\nupdate\n');
  });
  it.each(['failure', 'unchanged'])('does not claim a successful upgrade for %s', async mode => {
    native(mode);
    const progress = vi.fn();
    const result = await upgradeLocalCli('codex', progress);
    expect(result).toMatchObject({ ok: false, error_code: mode === 'failure' ? 'failed' : 'verification_failed' });
    expect(progress.mock.calls.map(([event]) => event.phase)).toEqual(mode === 'failure'
      ? ['checking', 'upgrading'] : ['checking', 'upgrading', 'verifying']);
    expect(result).not.toHaveProperty('diagnostic'); // No new IPC/telemetry contract.
    if (mode === 'failure') {
      expect(warningLog).toHaveBeenCalledExactlyOnceWith('CLI upgrade command failed', {
        cli: 'codex', method: 'native', reason: 'failed', phase: 'exit', exit_code: 7, signal: 'none',
      });
    } else expect(warningLog).not.toHaveBeenCalled();
  });
  it('bounds subprocess deadlines and excessive output without exposing output', async () => {
    const hung = await runUpgradeCommand(TEST_NODE, ['-e', 'setInterval(()=>{},1000)'], 100);
    expect(hung).toMatchObject({ ok: false, error: 'timeout', text: '' });
    const large = await runUpgradeCommand(TEST_NODE, ['-e', "process.stdout.write('x'.repeat(2*1024*1024));"], 3000);
    expect(large).toMatchObject({ ok: false, error: 'output_limit', text: '' });
  });
});
