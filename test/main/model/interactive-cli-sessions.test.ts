import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const diagnosticRows = vi.hoisted(() => [] as Array<Record<string, any>>);
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level =>
    [level, (message: string, data: Record<string, unknown>) => {
      if (message === 'interactive CLI diagnostic') diagnosticRows.push({ level, ...data });
    }])),
}));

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
import * as interactiveSessions from '../../../src/main/model/core-agent/interactive-cli-sessions';

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;
const tempRoots: string[] = [];

afterEach(() => {
  _resetInteractiveCliSessionsForTest();
  diagnosticRows.length = 0;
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
  it('retains correlated lifecycle facts without private command, output, identifiers or input', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cli-diagnostics-'));
    tempRoots.push(cwd);
    _setInteractiveCliBroadcastForTest((_channel, event: any) => {
      if (event.type === 'panel_state_request') reportInteractiveCliPanelState(
        'private-account', 'private-task', event.session_id, event.request_id, 'available');
    });
    const session = startInteractiveCliSession({ uid: 'private-account', cid: 'private-task',
      presentation: 'agent_terminal', cwd, command: TEST_NODE,
      args: ['-e', "process.stdout.write('Enter password: private-output'); process.stdin.once('data', () => process.exit(7));"] });
    await eventually(() => readInteractiveCliSession('private-account', session.session_id), v => !!v.prompt_kind);
    await readInteractiveCliPanelState('private-account', 'private-task', session.session_id);
    await readInteractiveCliPanelState('private-account', 'private-task', session.session_id);
    sendInteractiveCliInput('private-account', session.session_id, 'private-input', { sensitive: true });
    await waitInteractiveCliSession('private-account', session.session_id);
    expect(diagnosticRows.map(r => r.phase)).toEqual(expect.arrayContaining([
      'created', 'spawned', 'waiting_input', 'panel', 'input_queued', 'input_written', 'terminal',
    ]));
    expect(diagnosticRows.filter(r => r.phase === 'panel')).toHaveLength(1);
    expect(new Set(diagnosticRows.map(r => r.diagnostic_ref)).size).toBe(1);
    expect(diagnosticRows.at(-1)).toMatchObject({ session_created: true, process_started: true,
      status: 'error', exit_code: 7, input_attempts: 1, input_failures: 0 });
    const encoded = JSON.stringify(diagnosticRows);
    for (const value of ['private-account', 'private-task', 'private-output', 'private-input', session.session_id, cwd, TEST_NODE]) {
      expect(encoded).not.toContain(value);
    }
    expect(diagnosticRows.every(r => r.elapsed_ms >= 0 && r.elapsed_ms <= 7_200_000)).toBe(true);
  });

  it('distinguishes a created session from an executable that never started', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cli-spawn-diagnostic-'));
    tempRoots.push(cwd);
    _setInteractiveCliBroadcastForTest(() => {});
    const session = startInteractiveCliSession({ uid: 'account-a', cwd,
      command: path.join(cwd, 'missing-private-executable'), args: [] });
    await waitInteractiveCliSession('account-a', session.session_id);
    expect(diagnosticRows.at(-1)).toMatchObject({ phase: 'terminal', status: 'error',
      session_created: true, process_started: false, error_code: 'ENOENT', exit_code: null });
    expect(JSON.stringify(diagnosticRows)).not.toContain('missing-private-executable');
  });

  it('records asynchronous input failure and retains the terminal even after the diagnostic cap', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cli-input-diagnostic-'));
    tempRoots.push(cwd);
    _setInteractiveCliBroadcastForTest(() => {});
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
    });
    const write = vi.spyOn(child.stdin, 'write').mockImplementation(((_data: unknown, _encoding: unknown, callback: any) => {
      if (typeof callback === 'function') queueMicrotask(() => callback(Object.assign(new Error('private-input-failure'), { code: 'EPIPE' })));
      return false; // Backpressure alone must not be interpreted as a failed write.
    }) as any);
    vi.mocked(spawn).mockReturnValueOnce(child as any);
    const session = startInteractiveCliSession({ uid: 'account-a', cid: 'task-a',
      presentation: 'agent_terminal', cwd, command: 'private-command' });
    child.emit('spawn');
    for (let i = 0; i < 40; i++) sendInteractiveCliInput('account-a', session.session_id, 'private-input');
    await new Promise(resolve => setImmediate(resolve));
    expect(readInteractiveCliSession('account-a', session.session_id).status).toBe('running');
    expect(write).toHaveBeenCalledTimes(40); // No automatic replay.
    child.emit('close', 2, null);
    expect(diagnosticRows.length).toBeLessThanOrEqual(33);
    expect(diagnosticRows.at(-1)).toMatchObject({ phase: 'terminal', exit_code: 2,
      input_attempts: 40, input_failures: 40, error_code: 'EPIPE', omitted_records: expect.any(Number) });
    expect(diagnosticRows.at(-1)!.omitted_records).toBeGreaterThan(0);
    expect(JSON.stringify(diagnosticRows)).not.toMatch(/private-input|private-command/);
    write.mockRestore();
  });

  it('keeps an unknown synchronous input error private and does not retry it', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cli-unknown-diagnostic-'));
    tempRoots.push(cwd);
    _setInteractiveCliBroadcastForTest(() => {});
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValueOnce(child as any);
    const session = startInteractiveCliSession({ uid: 'account-a', cwd, command: 'private-command' });
    const write = vi.spyOn(child.stdin, 'write').mockImplementation(() => {
      throw Object.assign(new Error('private-message'), { code: 'private-error-code' });
    });
    expect(() => sendInteractiveCliInput('account-a', session.session_id, 'private-input')).toThrow('failed to write stdin');
    expect(write).toHaveBeenCalledOnce();
    expect(diagnosticRows.at(-1)).toMatchObject({ phase: 'input_failed', error_code: 'unknown', input_failures: 1 });
    expect(JSON.stringify(diagnosticRows)).not.toMatch(/private-/);
    write.mockRestore();
    child.emit('close', 0, null);
  });

  it('restores only live task-owned input panels without commands, foreign accounts or connector authorization', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-panel-restore-'));
    tempRoots.push(cwd);
    _setInteractiveCliBroadcastForTest(() => {});
    const start = (uid: string, cid: string | undefined, presentation?: 'agent_terminal' | 'browser_auth') =>
      startInteractiveCliSession({ uid, cid, presentation, cwd,
        command: TEST_NODE, args: ['-e', "process.stdout.write('Enter password: '); process.stdin.resume();"] });
    const own = start('account-a', 'task-a', 'agent_terminal');
    start('account-b', 'task-b', 'agent_terminal');
    start('account-a', undefined, 'agent_terminal');
    start('account-a', 'task-a', 'browser_auth');
    const closed = start('account-a', 'task-a', 'agent_terminal');
    closeInteractiveCliSession('account-a', closed.session_id);
    await eventually(() => readInteractiveCliSession('account-a', own.session_id), view => view.prompt_kind === 'secret');
    const restore = (interactiveSessions as any).listInteractiveCliPanelSnapshots;
    expect(restore).toEqual(expect.any(Function));
    const snapshots = restore('account-a');
    expect(snapshots).toEqual([expect.objectContaining({ session_id: own.session_id,
      user_id: 'account-a', conversation_id: 'task-a', presentation: 'agent_terminal',
      status: 'running', prompt_kind: 'secret', sensitive_hint: true })]);
    expect(snapshots[0]).not.toHaveProperty('command');
    expect(snapshots[0]).not.toHaveProperty('cwd');
    expect(restore('account-c')).toEqual([]);
    expect(listInteractiveCliSessions('account-a')).toHaveLength(4);
  });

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
