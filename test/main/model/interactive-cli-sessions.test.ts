import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

import { afterEach, describe, expect, it, vi } from 'vitest';

import { notifyUserSwitch } from '../../../src/main/features/user-switch-hooks';
import {
  _resetInteractiveCliSessionsForTest,
  _setInteractiveCliBroadcastForTest,
  closeInteractiveCliSession,
  closeInteractiveCliSessionsForUser,
  listInteractiveCliSessions,
  readInteractiveCliPanelState,
  readInteractiveCliSession,
  reportInteractiveCliPanelState,
  sendInteractiveCliInput,
  startInteractiveCliSession,
  waitInteractiveCliSession,
} from '../../../src/main/model/core-agent/interactive-cli-sessions';

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;
const tempRoots: string[] = [];

afterEach(() => {
  _resetInteractiveCliSessionsForTest();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function commandFor(script: string): string {
  if (process.platform === 'win32') {
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    return `& ${quote(TEST_NODE)} -e ${quote(script)}`;
  }
  return `${JSON.stringify(TEST_NODE)} -e ${JSON.stringify(script)}`;
}

async function eventually<T>(
  read: () => T,
  ready: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = read();
  while (!ready(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = read();
  }
  return value;
}

describe('interactive CLI session privacy boundary', () => {
  it('requires a current renderer reply for the owning conversation to report panel availability', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-panel-state-'));
    tempRoots.push(cwd);
    const events: Array<Record<string, unknown>> = [];
    _setInteractiveCliBroadcastForTest((_channel, payload) => events.push(payload as Record<string, unknown>));
    const { session_id: id } = startInteractiveCliSession({
      uid: 'account-a', cid: 'task-a', presentation: 'agent_terminal', cwd,
      command: TEST_NODE, args: ['-e', 'process.stdin.resume();'],
    });
    const requestId = () => events.filter(event => event.type === 'panel_state_request').at(-1)?.request_id;
    const current = readInteractiveCliPanelState('account-a', 'task-a', id);
    await expect(readInteractiveCliPanelState('account-a', 'task-b', id)).resolves.toBe('unknown');
    expect(reportInteractiveCliPanelState('account-b', 'task-a', id, requestId(), 'available')).toBe(false);
    expect(reportInteractiveCliPanelState('account-a', 'task-b', id, requestId(), 'available')).toBe(false);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, 'stale', 'available')).toBe(false);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, requestId(), 'unknown')).toBe(false);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, requestId(), 'not_displayed')).toBe(true);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, requestId(), 'available')).toBe(true);
    await expect(current).resolves.toBe('available');

    const hidden = readInteractiveCliPanelState('account-a', 'task-a', id);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, requestId(), 'not_displayed')).toBe(true);
    await expect(hidden).resolves.toBe('not_displayed');

    const disabled = readInteractiveCliPanelState('account-a', 'task-a', id);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, requestId(), 'input_unavailable')).toBe(true);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, requestId(), 'not_displayed')).toBe(true);
    await expect(disabled).resolves.toBe('input_unavailable');
    await expect(readInteractiveCliPanelState('account-a', 'task-a', id)).resolves.toBe('unknown');

    const closing = readInteractiveCliPanelState('account-a', 'task-a', id);
    closeInteractiveCliSession('account-a', id);
    expect(reportInteractiveCliPanelState('account-a', 'task-a', id, requestId(), 'available')).toBe(false);
    await expect(closing).resolves.toBe('unknown');
  });

  it('does not treat a submitted desktop prompt as pending while the next step runs', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-stdin-steps-'));
    tempRoots.push(cwd);
    const events: Array<Record<string, unknown>> = [];
    _setInteractiveCliBroadcastForTest((_channel, payload) => events.push(payload as Record<string, unknown>));
    const { session_id } = startInteractiveCliSession({
      uid: 'account-a', cid: 'task-a', presentation: 'agent_terminal', cwd, command: TEST_NODE,
      args: ['-e', [
        "process.stdout.write('Enter password: ');",
        "let step = 0; process.stdin.on('data', () => {",
        "  if (step++ === 0) process.stdout.write('\\nWorking.\\n');",
        "  else process.stdout.write('Continue? [y/n] ');",
        '});',
      ].join('')],
    });
    const read = () => readInteractiveCliSession('account-a', session_id);
    expect((await eventually(read, view => view.prompt_kind === 'secret')).prompt_kind).toBe('secret');
    const sent = sendInteractiveCliInput('account-a', session_id, 'fixture-password', { sensitive: true });
    expect(sent.prompt_kind).toBeUndefined();
    const working = await eventually(read, view => view.output.includes('Working.'));
    expect(working.output).toContain('Enter password:');
    expect(working.prompt_kind).toBeUndefined();
    expect(events.filter(event => event.type === 'waiting_input')).toHaveLength(1);
    sendInteractiveCliInput('account-a', session_id, '');
    expect((await eventually(read, view => view.prompt_kind === 'confirm')).prompt_kind).toBe('confirm');
  });

  it('uses the same configured Windows shell at actual interactive startup', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-interactive-shell-'));
    tempRoots.push(cwd);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    vi.stubEnv('ORKAS_WINDOWS_SHELL', 'cmd.exe');
    vi.stubEnv('SHELL', 'fixture-unrelated-shell');
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
    });
    const spawnMock = vi.mocked(spawn);
    spawnMock.mockClear();
    spawnMock.mockImplementationOnce((() => {
      setImmediate(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 0, null); });
      return child;
    }) as typeof spawn);
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      _setInteractiveCliBroadcastForTest(() => {});
      const command = 'echo fixture && (echo native)';
      const started = startInteractiveCliSession({ uid: 'account-a', command, cwd });
      const terminal = await waitInteractiveCliSession('account-a', started.session_id);
      expect(terminal).toMatchObject({ status: 'exited', exit_code: 0 });
      expect(spawnMock).toHaveBeenCalledOnce();
      expect(spawnMock.mock.calls[0].slice(0, 2)).toEqual(['cmd.exe', ['/d', '/s', '/c', command]]);
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
      vi.unstubAllEnvs();
      spawnMock.mockReset();
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      spawnMock.mockImplementation(actual.spawn);
    }
  });

  it.each(['browser_auth', 'agent_terminal', 'connector_input', undefined, 'unknown'] as const)('carries only the host-owned presentation %s across prompts and exit', async (presentation) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-browser-auth-'));
    tempRoots.push(cwd);
    const events: Array<Record<string, unknown>> = [];
    _setInteractiveCliBroadcastForTest((_channel, payload) => events.push(payload as Record<string, unknown>));
    const started = startInteractiveCliSession({
      uid: 'account-a',
      cid: 'conversation-a',
      command: TEST_NODE,
      args: ['-e', [
        "process.stderr.write('Please enter the authorization code in your browser:\\n');",
        "setTimeout(() => process.stderr.write('https://login.dingtalk.com/oauth2/device/verify.htm?user_code=DING-42\\n'), 50);",
      ].join('')],
      cwd,
      presentation: presentation as 'browser_auth',
    });
    const terminal = await waitInteractiveCliSession('account-a', started.session_id);
    expect(terminal).toMatchObject({ status: 'exited', exit_code: 0 });
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['started', 'output', 'waiting_input', 'exited']));
    expect(events.every((event) => event.presentation === (presentation === 'unknown' ? undefined : presentation)
      && event.user_id === 'account-a' && event.conversation_id === 'conversation-a')).toBe(true);
    expect(terminal.urls).toContain('https://login.dingtalk.com/oauth2/device/verify.htm?user_code=DING-42');
  });

  it.each([undefined, '', '   '])('does not grant terminal presentation to a command without a task (%s)', async (cid) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-unscoped-cli-'));
    tempRoots.push(cwd);
    const events: Array<Record<string, unknown>> = [];
    _setInteractiveCliBroadcastForTest((_channel, payload) => events.push(payload as Record<string, unknown>));
    const started = startInteractiveCliSession({
      uid: 'account-a', cid, presentation: 'agent_terminal', agentId: 'claimed-agent',
      command: TEST_NODE, args: ['-e', "process.stdout.write('Enter password: '); process.exit(2);"], cwd,
    });
    const terminal = await waitInteractiveCliSession('account-a', started.session_id);
    expect(terminal).toMatchObject({ status: 'error', exit_code: 2 });
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['started', 'waiting_input', 'error']));
    expect(events.every((event) => event.presentation === undefined)).toBe(true);
  });

  it('spawns app-owned executable argv directly and exposes a non-polling completion waiter', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-interactive-cli-argv-'));
    tempRoots.push(cwd);
    _setInteractiveCliBroadcastForTest(() => {});
    const literal = 'literal;$(must-not-run)';
    const started = startInteractiveCliSession({
      uid: 'account-a',
      command: TEST_NODE,
      args: ['-e', 'process.stdout.write(process.argv[1])', literal],
      cwd,
      maxLifetimeMs: 30_000,
    });

    const terminal = await waitInteractiveCliSession('account-a', started.session_id);

    expect(terminal).toMatchObject({ status: 'exited', exit_code: 0 });
    expect(terminal.output).toBe(literal);
    expect(terminal.command).toContain(JSON.stringify(literal));
  });

  it.runIf(process.platform === 'win32')(
    'uses the configured Windows shell instead of passing PowerShell commands to cmd.exe',
    async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-interactive-cli-shell-'));
      tempRoots.push(cwd);
      _setInteractiveCliBroadcastForTest(() => {});
      const command = `& ${JSON.stringify(TEST_NODE)} -e ${JSON.stringify("process.stdout.write('powershell-ok')")}`;
      const started = startInteractiveCliSession({
        uid: 'account-a',
        command,
        cwd,
        maxLifetimeMs: 30_000,
      });

      const terminal = await eventually(
        () => readInteractiveCliSession('account-a', started.session_id),
        (view) => view.status !== 'running',
      );

      expect(terminal).toMatchObject({
        status: 'exited',
        exit_code: 0,
      });
      expect(terminal.output).toContain('powershell-ok');
    },
  );

  it('account-tags every push event, isolates reads, and redacts echoed UI secrets', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-interactive-cli-'));
    tempRoots.push(cwd);
    const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    _setInteractiveCliBroadcastForTest((channel, payload) => {
      events.push({ channel, payload: payload as Record<string, unknown> });
    });
    const script = [
      "process.stdout.write('Enter password: ');",
      "process.stdin.once('data', data => {",
      "  process.stdout.write('echo:' + data.toString().trim());",
      '  process.exit(0);',
      '});',
    ].join('');
    const started = startInteractiveCliSession({
      uid: 'account-a',
      cid: 'conversation-a',
      command: commandFor(script),
      cwd,
      maxLifetimeMs: 30_000,
    });

    await eventually(
      () => readInteractiveCliSession('account-a', started.session_id),
      (view) => view.prompt_kind === 'secret',
    );
    sendInteractiveCliInput('account-a', started.session_id, 'secret-code-42', {
      sensitive: true,
    });
    const terminal = await eventually(
      () => readInteractiveCliSession('account-a', started.session_id),
      (view) => view.status !== 'running',
    );

    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events.every(({ channel }) => channel === 'interactive-cli:event')).toBe(true);
    expect(events.every(({ payload }) => payload.user_id === 'account-a')).toBe(true);
    expect(events.every(({ payload }) => payload.conversation_id === 'conversation-a')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('secret-code-42');
    expect(terminal.output).toContain('[redacted]');
    expect(terminal.output).not.toContain('secret-code-42');
    expect(listInteractiveCliSessions('account-b')).toEqual([]);
    expect(() => readInteractiveCliSession('account-b', started.session_id))
      .toThrow('interactive CLI session not found');
    expect(() => sendInteractiveCliInput('account-b', started.session_id, 'steal'))
      .toThrow('interactive CLI session not found');

    closeInteractiveCliSession('account-a', started.session_id);
  });

  it('kills every running old-account process before the active account changes', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-interactive-cli-switch-'));
    tempRoots.push(cwd);
    const events: Array<Record<string, unknown>> = [];
    _setInteractiveCliBroadcastForTest((_channel, payload) => {
      events.push(payload as Record<string, unknown>);
    });
    const started = startInteractiveCliSession({
      uid: 'account-a',
      command: commandFor('setInterval(() => {}, 1000)'),
      cwd,
      maxLifetimeMs: 30_000,
    });

    notifyUserSwitch('account-a', 'account-b');

    expect(readInteractiveCliSession('account-a', started.session_id)).toMatchObject({
      status: 'closed',
      signal: 'account_switch',
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: 'closed',
      session_id: started.session_id,
      user_id: 'account-a',
      signal: 'account_switch',
    }));
    expect(closeInteractiveCliSessionsForUser('account-a')).toBe(0);
  });
});
