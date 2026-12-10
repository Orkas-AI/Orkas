import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  codexComputerUseClientPath,
  codexComputerUseTurnEndedPayload,
  isCodexComputerUseItem,
  notifyCodexComputerUseTurnEnded,
} from '../../../../src/main/features/local_agents/backends/codex-computer-use';

const CLIENT_SEGMENTS = [
  'computer-use', 'Codex Computer Use.app', 'Contents', 'SharedSupport',
  'SkyComputerUseClient.app', 'Contents', 'MacOS', 'SkyComputerUseClient',
];

let tempDir = '';

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-codex-cua-'));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function installClient(codexHome: string, source: string): string {
  const client = path.join(codexHome, ...CLIENT_SEGMENTS);
  fs.mkdirSync(path.dirname(client), { recursive: true });
  fs.writeFileSync(client, source, { mode: 0o755 });
  return client;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('isCodexComputerUseItem', () => {
  it('recognizes Computer Use MCP calls and nothing else', () => {
    expect(isCodexComputerUseItem({ type: 'mcpToolCall', server: 'cua_repl', tool: 'js' })).toBe(true);
    expect(isCodexComputerUseItem({ type: 'mcpToolCall', server: 'computer-use', tool: 'get_app_state' })).toBe(true);
    // Other MCP servers, look-alike names and non-MCP items never qualify.
    expect(isCodexComputerUseItem({ type: 'mcpToolCall', server: 'orkas', tool: 'inner_browser' })).toBe(false);
    expect(isCodexComputerUseItem({ type: 'mcpToolCall', server: 'cua_repl_extra', tool: 'js' })).toBe(false);
    expect(isCodexComputerUseItem({ type: 'dynamicToolCall', server: 'cua_repl', tool: 'js' })).toBe(false);
    expect(isCodexComputerUseItem({ type: 'mcpToolCall', tool: 'js' })).toBe(false);
    expect(isCodexComputerUseItem(null)).toBe(false);
    expect(isCodexComputerUseItem('cua_repl')).toBe(false);
  });
});

describe('codexComputerUseClientPath', () => {
  it('finds the client under CODEX_HOME, else under ~/.codex, on macOS only', () => {
    const configured = path.join(tempDir, 'configured-home');
    const configuredClient = installClient(configured, '#!/bin/sh\n');
    expect(codexComputerUseClientPath({ platform: 'darwin', env: { CODEX_HOME: configured } }))
      .toBe(configuredClient);

    const home = path.join(tempDir, 'user-home');
    const defaultClient = installClient(path.join(home, '.codex'), '#!/bin/sh\n');
    expect(codexComputerUseClientPath({ platform: 'darwin', env: {}, homeDir: home })).toBe(defaultClient);
    expect(codexComputerUseClientPath({ platform: 'darwin', env: { CODEX_HOME: '  ' }, homeDir: home }))
      .toBe(defaultClient);

    // Not installed, or a platform Computer Use does not ship for.
    expect(codexComputerUseClientPath({ platform: 'darwin', env: { CODEX_HOME: path.join(tempDir, 'missing') } }))
      .toBeNull();
    expect(codexComputerUseClientPath({ platform: 'linux', env: { CODEX_HOME: configured } })).toBeNull();
    expect(codexComputerUseClientPath({ platform: 'win32', env: { CODEX_HOME: configured } })).toBeNull();
  });
});

describe('codexComputerUseTurnEndedPayload', () => {
  it('carries the turn identity the client parses and no conversation content', () => {
    expect(JSON.parse(codexComputerUseTurnEndedPayload({ threadId: 't-1', turnId: 'u-1', cwd: '/work' })))
      .toEqual({ type: 'agent-turn-complete', 'thread-id': 't-1', 'turn-id': 'u-1', cwd: '/work' });
  });
});

describe.runIf(process.platform !== 'win32')('notifyCodexComputerUseTurnEnded', () => {
  it('runs the client once with the turn identity', async () => {
    const trace = path.join(tempDir, 'notify-trace.jsonl');
    const client = installClient(path.join(tempDir, 'notify-home'), `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`);

    expect(notifyCodexComputerUseTurnEnded({ threadId: 't-2', turnId: 'u-2', cwd: tempDir }, { clientPath: client }))
      .toBe(true);

    await vi.waitFor(() => expect(fs.existsSync(trace)).toBe(true), { timeout: 5_000, interval: 25 });
    const calls = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('turn-ended');
    expect(JSON.parse(calls[0][1])).toMatchObject({ 'thread-id': 't-2', 'turn-id': 'u-2' });
  });

  it('does nothing without a client or a complete turn identity', () => {
    const client = installClient(path.join(tempDir, 'unused-home'), '#!/bin/sh\nexit 0\n');
    expect(notifyCodexComputerUseTurnEnded({ threadId: 't', turnId: 'u', cwd: tempDir }, { clientPath: null }))
      .toBe(false);
    expect(notifyCodexComputerUseTurnEnded({ threadId: '', turnId: 'u', cwd: tempDir }, { clientPath: client }))
      .toBe(false);
    expect(notifyCodexComputerUseTurnEnded({ threadId: 't', turnId: '', cwd: tempDir }, { clientPath: client }))
      .toBe(false);
  });

  it('survives a client that cannot be executed', async () => {
    const client = path.join(tempDir, 'not-executable');
    fs.writeFileSync(client, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    const unhandled = vi.fn();
    process.on('uncaughtException', unhandled);
    try {
      expect(() => notifyCodexComputerUseTurnEnded({ threadId: 't', turnId: 'u', cwd: tempDir }, { clientPath: client }))
        .not.toThrow();
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('uncaughtException', unhandled);
    }
  });

  it('kills a client that never exits', async () => {
    const pidFile = path.join(tempDir, 'hung-client.pid');
    // A shell client records its pid within milliseconds and then hangs in the
    // same process, so the deadline below cannot fire before the pid exists.
    const client = installClient(path.join(tempDir, 'hung-home'),
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 60\n`);

    notifyCodexComputerUseTurnEnded({ threadId: 't', turnId: 'u', cwd: tempDir }, { clientPath: client, timeoutMs: 1_500 });

    await vi.waitFor(() => expect(fs.readFileSync(pidFile, 'utf8').trim()).toMatch(/^\d+$/),
      { timeout: 1_400, interval: 20 });
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(processAlive(pid)).toBe(true);
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 5_000, interval: 50 });
  }, 10_000);
});
