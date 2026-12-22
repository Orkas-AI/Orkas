import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  buildCliSpawnEnv,
  resolveCliCommand,
} from '../../../../src/main/features/local_agents/spawn-command';
import { spawnCli } from '../../../../src/main/features/local_agents/backends/base';

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;

describe('local_agents/spawn-command', () => {
  it('leaves native executables unchanged', () => {
    expect(resolveCliCommand('/usr/local/bin/claude', ['--version'], 'darwin')).toEqual({
      command: '/usr/local/bin/claude',
      args: ['--version'],
    });
    expect(resolveCliCommand('C:\\Tools\\codex.exe', ['run'], 'win32')).toEqual({
      command: 'C:\\Tools\\codex.exe',
      args: ['run'],
    });
  });

  it('routes Windows command shims through ComSpec with shell metacharacters escaped', () => {
    const resolved = resolveCliCommand(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd',
      ['--model', 'value & echo unsafe', '100%'],
      'win32',
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    );

    expect(resolved.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(resolved.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(resolved.args[3]).toContain('claude.cmd');
    expect(resolved.args[3]).toContain('^^^&');
    expect(resolved.args[3]).toContain('^^^%');
    expect(resolved.windowsVerbatimArguments).toBe(true);
  });

  it('recognizes case-insensitive .bat shims and falls back to cmd.exe', () => {
    const resolved = resolveCliCommand('C:\\Tools\\RUN.BAT', ['one'], 'win32', {});

    expect(resolved.command).toBe('cmd.exe');
    expect(resolved.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(resolved.windowsVerbatimArguments).toBe(true);
  });

  it.runIf(process.platform === 'win32')('round-trips hostile arguments through a real npm-style .cmd shim', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cmd-shim-'));
    try {
      const capture = path.join(tmpDir, 'capture.cjs');
      const shim = path.join(tmpDir, 'node_modules', '.bin', 'capture.cmd');
      const powershellShim = path.join(tmpDir, 'node_modules', '.bin', 'capture.ps1');
      fs.mkdirSync(path.dirname(shim), { recursive: true });
      fs.writeFileSync(capture, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
      fs.writeFileSync(shim, [
        '@echo off',
        `"%ORKAS_TEST_NODE%" "${capture}" %*`,
        '',
      ].join('\r\n'));
      fs.writeFileSync(powershellShim, [
        '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
        '& "node.exe" "$basedir/../../capture.cjs" $args',
        'exit $LASTEXITCODE',
        '',
      ].join('\r\n'));
      const args = [
        'plain',
        'space value',
        'value & echo unsafe',
        '100%',
        'quote"value',
        'C:\\tail\\',
        'first line\nsecond line',
      ];
      const env = {
        ...process.env,
        ORKAS_TEST_NODE: TEST_NODE,
        ComSpec: process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
      };
      const resolved = resolveCliCommand(shim, args, 'win32', env);
      const result = spawnSync(resolved.command, resolved.args, {
        encoding: 'utf8',
        env,
        windowsHide: true,
        windowsVerbatimArguments: resolved.windowsVerbatimArguments,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(args);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it.runIf(process.platform === 'win32')('launches a bare installer command shim without Node spawn EINVAL', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-installer-shim-'));
    try {
      const shim = path.join(tmpDir, 'package-installer.cmd');
      fs.writeFileSync(shim, '@echo off\r\necho %~1^|%~2\r\n');
      const env = {
        ...process.env,
        PATH: `${tmpDir};${process.env.PATH || ''}`,
        ComSpec: process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
      };
      const resolved = resolveCliCommand('package-installer.cmd', ['install', '--no-save'], 'win32', env);
      const result = spawnSync(resolved.command, resolved.args, {
        cwd: tmpDir,
        encoding: 'utf8',
        env,
        windowsHide: true,
        windowsVerbatimArguments: resolved.windowsVerbatimArguments,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('install|--no-save');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it.each(['win32', 'darwin', 'linux'] as const)('isolates packaged esbuild from CLI project builds on %s', (platform) => {
    const paths = platform === 'win32' ? path.win32 : path.posix;
    const resources = platform === 'win32' ? 'C:\\Example App\\resources' : '/Example App/resources';
    const key = platform === 'win32' ? 'Esbuild_Binary_Path' : 'ESBUILD_BINARY_PATH';
    const binary = paths.join(resources, 'app.asar.unpacked', 'node_modules', '@esbuild',
      platform + '-' + process.arch, platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild');
    const original = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
    try {
      const env = { [key]: binary };
      expect(buildCliSpawnEnv('cli', env, platform)[key]).toBeUndefined();
      expect(env[key]).toBe(binary);
      const custom = paths.join(resources, 'custom', 'esbuild');
      expect(buildCliSpawnEnv('cli', { [key]: custom }, platform)[key]).toBe(custom);
      const other = binary.replace('Example App', 'Another App');
      expect(buildCliSpawnEnv('cli', { [key]: other }, platform)[key]).toBe(other);
    } finally {
      if (original) Object.defineProperty(process, 'resourcesPath', original);
      else Reflect.deleteProperty(process, 'resourcesPath');
    }
  });

  it('starts a real CLI child without passing the app binary to its project build', async () => {
    const resources = path.join(os.tmpdir(), 'example packaged app', 'resources');
    const bundled = path.join(resources, 'app.asar.unpacked', 'node_modules', '@esbuild',
      process.platform + '-' + process.arch, process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild');
    const original = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
    try {
      const child = spawnCli(TEST_NODE, ['-p', 'JSON.stringify(process.env.ESBUILD_BINARY_PATH ?? null)'], os.tmpdir(),
        { ...process.env, ESBUILD_BINARY_PATH: bundled });
      let output = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(exitCode, stderr).toBe(0);
      expect(stderr).toBe('');
      expect(JSON.parse(output)).toBeNull();
    } finally {
      if (original) Object.defineProperty(process, 'resourcesPath', original);
      else Reflect.deleteProperty(process, 'resourcesPath');
    }
  });

  it('augments a minimal macOS GUI PATH for npm-installed CLIs', () => {
    const env = buildCliSpawnEnv(
      '/Users/user/.npm-global/bin/codex',
      { PATH: '/usr/bin:/bin' },
      'darwin',
      '/Users/user',
    );
    const entries = env.PATH!.split(':');

    expect(entries).toEqual(expect.arrayContaining([
      '/Users/user/.npm-global/bin',
      '/Users/user/.local/bin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ]));
    expect(entries.filter(entry => entry === '/usr/bin')).toHaveLength(1);
  });

  it('builds a case-insensitive, semicolon-delimited Windows PATH', () => {
    const env = buildCliSpawnEnv(
      'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd',
      {
        Path: 'C:\\Windows\\System32;C:\\Tools;c:\\tools',
        APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
        VOLTA_HOME: 'C:\\Users\\Alice\\.volta',
        PNPM_HOME: 'D:\\pnpm',
      },
      'win32',
      'C:\\Users\\Alice',
    );
    const entries = env.PATH!.split(';');

    expect(entries.slice(0, 2)).toEqual(['C:\\Windows\\System32', 'C:\\Tools']);
    expect(entries.filter(entry => entry.toLowerCase() === 'c:\\tools')).toHaveLength(1);
    expect(entries).toEqual(expect.arrayContaining([
      'C:\\Users\\Alice\\AppData\\Roaming\\npm',
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\nodejs',
      'C:\\Users\\Alice\\.volta\\bin',
      'D:\\pnpm',
    ]));
  });
});
