import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  CodexActivityHeartbeat,
  CodexMcpCallsInProgress,
  codexBackend,
} from '../../../../src/main/features/local_agents/backends/codex';
import * as userInput from '../../../../src/main/features/local_agents/cli_user_input';
import type { LocalEvent } from '../../../../src/main/features/local_agents/backends/base';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const describePosix = process.platform === 'win32' ? describe.skip : describe;

it.runIf(process.platform === 'win32').each(['cmd', 'npm'] as const)(
  'reaps Windows bootstrap descendants before recovery without stopping unrelated work via %s', async launch => {
  // A hung CLI may exit on stdin EOF while a tool keeps running. Recovery must
  // clean up the whole owned tree, not merely settle the failed parent turn.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-codex-tree-'));
  const node = process.env.ORKAS_TEST_NODE || process.execPath;
  const trace = path.join(directory, 'trace.json');
  const script = path.join(directory, 'fake.cjs');
  const shim = path.join(directory, 'fake.cmd');
  const delayedKill = path.join(directory, 'delayed-kill.cjs');
  fs.writeFileSync(delayedKill, `
setTimeout(() => {
  const child = require('node:child_process').spawn(process.argv[2], process.argv.slice(3), {
    stdio: 'ignore', windowsHide: true,
  });
  child.once('error', () => process.exit(1));
  child.once('exit', code => process.exit(code ?? 1));
}, 200);
`);
  // Exercise slow OS command startup deterministically. The real taskkill still
  // owns traversal; the test never substitutes the expected process outcome.
  const { spawn: originalSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  let delayedCommands = 0;
  const spawnSpy = vi.mocked(childProcess.spawn).mockImplementation(((command: string, args: string[], options: any) => {
    if (/[\\/]taskkill\.exe$/i.test(command)) {
      delayedCommands++;
      return originalSpawn(node, [delayedKill, command, ...args], options);
    }
    return originalSpawn(command, args, options);
  }) as typeof childProcess.spawn);
  const childSource = 'process.send("ready"); setTimeout(() => process.exit(0), 20000);';
  fs.writeFileSync(script, `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(childSource)}], {
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, detached: true,
});
const trace = ${JSON.stringify(trace)};
const state = { parent: process.pid, descendant: descendant.pid, ready: false, requests: [] };
const save = () => fs.writeFileSync(trace, JSON.stringify(state));
descendant.once('message', () => { state.ready = true; save(); });
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  let end;
  while ((end = input.indexOf('\\n')) >= 0) {
    const line = input.slice(0, end); input = input.slice(end + 1);
    if (line.trim()) state.requests.push(JSON.parse(line).method);
  }
  save(); // Deliberately never acknowledge bootstrap.
});
process.stdin.on('end', () => process.exit(0));
setTimeout(() => process.exit(0), 20000);
`);
  fs.writeFileSync(shim, `@echo off\r\n"${node}" "${script}" %*\r\n`);
  if (launch === 'npm') fs.writeFileSync(path.join(directory, 'fake.ps1'), '& "$basedir/node.exe" "$basedir/fake.cjs" $args\n');
  const unrelated = childProcess.spawn(node, ['-e', 'process.stdout.write("ready"); setTimeout(() => process.exit(0), 20000);'], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  const previous = process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS;
  const events: any[] = [];
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  };
  let owned: number[] = [];
  try {
    await once(unrelated.stdout!, 'data', { signal: AbortSignal.timeout(5000) });
    process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS = '1500';
    const run = codexBackend.run({ binPath: shim, prompt: 'Do not submit while bootstrap is unavailable',
      cwd: directory, signal: new AbortController().signal, timeoutMs: 10000,
      onEvent: event => { events.push(event); if (event.type === 'process-info') owned.push(Number(event.pid)); },
    });
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(trace, 'utf8')).ready).toBe(true), { timeout: 1000 });
    const observation = JSON.parse(fs.readFileSync(trace, 'utf8'));
    owned.push(observation.parent, observation.descendant);
    expect(owned.map(alive)).toEqual([true, true, true]);
    await run;
    const completed = JSON.parse(fs.readFileSync(trace, 'utf8'));
    expect(completed.ready).toBe(true);
    expect(completed.requests).toContain('initialize');
    expect(completed.requests).not.toContain('turn/start');
    expect(events.filter(event => event.type === 'done')).toEqual([
      expect.objectContaining({ status: 'failed', failureKind: 'cli_protocol', bootstrapTimeout: true, retrySafe: true }),
    ]);
    await vi.waitFor(() => expect(owned.map(alive)).toEqual([false, false, false]), { timeout: 5000 });
    expect(alive(unrelated.pid!)).toBe(true);
    expect(delayedCommands).toBeGreaterThan(0);
  } finally {
    if (previous === undefined) delete process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS;
    else process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS = previous;
    if (fs.existsSync(trace)) {
      const observation = JSON.parse(fs.readFileSync(trace, 'utf8'));
      owned.push(observation.parent, observation.descendant);
    }
    for (const pid of [...new Set(owned)].reverse()) if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* owned fixture already exited */ }
    }
    const stopped = once(unrelated, 'close', { signal: AbortSignal.timeout(5000) });
    unrelated.kill('SIGKILL');
    await stopped;
    await vi.waitFor(() => expect(owned.filter(pid => pid > 0).some(alive)).toBe(false), { timeout: 5000 });
    spawnSpy.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 15000);

it('reports a spawn failure for a missing working directory without blaming the executable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-missing-directory-'));
  const events: any[] = [];
  try {
    await codexBackend.run({
      binPath: process.execPath, prompt: 'never starts', cwd: path.join(dir, 'missing'),
      signal: new AbortController().signal, timeoutMs: 3000, onEvent: event => events.push(event),
    });
    expect(events.filter(event => event.type === 'done')).toEqual([
      expect.objectContaining({ status: 'failed', failureKind: 'cli_spawn', error: expect.stringMatching(/ENOENT|not found/i), retrySafe: true }),
    ]);
    expect(events.at(-1)).not.toHaveProperty('exitCode');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describePosix('local_agents/backends/codex process lifecycle', () => {
  let tempDir = '';
  let fakeCodexPath = '';

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-codex-backend-'));
    fakeCodexPath = path.join(tempDir, 'fake-codex');
    fs.writeFileSync(fakeCodexPath, `#!/usr/bin/env node
const fs = require('node:fs');
const specialScenarios = [
  'turn-error',
  'eof-completed', 'eof-failed', 'eof-interrupted', 'eof-answer', 'eof-truncated',
  'exit-with-child',
  'exit-initialize',
  'exit-turn-start',
  'bootstrap-hang',
  'resume-hang',
  'thread-start-hang',
  'resume-unavailable',
  'turn-start-hang',
  'protocol-failure',
  'fatal-lingers',
  'success-lingers',
  'late-answer',
  'interrupted-lingers',
  'idle-lingers',
  'idle-then-failed',
  'idle-then-closed',
  'idle-then-exit',
  'idle-then-interrupted',
  'idle-then-active',
  'idle-then-retrying',
  'idle-then-system-error',
  'system-error-lingers',
  'system-error-then-failed',
  'thread-closed',
  'computer-use-interrupted',
  'computer-use',
  'orkas-tool-only',
  'legacy-complete',
  'legacy-abort',
  'steer',
  'steer-rejected',
  'approval-denied',
  'permissions-full',
  'approval',
  'user-input-146',
  'user-input-151',
  'async-question',
  'v2-usage',
  'delta-activity',
  'mcp-elicitation-form',
  'mcp-elicitation-started',
  'mcp-elicitation',
  'unknown-request',
  'hang',
  'native-interrupt',
  'interrupt-ignored',
];
const scenario = specialScenarios.find((name) => process.argv.includes('--' + name))
  || 'resume-fallback';
const traceFlag = process.argv.indexOf('--trace');
const tracePath = traceFlag >= 0 ? process.argv[traceFlag + 1] : '';
const envTraceFlag = process.argv.indexOf('--env-trace');
if (envTraceFlag >= 0) {
  fs.writeFileSync(process.argv[envTraceFlag + 1], JSON.stringify({
    ORKAS_BRIDGE_ENV_FILE: process.env.ORKAS_BRIDGE_ENV_FILE ?? null,
    ORKAS_PC_DIR: process.env.ORKAS_PC_DIR ?? null,
    ORKAS_CANVAS_CLIENT: process.env.ORKAS_CANVAS_CLIENT ?? null,
  }));
}
const received = [];
let buffer = '';
let experimentalApiEnabled = false;
const terminalAtFlag = process.argv.indexOf('--terminal-at');
const terminalAtPath = terminalAtFlag >= 0 ? process.argv[terminalAtFlag + 1] : '';
const send = (message) => {
  const terminal = message.method === 'turn/completed' || message.method === 'thread/closed'
    || (message.method === 'error' && message.params?.willRetry === false)
    || (message.method === 'thread/status/changed' && ['idle', 'systemError'].includes(message.params?.status?.type));
  // Record the first terminal candidate before delivery, retaining the pipe and
  // system-error ordering window inside the settlement budget.
  if (terminalAtPath && terminal && !fs.existsSync(terminalAtPath)) fs.writeFileSync(terminalAtPath, String(Date.now()));
  process.stdout.write(JSON.stringify(message) + '\\n');
};
const record = (message) => {
  received.push(message);
  if (tracePath) fs.writeFileSync(tracePath, JSON.stringify(received));
};
const rejectUnnegotiatedPermissions = (message) => {
  if (experimentalApiEnabled || !Object.prototype.hasOwnProperty.call(message.params || {}, 'permissions')) {
    return false;
  }
  send({
    jsonrpc: '2.0',
    id: message.id,
    error: {
      code: -32600,
      message: message.method + '.permissions requires experimentalApi capability',
    },
  });
  return true;
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline);
    if (scenario === 'bootstrap-hang') { buffer = buffer.slice(newline + 1); continue; }
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    record(message);
    if (message.method === 'initialize') {
      if (scenario === 'exit-initialize') process.exit(0);
      experimentalApiEnabled = message.params?.capabilities?.experimentalApi === true;
      if (scenario === 'protocol-failure') {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'unsupported protocol' } });
      } else {
        send({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake-codex' } });
      }
    } else if (message.method === 'config/read') {
      send({ id: message.id, result: { config: { model_provider: 'openai' } } });
    } else if (message.method === 'account/read') {
      send({ id: message.id, error: { code: -32603, message: 'workspace routing discovery timed out' } });
    } else if (message.method === 'model/list') {
      send({ id: message.id, error: { code: -32603, message: 'catalog unavailable' } });
    } else if (message.method === 'thread/resume') {
      if (scenario === 'resume-hang') continue;
      if (scenario === 'resume-unavailable') {
        send({ id: message.id, error: { code: -32603, message: 'thread store temporarily unavailable' } });
        continue;
      }
      if (rejectUnnegotiatedPermissions(message)) continue;
      if (process.argv.includes('--metadata-only-resume')) {
        // The native 0.145.0 contract can resume without returning its stored
        // turns. Refuse full hydration here instead of allocating a huge fixture.
        if (message.params.excludeTurns !== true) {
          send({ id: message.id, error: { code: -32602, message: 'metadata-only resume required' } });
        } else {
          send({ id: message.id, result: { thread: { id: message.params.threadId, turns: [] } } });
        }
        continue;
      }
      send({ jsonrpc: '2.0', id: message.id, error: {
        code: -32600, message: 'no rollout found for thread id ' + message.params.threadId,
      } });
    } else if (message.method === 'thread/start') {
      if (scenario === 'thread-start-hang') continue;
      if (rejectUnnegotiatedPermissions(message)) continue;
      if (message.params.model === 'vendor/unavailable') {
        send({ id: message.id, error: { code: -32602, message: 'model unavailable' } });
        continue;
      }
      // Real 0.146.0 and 0.159.3 schemas omit these retired fields. An
      // adapter must not depend on unknown-field tolerance in a future CLI.
      if (['compactPrompt', 'includeApplyPatchTool', 'persistExtendedHistory'].some(key => key in message.params)) {
        send({ id: message.id, error: { code: -32602, message: 'retired thread/start field' } });
        continue;
      }
      send({ jsonrpc: '2.0', id: message.id, result: { threadId: 'fresh-thread' } });
    } else if (message.method === 'turn/interrupt') {
      if (scenario === 'interrupt-ignored') continue;
      send({ id: message.id, result: {} });
      send({ method: 'turn/completed', params: { threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
    } else if (message.method === 'turn/start') {
      if (scenario === 'exit-turn-start') process.exit(7);
      if (scenario === 'turn-start-hang') continue;
      if (process.argv.includes('--reject-effort') && message.params.effort === 'ultra') {
        send({ id: message.id, error: { code: -32602, message: 'Unsupported reasoning effort: ultra' } });
        continue;
      }
      if (rejectUnnegotiatedPermissions(message)) continue;
      send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1' } } });
      if (scenario === 'exit-with-child') {
        const child = require('node:child_process').spawn(process.execPath, ['-e',
          "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);"
        ], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
        child.once('message', () => {
          fs.writeFileSync(process.argv[process.argv.indexOf('--child-pid') + 1], String(child.pid));
          process.exit(7);
        });
        continue;
      }
      if (scenario !== 'resume-fallback') {
        if (scenario === 'turn-error') {
          const { method, error } = JSON.parse(process.argv[process.argv.indexOf('--failure') + 1]);
          const notify = (method, params) => send({ method, params: { threadId: 'fresh-thread', turnId: 'turn-1', ...params } });
          notify('error', { willRetry: true, error: { message: 'Temporary', codexErrorInfo: 'unauthorized' } });
          if (method === 'error') notify(method, { willRetry: false, error });
          else notify(method, { turn: { id: 'turn-1', status: 'failed', error } });
          continue;
        }
        if (scenario === 'delta-activity') {
          const notify = (method, params) => send({ method, params: { threadId: 'fresh-thread', turnId: 'turn-1', ...params } });
          for (const method of ['item/commandExecution/outputDelta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta']) {
            for (const delta of ['', undefined, null]) notify(method, { itemId: 'empty', delta });
          }
          notify('item/commandExecution/outputDelta', { itemId: 'command', delta: '\\n' });
          notify('item/reasoning/textDelta', { itemId: 'thinking', delta: 'x' });
          notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
          continue;
        }
        if (scenario === 'v2-usage') {
          const last = { inputTokens: 30, outputTokens: 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 32 };
          const total = { inputTokens: 130, outputTokens: 22, cachedInputTokens: 20, cacheWriteInputTokens: 5, reasoningOutputTokens: 3, totalTokens: 152 };
          const usage = { threadId: 'fresh-thread', turnId: 'turn-1', tokenUsage: { total, last, modelContextWindow: 128000 } };
          send({ method: 'thread/tokenUsage/updated', params: usage });
          send({ method: 'thread/tokenUsage/updated', params: usage });
          send({ method: 'turn/completed', params: { threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' } } });
          continue;
        }
        if (scenario === 'legacy-complete' || scenario === 'legacy-abort') {
          send({ jsonrpc: '2.0', method: 'codex/event', params: {
            type: 'task_started',
          } });
          send({ jsonrpc: '2.0', method: 'codex/event/exec', params: {
            msg: {
              type: 'exec_command_begin',
              call_id: 'legacy-exec',
              command: 'legacy command',
            },
          } });
          send({ jsonrpc: '2.0', method: 'codex/event', params: {
            type: 'exec_command_end',
            call_id: 'legacy-exec',
            output: 'legacy output',
            ...(scenario === 'legacy-complete' ? { exit_code: 2 } : {}),
          } });
          send({ jsonrpc: '2.0', method: 'codex/event', params: {
            type: 'patch_apply_begin',
            call_id: 'legacy-patch',
          } });
          send({ jsonrpc: '2.0', method: 'codex/event', params: {
            type: 'patch_apply_end',
            ...(scenario === 'legacy-complete' ? { success: false } : {}),
            call_id: 'legacy-patch',
          } });
          if (scenario === 'legacy-complete') {
            send({ jsonrpc: '2.0', method: 'codex/event', params: {
              type: 'agent_message_delta',
              delta: 'legacy result',
            } });
            send({ jsonrpc: '2.0', method: 'codex/event', params: {
              type: 'task_complete',
            } });
          } else {
            send({ jsonrpc: '2.0', method: 'codex/event', params: {
              type: 'turn_aborted',
            } });
          }
          continue;
        }
        send({ jsonrpc: '2.0', method: 'turn/started', params: {
          threadId: 'fresh-thread', turn: { id: 'turn-1' },
        } });
        if (scenario.startsWith('eof-')) {
          if (scenario === 'eof-failed' || scenario === 'eof-truncated') {
            send({ method: 'item/agentMessage/delta', params: { threadId: 'fresh-thread', itemId: 'answer', delta: 'Partial reply.' } });
          }
          const final = scenario === 'eof-truncated' ? '{"method":"turn/completed","params":' : JSON.stringify(
            scenario === 'eof-answer'
              ? { method: 'item/completed', params: { threadId: 'fresh-thread', item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Final 中文🙂 reply.' } } }
              : { method: 'turn/completed', params: { threadId: 'fresh-thread', turn: { id: 'turn-1', status: scenario.slice(4),
                  ...(scenario === 'eof-failed' ? { error: { message: 'Fixture connection failed' } } : {}) } } }
          );
          const bytes = Buffer.from(final);
          const split = bytes.indexOf(Buffer.from('中')) + 1;
          process.stdout.write(bytes.subarray(0, split));
          setTimeout(() => process.stdout.end(bytes.subarray(split), () => process.exit(0)), 20);
          continue;
        }
        if (scenario === 'fatal-lingers') {
          send({ jsonrpc: '2.0', method: 'error', params: {
            threadId: 'fresh-thread',
            turnId: 'turn-1',
            willRetry: false,
            error: { message: 'network retry limit reached' },
          } });
        } else if (scenario === 'late-answer') {
          const notify = (method, params) => send({ method, params: { threadId: 'fresh-thread', ...params } });
          notify('item/completed', { item: { type: 'agentMessage', id: 'work', phase: 'commentary', text: 'Checking…' } });
          notify('item/agentMessage/delta', { itemId: 'answer', delta: 'Do not ' });
          notify('item/agentMessage/delta', { itemId: 'answer', delta: 'release.' });
          notify('item/completed', { item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'Do not release.' } });
          notify('turn/completed', { turn: { id: 'turn-1', status: 'failed' } });
        } else if (scenario === 'success-lingers' || scenario === 'idle-lingers') {
          send({ jsonrpc: '2.0', method: 'item/started', params: {
            threadId: 'fresh-thread',
            item: { id: 'answer-linger', type: 'agentMessage', phase: 'final_answer' },
          } });
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
            threadId: 'fresh-thread', itemId: 'answer-linger', delta: 'terminal result',
          } });
          if (scenario === 'success-lingers') {
            send({ jsonrpc: '2.0', method: 'turn/completed', params: {
              threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
            } });
          } else {
            send({ jsonrpc: '2.0', method: 'thread/status/changed', params: {
              threadId: 'fresh-thread', status: { type: 'idle' },
            } });
          }
        } else if (scenario.startsWith('idle-then-')) {
          const status = type => send({ method: 'thread/status/changed', params: {
            threadId: 'fresh-thread', status: { type },
          } });
          if (scenario === 'idle-then-exit') {
            status('idle');
            process.stdout.end(() => process.exit(0));
            continue;
          }
          send({ method: 'item/agentMessage/delta', params: {
            threadId: 'fresh-thread', itemId: 'answer', delta: 'partial',
          } });
          status('idle');
          if (scenario === 'idle-then-system-error') {
            status('systemError');
          } else {
            const recovered = scenario === 'idle-then-active' || scenario === 'idle-then-retrying';
            if (scenario === 'idle-then-closed') send({ method: 'thread/closed', params: {
              threadId: 'fresh-thread',
            } });
            if (scenario === 'idle-then-active') status('active');
            if (scenario === 'idle-then-retrying') send({ method: 'error', params: {
              threadId: 'fresh-thread', willRetry: true,
            } });
            setTimeout(() => send({ method: 'turn/completed', params: {
              threadId: 'fresh-thread',
              turn: scenario === 'idle-then-interrupted'
                ? { id: 'turn-1', status: 'interrupted' }
                : { id: 'turn-1', status: 'failed', error: { message: 'Fixture failed' } },
            } }), recovered ? 350 : 10);
          }
        } else if (scenario === 'interrupted-lingers') {
          send({ jsonrpc: '2.0', method: 'turn/completed', params: {
            threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'interrupted' },
          } });
        } else if (scenario === 'system-error-lingers') {
          send({ jsonrpc: '2.0', method: 'thread/status/changed', params: {
            threadId: 'fresh-thread', status: { type: 'systemError' },
          } });
        } else if (scenario === 'system-error-then-failed') {
          send({ jsonrpc: '2.0', method: 'thread/status/changed', params: {
            threadId: 'fresh-thread', status: { type: 'systemError' },
          } });
          send({ jsonrpc: '2.0', method: 'thread/status/changed', params: {
            threadId: 'fresh-thread', status: { type: 'idle' },
          } });
          setTimeout(() => send({ jsonrpc: '2.0', method: 'turn/completed', params: {
            threadId: 'fresh-thread',
            turn: {
              id: 'turn-1',
              status: 'failed',
              error: { message: 'Selected model is at capacity. Please try a different model.' },
            },
          } }), 10);
        } else if (scenario === 'thread-closed') {
          send({ jsonrpc: '2.0', method: 'thread/closed', params: {
            threadId: 'fresh-thread',
          } });
        } else if (scenario === 'computer-use' || scenario === 'computer-use-interrupted') {
          // A Computer Use call through the bundled cua_repl MCP server, shaped
          // like Codex 0.163 app-server item notifications.
          const item = { id: 'cua-call-1', type: 'mcpToolCall', server: 'cua_repl', tool: 'js', arguments: {} };
          send({ jsonrpc: '2.0', method: 'item/started', params: {
            threadId: 'fresh-thread', turnId: 'turn-1', item: { ...item, status: 'inProgress' },
          } });
          send({ jsonrpc: '2.0', method: 'item/completed', params: {
            threadId: 'fresh-thread', turnId: 'turn-1', item: { ...item, status: 'completed' },
          } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: {
            threadId: 'fresh-thread',
            turn: { id: 'turn-1', status: scenario === 'computer-use' ? 'completed' : 'interrupted' },
          } });
        } else if (scenario === 'orkas-tool-only') {
          const item = { id: 'orkas-call-1', type: 'mcpToolCall', server: 'orkas', tool: 'library', arguments: {} };
          send({ jsonrpc: '2.0', method: 'item/started', params: {
            threadId: 'fresh-thread', turnId: 'turn-1', item: { ...item, status: 'inProgress' },
          } });
          send({ jsonrpc: '2.0', method: 'item/completed', params: {
            threadId: 'fresh-thread', turnId: 'turn-1', item: { ...item, status: 'completed' },
          } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: {
            threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
          } });
        } else if (scenario === 'approval') {
          send({
            jsonrpc: '2.0',
            id: 91,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'fresh-thread',
              turnId: 'turn-1',
              itemId: 'command-approval-1',
              command: 'npm test',
              reason: 'Run the focused test suite',
            },
          });
        } else if (scenario === 'approval-denied') {
          send({
            jsonrpc: '2.0',
            id: 92,
            method: 'item/fileChange/requestApproval',
            params: {
              threadId: 'fresh-thread',
              turnId: 'turn-1',
              itemId: 'file-approval-1',
              reason: 'Write outside the selected project',
              grantRoot: '/protected/outside',
            },
          });
        } else if (scenario === 'permissions-full') {
          send({
            jsonrpc: '2.0',
            id: 93,
            method: 'item/permissions/requestApproval',
            params: {
              threadId: 'fresh-thread',
              turnId: 'turn-1',
              approvalId: 'permissions-approval-1',
              reason: 'Use the requested permission profile',
              permissions: { fileSystem: { read: ['/workspace'] } },
            },
          });
        } else if (scenario === 'mcp-elicitation-started') {
          const started = (id, server, tool, args) => send({ jsonrpc: '2.0', method: 'item/started', params: {
            threadId: 'fresh-thread', turnId: 'turn-1',
            item: { id, type: 'mcpToolCall', server, tool, status: 'inProgress', arguments: args },
          } });
          // Real order (Codex 0.145 and 0.163): the call starts, then Codex
          // asks to approve it. Neighbouring calls must not be mistaken for it.
          started('mcp-other-server', 'github', 'search', { skill: 'pdf-tools', script: 'scripts/merge.py' });
          started('mcp-other-args', 'orkas', 'orkas_read_skill', { id: 'pdf-tools' });
          started('mcp-call', 'orkas', 'orkas_run_skill', { script: 'scripts/merge.py', skill: 'pdf-tools' });
          send({ jsonrpc: '2.0', id: 95, method: 'mcpServer/elicitation/request', params: {
            threadId: 'fresh-thread', turnId: 'turn-1', serverName: 'orkas', mode: 'form',
            message: 'Allow the orkas MCP server to run tool "orkas_run_skill"?',
            requestedSchema: { type: 'object', properties: {} },
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { skill: 'pdf-tools', script: 'scripts/merge.py' } },
          } });
        } else if (scenario === 'mcp-elicitation' || scenario === 'mcp-elicitation-form') {
          const toolApproval = scenario === 'mcp-elicitation';
          send({
            jsonrpc: '2.0',
            id: 95,
            method: 'mcpServer/elicitation/request',
            params: {
              threadId: 'fresh-thread',
              turnId: 'turn-1',
              serverName: 'orkas',
              mode: 'form',
              message: toolApproval
                ? 'Allow the orkas MCP server to run tool "browser"?'
                : 'Enter the workspace name',
              requestedSchema: { type: 'object', properties: {} },
              _meta: toolApproval
                ? {
                  codex_approval_kind: 'mcp_tool_call',
                  persist: ['session', 'always'],
                  tool_description: 'Control the visible Browser tabs',
                  tool_params: { operation: 'tabs' },
                  tool_params_display: [],
                }
                : {},
            },
          });
        } else if (scenario === 'async-question') {
          const item = { id: 'async-question', type: 'agentMessage', phase: 'final_answer', delivery: 'async', text: 'Which scope?', questions: [{ title: 'Which scope?', options: ['Current', 'All'] }] };
          send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'fresh-thread', turnId: 'turn-1', item } });
          send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'fresh-thread', turnId: 'turn-1', item } });
          send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'fresh-thread', item: { id: 'continued-work', type: 'commandExecution', command: 'pwd' } } });
        } else if (scenario === 'user-input-146' || scenario === 'user-input-151') {
          send({
            jsonrpc: '2.0',
            id: 94,
            method: 'item/tool/requestUserInput',
            params: {
              threadId: 'fresh-thread',
              turnId: 'turn-1',
              itemId: 'user-input-1',
              questions: [{
                id: 'environment',
                header: 'Environment',
                question: 'Choose target',
                options: [{ label: 'staging', description: 'Use staging' }],
                isOther: true,
                isSecret: false,
              }],
              ...(scenario === 'user-input-151' ? { isBlocking: true } : {}),
            },
          });
        } else if (scenario === 'unknown-request') {
          send({
            jsonrpc: '2.0',
            id: 95,
            method: 'future/server/request',
            params: {
              threadId: 'fresh-thread',
              turnId: 'turn-1',
              value: 'additive request from a future protocol',
            },
          });
        }
        continue;
      }
      send({ jsonrpc: '2.0', method: 'remoteControl/status/changed', params: {
        status: 'disabled',
        serverName: 'PRIVATE-HOST',
        installationId: '58f54cd1-0f34-44f3-b151-a2f4386fcf62',
        environmentId: null,
      } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1' },
      } });
      send({ jsonrpc: '2.0', method: 'error', params: {
        threadId: 'fresh-thread',
        turnId: 'turn-1',
        willRetry: true,
        error: { message: 'temporary network error' },
      } });
      send({ jsonrpc: '2.0', method: 'turn/plan/updated', params: {
        threadId: 'fresh-thread',
        turnId: 'turn-1',
        explanation: 'checking the fix',
        plan: [
          { step: 'inspect', status: 'completed' },
          { step: 'test', status: 'inProgress' },
        ],
      } });
      send({ jsonrpc: '2.0', method: 'thread/status/changed', params: {
        threadId: 'fresh-thread',
        status: { type: 'active', activeFlags: ['waitingOnApproval'] },
      } });
      send({ jsonrpc: '2.0', method: 'thread/status/changed', params: {
        threadId: 'fresh-thread',
        status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
      } });
      send({ jsonrpc: '2.0', method: 'hook/started', params: {
        threadId: 'fresh-thread',
        turnId: 'turn-1',
        run: {
          id: 'hook-1',
          eventName: 'afterTool',
          status: 'running',
        },
      } });
      send({ jsonrpc: '2.0', method: 'hook/completed', params: {
        threadId: 'fresh-thread',
        turnId: 'turn-1',
        run: {
          id: 'hook-1',
          eventName: 'afterTool',
          status: 'completed',
          entries: [{ text: 'hook line 1' }, { text: 'hook line 2' }],
        },
      } });
      send({ jsonrpc: '2.0', method: 'thread/compacted', params: {
        threadId: 'fresh-thread',
      } });
      send({ jsonrpc: '2.0', method: 'model/rerouted', params: {
        threadId: 'fresh-thread',
        fromModel: 'gpt-old',
        toModel: 'gpt-new',
        reason: 'capacity',
      } });
      send({ jsonrpc: '2.0', method: 'warning', params: {
        threadId: 'fresh-thread',
        message: 'temporary degraded mode',
      } });
      send({ jsonrpc: '2.0', method: 'warning', params: {
        threadId: 'another-thread',
        message: 'wrong thread warning',
      } });
      send({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: {
        threadId: 'fresh-thread',
        remaining: 42,
      } });
      send({ jsonrpc: '2.0', method: 'future/progress', params: {
        threadId: 'fresh-thread',
        stage: 'warming cache',
      } });
      send({ jsonrpc: '2.0', method: 'turn/diff/updated', params: {
        threadId: 'fresh-thread',
        diff: [
          'diff --git a/src/old.ts b/src/new.ts',
          '--- a/src/old.ts',
          '+++ b/src/new.ts',
        ].join('\\n'),
      } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'reasoning-1',
          type: 'reasoning',
          summary: ['checking protocol', 'checking renderer'],
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'patch-1', type: 'fileChange' },
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'patch-1', type: 'fileChange' },
      } });
      for (const item of [
        { id: 'denied', type: 'fileChange', status: 'declined' },
        { id: 'failed', type: 'commandExecution', exitCode: 1 },
      ]) send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'fresh-thread', turnId: 'turn-1', item } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'mcp-1',
          type: 'mcpToolCall',
          server: 'browser',
          tool: 'navigate',
          arguments: { url: 'https://example.com' },
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/mcpToolCall/progress', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'mcp-1', message: 'loading page',
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'mcp-1',
          type: 'mcpToolCall',
          server: 'browser',
          tool: 'navigate',
          result: { content: 'ok' },
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'exec-1', type: 'commandExecution', command: 'run tests' },
      } });
      for (let i = 0; i < 25; i += 1) {
        send({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: {
          threadId: 'fresh-thread', turnId: 'turn-1', itemId: 'exec-1',
          delta: i === 0 ? 'PRIVATE_COMMAND_DELTA' : '.',
        } });
      }
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1', itemId: 'reasoning-1', delta: 'checking model output',
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'reasoning-1',
          type: 'reasoning',
          summary: ['checking protocol', 'checking renderer'],
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'reasoning-delta-first', delta: 'reviewing streamed reasoning event',
      } });
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryPartAdded', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'reasoning-delta-first', part: 'fallback public summary part',
      } });
      send({ jsonrpc: '2.0', method: 'item/reasoning/textDelta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'reasoning-delta-first', delta: 'PRIVATE_REASONING_TEXT',
      } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'reasoning-delta-first',
          type: 'reasoning',
          summary: ['reviewing late reasoning summary'],
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'reasoning-delta-first', type: 'reasoning' },
      } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'reasoning-streamed', type: 'reasoning' },
      } });
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1', itemId: 'reasoning-streamed', delta: 'reviewing streamed protocol events',
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'reasoning-streamed', type: 'reasoning' },
      } });
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryPartAdded', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'reasoning-part-only', part: 'reviewing fallback summary part',
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'reasoning-part-only', type: 'reasoning' },
      } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'reasoning-raw-only',
          type: 'reasoning',
          text: 'PRIVATE_ITEM_REASONING_TEXT',
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'reasoning-raw-only',
          type: 'reasoning',
          text: 'PRIVATE_ITEM_REASONING_TEXT',
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'exec-delta-first', delta: 'PRIVATE_DELTA_FIRST_COMMAND_OUTPUT',
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'exec-delta-first',
          type: 'commandExecution',
          aggregatedOutput: 'delta-first command complete',
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: {
        threadId: 'another-thread', turnId: 'turn-other',
        itemId: 'wrong-thread-reasoning', delta: 'PRIVATE_WRONG_THREAD_REASONING',
      } });
      send({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: {
        threadId: 'another-thread', turnId: 'turn-other',
        itemId: 'wrong-thread-command', delta: 'PRIVATE_WRONG_THREAD_COMMAND',
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: {
          id: 'exec-1',
          type: 'commandExecution',
          command: 'run tests',
          aggregatedOutput: '.........................',
        },
      } });
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread',
        item: { id: 'answer-1', type: 'agentMessage', phase: 'final_answer' },
      } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
        threadId: 'fresh-thread', itemId: 'answer-1', delta: 'Codex result',
      } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread',
        item: {
          id: 'answer-1',
          type: 'agentMessage',
          phase: 'final_answer',
          text: 'Codex result!',
        },
      } });
      process.stdout.write('codex diagnostic banner\\n');
      process.stderr.write('\\u001b[33mtemporary stderr progress\\u001b[0m\\n');
      send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: {
        threadId: 'fresh-thread', usage: { input_tokens: 12, output_tokens: 3 },
      } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'turn/completed', params: {
          threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
        } });
      }, 20);
    } else if (scenario === 'approval' && message.id === 91) {
      if (message.result?.decision !== 'accept') {
        process.stderr.write('unexpected approval response: ' + JSON.stringify(message) + '\\n');
        process.exit(7);
      }
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'approval-answer', type: 'agentMessage', phase: 'final_answer' },
      } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'approval-answer', delta: 'approved',
      } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    } else if (scenario === 'approval-denied' && message.id === 92) {
      if (message.result?.decision !== 'decline') {
        process.stderr.write('file change was not denied: ' + JSON.stringify(message) + '\\n');
        process.exit(7);
      }
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'denied-answer', type: 'agentMessage', phase: 'final_answer' },
      } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'denied-answer', delta: 'denied safely',
      } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    } else if (scenario === 'permissions-full' && message.id === 93) {
      const expected = JSON.stringify({ fileSystem: { read: ['/workspace'] } });
      if (message.result?.scope !== 'turn' || JSON.stringify(message.result?.permissions) !== expected) {
        process.stderr.write('permission profile was not granted for the session: ' + JSON.stringify(message) + '\\n');
        process.exit(7);
      }
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'full-answer', type: 'agentMessage', phase: 'final_answer' },
      } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'full-answer', delta: 'auto approved',
      } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    } else if (scenario === 'mcp-elicitation-started' && message.id === 95) {
      send({ jsonrpc: '2.0', method: 'item/completed', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'mcp-call', type: 'mcpToolCall', server: 'orkas', tool: 'orkas_run_skill', status: 'completed', arguments: {} },
      } });
      // Same server and arguments, but the call that had them has finished.
      send({ jsonrpc: '2.0', id: 97, method: 'mcpServer/elicitation/request', params: {
        threadId: 'fresh-thread', turnId: 'turn-1', serverName: 'orkas', mode: 'form',
        message: 'Allow the orkas MCP server to run tool "orkas_run_skill"?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { skill: 'pdf-tools', script: 'scripts/merge.py' } },
      } });
    } else if (scenario === 'mcp-elicitation-started' && message.id === 97) {
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    } else if (scenario === 'mcp-elicitation' && message.id === 95) {
      if (message.result?.action !== 'accept' || JSON.stringify(message.result?.content) !== '{}') {
        process.stderr.write('mcp tool call was not approved: ' + JSON.stringify(message) + '\\n');
        process.exit(7);
      }
      send({
        jsonrpc: '2.0',
        id: 96,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'fresh-thread', turnId: 'turn-1', serverName: 'orkas', mode: 'form',
          message: 'Allow the orkas MCP server to run tool "browser"?',
          requestedSchema: { type: 'object', properties: {} },
          _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { operation: 'tabs' } },
        },
      });
    } else if (scenario === 'mcp-elicitation' && message.id === 96) {
      if (message.result?.action !== 'accept') {
        process.stderr.write('run grant did not approve the repeat call: ' + JSON.stringify(message) + '\\n');
        process.exit(7);
      }
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'mcp-answer', type: 'agentMessage', phase: 'final_answer' },
      } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'mcp-answer', delta: 'browser allowed',
      } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    } else if (scenario === 'mcp-elicitation-form' && message.id === 95) {
      if (message.result?.action !== 'decline') {
        process.stderr.write('form elicitation was not declined: ' + JSON.stringify(message) + '\\n');
        process.exit(7);
      }
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'form-answer', type: 'agentMessage', phase: 'final_answer' },
      } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'form-answer', delta: 'form declined',
      } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    } else if ((scenario === 'user-input-146' || scenario === 'user-input-151') && message.id === 94) {
      const answers = message.result?.answers?.environment?.answers;
      if (JSON.stringify(answers) !== JSON.stringify(['staging'])) {
        process.stderr.write('unexpected user input response: ' + JSON.stringify(message) + '\\n');
        process.exit(7);
      }
      send({ jsonrpc: '2.0', method: 'item/started', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        item: { id: 'input-answer', type: 'agentMessage', phase: 'final_answer' },
      } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
        threadId: 'fresh-thread', turnId: 'turn-1',
        itemId: 'input-answer', delta: 'staging selected',
      } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    } else if (message.method === 'turn/steer') {
      if (scenario === 'steer-rejected') {
        send({ jsonrpc: '2.0', id: message.id, error: {
          code: -32602,
          message: 'active turn is no longer steerable',
        } });
      } else {
        send({ jsonrpc: '2.0', id: message.id, result: { turnId: 'turn-1' } });
        send({ jsonrpc: '2.0', method: 'item/started', params: {
          threadId: 'fresh-thread', turnId: 'turn-1',
          item: { id: 'steer-answer', type: 'agentMessage', phase: 'final_answer' },
        } });
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
          threadId: 'fresh-thread', turnId: 'turn-1',
          itemId: 'steer-answer', delta: 'steered result',
        } });
      }
      send({ jsonrpc: '2.0', method: 'turn/completed', params: {
        threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' },
      } });
    }
  }
});
process.stdin.on('end', () => {
  if (scenario === 'resume-fallback' || scenario.startsWith('legacy-') || scenario === 'thread-closed') {
    process.exit(0);
  }
});
if (scenario === 'protocol-failure') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
if (scenario.endsWith('-lingers') || scenario === 'hang' || scenario === 'bootstrap-hang') setInterval(() => {}, 1000);
`);
    fs.chmodSync(fakeCodexPath, 0o755);
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });


  it.each([
    { model: undefined },
    { model: 'gpt-6.1-sol' },
    { model: 'custom/gpt-6.1-sol' },
  ])('leaves inherited and explicit model selection to Codex: $model', async ({ model }) => {
    const tracePath = path.join(tempDir, 'compat-trace-' + Math.random() + '.json');
    const events: any[] = [];
    await codexBackend.run({ binPath: fakeCodexPath, cliVersion: '0.156.1', modelOverride: model,
      resumeSessionId: 'existing-native-session', prompt: 'fixture', resumeFallbackPrompt: 'Fixture history and task',
      customArgs: ['--trace', tracePath], cwd: process.cwd(),
      signal: new AbortController().signal, timeoutMs: 2000, onEvent: event => events.push(event) });
    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    const terminal = events.filter(event => event.type === 'done');
    expect(terminal).toHaveLength(1);
    expect(terminal[0].status).toBe('completed');
    for (const method of ['thread/resume', 'thread/start', 'turn/start']) {
      const request = requests.find((entry: any) => entry.method === method);
      expect(request?.params).toBeDefined();
      expect(request.params.model).toBe(model);
    }
    expect(requests.filter((r: any) => ['config/read', 'account/read', 'model/list'].includes(r.method))).toEqual([]);
    expect(requests.find((r: any) => r.method === 'turn/start').params).not.toHaveProperty('effort');
  });

  it('keeps empty Codex deltas off the idle clock and activity rail while counting real bytes', async () => {
    const events: LocalEvent[] = [];
    const onActivity = vi.fn();
    await codexBackend.run({
      binPath: fakeCodexPath, cwd: tempDir, prompt: 'review', customArgs: ['--delta-activity'],
      signal: new AbortController().signal, timeoutMs: 5_000, onActivity, onEvent: e => events.push(e),
    });
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });
    expect(onActivity).toHaveBeenCalledTimes(2);
    expect(events.some(e => e.itemId === 'empty' || e.callId === 'empty')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'thinking', itemId: 'thinking', chars: 1 }));
    expect(events).toContainEqual(expect.objectContaining({ status: 'tool-progress', callId: 'command' }));
  });

  it('reports v2 usage live and at completion without adding repeated thread snapshots', async () => {
    const events: any[] = [];
    await codexBackend.run({
      binPath: fakeCodexPath, cwd: tempDir, prompt: 'review', customArgs: ['--v2-usage'],
      signal: new AbortController().signal, timeoutMs: 5_000, onEvent: e => events.push(e),
    });
    const usage = { input: 130, output: 22, cacheRead: 20, cacheCreate: 5 };
    expect(events).toContainEqual({ type: 'status', status: 'usage', usage });
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed', usage });
  });

  it('retains the late answer phase on failure without streaming any text twice', async () => {
    const events: any[] = [];
    await codexBackend.run({
      binPath: fakeCodexPath, cwd: tempDir, prompt: 'review', customArgs: ['--late-answer'],
      signal: new AbortController().signal, timeoutMs: 5_000, onEvent: e => events.push(e),
    });
    expect(events.filter(e => e.type === 'text-delta').map(e => e.text))
      .toEqual(['Checking…', 'Do not ', 'release.']);
    expect(events.at(-1)).toMatchObject({
      type: 'done', status: 'failed', output: 'Do not release.', outputPhase: 'final_answer',
    });
  });

  it('surfaces a model rejection from Codex without sending a turn', async () => {
    const tracePath = path.join(tempDir, 'unavailable-model.json');
    const events: any[] = [];
    await codexBackend.run({ binPath: fakeCodexPath, cliVersion: '0.156.1', modelOverride: 'vendor/unavailable',
      prompt: 'fixture', customArgs: ['--trace', tracePath], cwd: process.cwd(),
      signal: new AbortController().signal, timeoutMs: 2000, onEvent: event => events.push(event) });
    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    expect(requests.filter((entry: any) => entry.method === 'thread/start'))
      .toEqual([expect.objectContaining({ params: expect.objectContaining({ model: 'vendor/unavailable' }) })]);
    expect(requests.some((entry: any) => entry.method === 'turn/start')).toBe(false);
    expect(events.filter(event => event.type === 'done')).toEqual([
      expect.objectContaining({ status: 'failed', failureKind: 'cli_protocol' }),
    ]);
  });

  it.each([
    { method: 'error', info: 'cyberPolicy', message: 'Provider declined.', kind: 'content_refused' },
    { method: 'turn/completed', info: 'bioPolicy', message: 'Provider declined.', kind: 'content_refused' },
    { method: 'error', info: 'misalignmentPolicyViolation', message: 'Provider declined.', kind: 'content_refused' },
    { method: 'turn/completed', info: 'unauthorized', message: 'Sign in again.', kind: 'auth_failed' },
    { method: 'turn/completed', info: 'usageLimitExceeded', message: 'Try again at 5 pm.', kind: 'quota_exhausted' },
    { method: 'error', info: 'apiKeySpendLimitExceeded', message: 'Request failed.', kind: 'quota_exhausted' },
    { method: 'turn/completed', info: 'organizationSpendLimitExceeded', message: 'Request failed.', kind: 'quota_exhausted' },
    { method: 'error', info: 'rateLimitExceeded', message: 'Request failed.', kind: 'rate_limited' },
    { method: 'turn/completed', info: 'serverOverloaded', message: 'Request failed.', kind: 'upstream_unavailable' },
    { method: 'error', info: 'badRequest', message: 'Request failed.', kind: 'request_rejected' },
    { method: 'error', info: 'futureCode', message: 'Native explanation.', kind: undefined },
    { method: 'turn/completed', info: { responseStreamDisconnected: { httpStatusCode: 503 } },
      message: 'Stream ended early.', kind: undefined, status: 503 },
    { method: 'error', info: 'other', message: 'This content was flagged for possible cybersecurity risk. See details.', kind: 'content_refused' },
    { method: 'turn/completed', info: null, kind: 'auth_failed',
      message: 'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.' },
    { method: 'error', info: 'policyCapacityUnavailable', message: 'Policy capacity unavailable.', kind: undefined },
    { method: 'turn/completed', info: null, message: 'Example: This content was flagged for possible cybersecurity risk.', kind: undefined },
    { method: 'error', info: 'other', message: 'Please sign in again.', kind: undefined },
  ])('reports only the terminal Codex failure category for $method / $info / $kind', async ({ method, info, message, kind, status }) => {
    const events: any[] = [];
    const error = { message, codexErrorInfo: info, additionalDetails: 'private detail' };
    await codexBackend.run({ binPath: fakeCodexPath, prompt: 'fixture', cwd: tempDir,
      customArgs: ['--turn-error', '--failure', JSON.stringify({ method, error })],
      signal: new AbortController().signal, timeoutMs: 3000, onEvent: event => events.push(event) });
    const done = events.filter(event => event.type === 'done');
    expect(done).toEqual([expect.objectContaining({ status: 'failed', error: message })]);
    expect(done[0].upstreamErrorKind).toBe(kind);
    expect(done[0].upstreamStatus).toBe(status);
    expect(JSON.stringify(done)).not.toContain('private detail');
  });

  it.each([
    { info: { httpConnectionFailed: { httpStatusCode: 503 } }, detail: 'HTTP 503', status: 503 },
    { info: { responseStreamConnectionFailed: { httpStatusCode: 429 } }, detail: 'HTTP 429', status: 429 },
    { info: { responseStreamDisconnected: { httpStatusCode: 502 } }, detail: 'HTTP 502', status: 502 },
    { info: { responseTooManyFailedAttempts: { httpStatusCode: 504 } }, detail: 'HTTP 504', status: 504 },
    { info: 'projectSpendLimitExceeded', detail: 'projectSpendLimitExceeded', status: undefined },
    { info: 'contextWindowExceeded', detail: 'contextWindowExceeded', status: undefined },
    { info: 'private detail', detail: undefined, status: undefined },
    { info: { unknown: { httpStatusCode: 401 } }, detail: undefined, status: undefined },
    { info: { httpConnectionFailed: { httpStatusCode: 600 } }, detail: undefined, status: undefined },
    { info: { httpConnectionFailed: { httpStatusCode: '503' } }, detail: undefined, status: undefined },
  ])('uses only safe Codex facts when the terminal message is empty: $info', async ({ info, detail, status }) => {
    const events: any[] = [];
    const error = { message: ' ', codexErrorInfo: info, additionalDetails: 'private detail' };
    await codexBackend.run({ binPath: fakeCodexPath, prompt: 'fixture', cwd: tempDir,
      customArgs: ['--turn-error', '--failure', JSON.stringify({ method: 'error', error })],
      signal: new AbortController().signal, timeoutMs: 3000, onEvent: event => events.push(event) });
    const done = events.filter(event => event.type === 'done');
    expect(done).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(done[0].error).toBe(detail);
    expect(done[0].upstreamStatus).toBe(status);
    expect(JSON.stringify(done)).not.toContain('private detail');
  });

  it.each([
    { effort: 'low', model: 'gpt-6-sol', resume: false, rejected: false },
    { effort: 'max', model: undefined, resume: true, rejected: false },
    { effort: 'ultra', model: 'gpt-6-luna', resume: true, rejected: true },
  ])('submits explicit effort $effort once without depending on account routing', async ({ effort, model, resume, rejected }) => {
    const tracePath = path.join(tempDir, 'effort-' + effort + '.json');
    const events: any[] = [];
    await codexBackend.run({
      binPath: fakeCodexPath, cliVersion: '0.156.1', modelOverride: model, thinkingLevel: effort,
      resumeSessionId: resume ? 'fresh-thread' : undefined, prompt: 'fixture', cwd: tempDir,
      customArgs: ['--metadata-only-resume', '--reject-effort', '--trace', tracePath],
      signal: new AbortController().signal, timeoutMs: 2000, onEvent: event => events.push(event),
    });
    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    const turns = requests.filter((r: any) => r.method === 'turn/start');
    expect(turns).toHaveLength(1);
    expect(turns[0].params.effort).toBe(effort);
    expect(turns[0].params.model).toBe(model);
    expect(requests.filter((r: any) => ['config/read', 'account/read', 'model/list'].includes(r.method))).toEqual([]);
    expect(requests.filter((r: any) => r.method.startsWith('thread/')).map((r: any) => r.method))
      .toEqual([resume ? 'thread/resume' : 'thread/start']);
    const done = events.filter(event => event.type === 'done');
    expect(done).toHaveLength(1);
    if (rejected) {
      expect(done[0]).toMatchObject({ status: 'failed', retrySafe: false,
        error: expect.stringContaining('Unsupported reasoning effort: ultra') });
    } else {
      expect(done[0].status).toBe('completed');
    }
  });
  it.each(['completed', 'failed', 'interrupted', 'answer', 'truncated'])('preserves the final stdout record at EOF: %s', async scenario => {
    const events: any[] = [];
    await codexBackend.run({ binPath: fakeCodexPath, prompt: 'Complete the EOF fixture', cwd: tempDir,
      customArgs: ['--eof-' + scenario], signal: new AbortController().signal,
      timeoutMs: 3_000, onEvent: event => events.push(event) });
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', sessionId: 'fresh-thread' });
    if (scenario === 'failed') {
      expect(events.at(-1)).toMatchObject({ status: 'failed', error: 'Fixture connection failed', output: 'Partial reply.' });
    } else if (scenario === 'interrupted') {
      expect(events.at(-1).status).toBe('cancelled');
    } else if (scenario === 'truncated') {
      expect(events).toContainEqual({ type: 'raw-line', line: '{"method":"turn/completed","params":' });
      expect(events.filter(event => event.type === 'text-delta').map(event => event.text)).toEqual(['Partial reply.']);
    } else {
      expect(events.at(-1)).toMatchObject({ status: 'completed', output: scenario === 'answer' ? 'Final 中文🙂 reply.' : '' });
      expect(events.filter(event => event.type === 'text-delta').map(event => event.text))
        .toEqual(scenario === 'answer' ? ['Final 中文🙂 reply.'] : []);
    }
  });

  it.each(['0.145.0', '0.160.1'].flatMap(cliVersion => [true, false].map(resumed => ({ cliVersion, resumed }))))(
    'continues the same session with metadata only, or restores bounded context without a SID: $cliVersion / $resumed', async fixture => {
      const tracePath = path.join(tempDir, `metadata-${fixture.cliVersion}-${fixture.resumed}.json`);
      const events: any[] = [];
      const recovery = 'bounded recent dialogue\n\ncurrent turn';
      await codexBackend.run({
        binPath: fakeCodexPath, cliVersion: fixture.cliVersion,
        prompt: fixture.resumed ? 'incremental context\n\ncurrent turn' : recovery,
        ...(fixture.resumed ? { resumeSessionId: 'fresh-thread' } : {}),
        resumeFallbackPrompt: recovery,
        systemPrompt: 'durable Orkas instructions', reuseSessionInstructions: fixture.resumed,
        customArgs: ['--metadata-only-resume', '--trace', tracePath],
        cwd: tempDir, signal: new AbortController().signal, timeoutMs: 2_000,
        onEvent: event => events.push(event),
      });
      const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
      const resumes = requests.filter((entry: any) => entry.method === 'thread/resume');
      const starts = requests.filter((entry: any) => entry.method === 'thread/start');
      const turns = requests.filter((entry: any) => entry.method === 'turn/start');
      expect(resumes).toHaveLength(fixture.resumed ? 1 : 0);
      expect(starts).toHaveLength(fixture.resumed ? 0 : 1);
      if (fixture.resumed) {
        expect(resumes[0].params).toMatchObject({ threadId: 'fresh-thread', excludeTurns: true });
        expect(resumes[0].params).not.toHaveProperty('history');
        expect(resumes[0].params).not.toHaveProperty('developerInstructions');
      } else {
        expect(starts[0].params).not.toHaveProperty('excludeTurns');
        expect(starts[0].params.developerInstructions).toBe('durable Orkas instructions');
      }
      expect(turns).toHaveLength(1);
      expect(turns[0].params).toMatchObject({ threadId: 'fresh-thread',
        input: [{ type: 'text', text: fixture.resumed ? 'incremental context\n\ncurrent turn' : recovery }] });
      expect(events.filter(event => event.type === 'done')).toEqual([
        expect.objectContaining({ status: 'completed', sessionId: 'fresh-thread', output: 'Codex result!' }),
      ]);
    },
  );

  it('reports the acknowledged session once before the Codex turn reaches its terminal event', async () => {
    const ticks: string[] = [];
    await codexBackend.run({
      binPath: fakeCodexPath, prompt: 'Run fixture', cwd: tempDir,
      signal: new AbortController().signal, timeoutMs: 2_000,
      onSessionStarted: sessionId => ticks.push(sessionId),
      onEvent: event => { if (event.type === 'done') ticks.push('done'); },
    });
    expect(ticks).toEqual(['fresh-thread', 'done']);
  });

  it('rejects an expired required checkpoint before starting a new thread or submitting a turn', async () => {
    const tracePath = path.join(tempDir, 'required-resume-trace.json');
    const events: any[] = [];
    const onSessionStarted = vi.fn();
    await codexBackend.run({
      binPath: fakeCodexPath, prompt: 'Only continue the interrupted turn', cwd: tempDir,
      customArgs: ['--trace', tracePath], signal: new AbortController().signal, timeoutMs: 2_000,
      resumeSessionId: 'expired-thread', requireResumeSession: true, onSessionStarted,
      onEvent: event => events.push(event),
    });
    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    expect(requests.filter((entry: any) => /^(thread|turn)\//.test(entry.method)).map((entry: any) => entry.method))
      .toEqual(['thread/resume']);
    expect(onSessionStarted).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'failed', retrySafe: false });
    expect(events.at(-1).sessionId).toBeUndefined();
  });

  it('falls back from an expired resume, restores recovery context, and completes the turn', async () => {
    const tracePath = path.join(tempDir, 'resume-trace.json');
    const events: any[] = [];
    const protocolActivity = vi.fn();

    await codexBackend.run({
      binPath: fakeCodexPath,
      cliVersion: '0.145.0',
      prompt: 'current turn',
      resumeSessionId: 'expired-thread',
      resumeFallbackPrompt: 'bounded recovery\n\ncurrent turn',
      systemPrompt: 'durable Orkas instructions',
      reuseSessionInstructions: true,
      customArgs: ['--trace', tracePath],
      permissionPolicy: 'ask',
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onActivity: protocolActivity,
      onEvent: event => events.push(event),
    });

    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    // The fixture emits 25 command deltas even though the public rail coalesces
    // them. Every real delta must reach the idle clock without leaking output.
    expect(protocolActivity.mock.calls.length).toBeGreaterThanOrEqual(25);
    const initialize = requests.find((entry: any) => entry.method === 'initialize');
    const resume = requests.find((entry: any) => entry.method === 'thread/resume');
    const start = requests.find((entry: any) => entry.method === 'thread/start');
    const turn = requests.find((entry: any) => entry.method === 'turn/start');

    expect(initialize.params.capabilities).toEqual({ experimentalApi: true });
    expect(resume.params).not.toHaveProperty('model');
    expect(resume.params.excludeTurns).toBe(true);
    expect(resume.params).not.toHaveProperty('developerInstructions');
    expect(resume.params).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      permissions: ':workspace',
    });
    expect(start.params).not.toHaveProperty('model');
    expect(start.params).not.toHaveProperty('excludeTurns');
    expect(start.params.developerInstructions).toBe('durable Orkas instructions');
    expect(start.params).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      permissions: ':workspace',
    });
    expect(turn.params.input).toEqual([{ type: 'text', text: 'bounded recovery\n\ncurrent turn' }]);
    expect(turn.params).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      permissions: ':workspace',
    });
    expect(events).toContainEqual({
      type: 'text-delta',
      itemId: 'answer-1',
      phase: 'final_answer',
      text: 'Codex result',
    });
    expect(events).toContainEqual({
      type: 'text-delta',
      itemId: 'answer-1',
      phase: 'final_answer',
      text: '!',
    });
    expect(events).toContainEqual({
      type: 'status',
      status: 'usage',
      usage: { input: 12, output: 3 },
    });
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'log',
      message: expect.stringContaining('remoteControl/status/changed'),
    }));
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'log',
      message: expect.stringContaining('item/commandExecution/outputDelta'),
    }));
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'log',
      message: expect.stringContaining('item/reasoning/summaryTextDelta'),
    }));
    expect(events).toContainEqual({
      type: 'status',
      status: 'retrying',
      attempt: 1,
      message: 'temporary network error',
    });
    expect(events).toContainEqual({
      type: 'status',
      status: 'plan-updated',
      steps: [
        { step: 'inspect', status: 'completed' },
        { step: 'test', status: 'inProgress' },
      ],
      message: 'checking the fix',
    });
    expect(events).toContainEqual({
      type: 'status',
      status: 'waiting-approval',
    });
    expect(events).toContainEqual({
      type: 'status',
      status: 'waiting-input',
    });
    expect(events).toContainEqual({
      type: 'tool-event',
      tool: 'hook:afterTool',
      callId: 'hook-1',
      phase: 'use',
      input: { status: 'running' },
    });
    expect(events).toContainEqual({
      type: 'tool-event',
      tool: 'hook:afterTool',
      callId: 'hook-1',
      phase: 'result',
      output: 'hook line 1\nhook line 2',
    });
    expect(events).toContainEqual({
      type: 'status',
      status: 'compacted',
    });
    expect(events).toContainEqual({
      type: 'status',
      status: 'model-rerouted',
      fromModel: 'gpt-old',
      toModel: 'gpt-new',
      reason: 'capacity',
    });
    expect(events).toContainEqual({
      type: 'log',
      level: 'warn',
      message: 'temporary degraded mode',
      source: 'codex',
    });
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'log',
      message: expect.stringContaining('wrong thread warning'),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'log',
      level: 'debug',
      message: expect.stringContaining('account/rateLimits/updated'),
      source: 'codex',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'log',
      level: 'info',
      message: expect.stringContaining('future/progress'),
      source: 'codex',
    }));
    expect(events).toContainEqual({
      type: 'file-change',
      paths: ['src/new.ts'],
    });
    expect(events).toContainEqual({
      type: 'thinking',
      chars: 'checking protocol\nchecking renderer'.length,
      summary: 'checking protocol\nchecking renderer',
      itemId: 'reasoning-1',
    });
    expect(events).toContainEqual({
      type: 'thinking',
      chars: 'reviewing streamed protocol events'.length,
      summary: 'reviewing streamed protocol events',
      itemId: 'reasoning-streamed',
    });
    expect(events).toContainEqual({
      type: 'thinking',
      chars: 'reviewing fallback summary part'.length,
      summary: 'reviewing fallback summary part',
      itemId: 'reasoning-part-only',
    });
    expect(events).toContainEqual({
      type: 'thinking',
      chars: 'PRIVATE_ITEM_REASONING_TEXT'.length,
      itemId: 'reasoning-raw-only',
    });
    expect(events.filter(event => (
      event.type === 'thinking'
      && event.itemId === 'reasoning-delta-first'
      && event.heartbeat !== true
    ))).toEqual([{
      type: 'thinking',
      chars: 'reviewing late reasoning summary'.length,
      summary: 'reviewing late reasoning summary',
      itemId: 'reasoning-delta-first',
    }]);
    expect(events).toContainEqual({
      type: 'thinking',
      chars: 'reviewing streamed reasoning event'.length,
      summary: 'reviewing streamed reasoning event',
      itemId: 'reasoning-delta-first',
      heartbeat: true,
    });
    expect(events.filter(event => (
      event.type === 'status'
      && event.status === 'tool-progress'
      && event.callId === 'exec-1'
    ))).toHaveLength(0);
    expect(events.filter(event => (
      event.type === 'status'
      && event.status === 'tool-progress'
      && event.callId === 'exec-delta-first'
    ))).toEqual([
      {
        type: 'status',
        status: 'tool-progress',
        tool: 'exec_command',
        callId: 'exec-delta-first',
        heartbeat: true,
      },
    ]);
    const serializedEvents = JSON.stringify(events);
    for (const privateValue of [
      'PRIVATE_COMMAND_DELTA',
      'PRIVATE_REASONING_TEXT',
      'PRIVATE_ITEM_REASONING_TEXT',
      'PRIVATE_DELTA_FIRST_COMMAND_OUTPUT',
      'PRIVATE_WRONG_THREAD_REASONING',
      'PRIVATE_WRONG_THREAD_COMMAND',
      'wrong-thread-reasoning',
      'wrong-thread-command',
    ]) {
      expect(serializedEvents).not.toContain(privateValue);
    }
    for (const callId of ['denied', 'failed']) {
      expect(events).toContainEqual(expect.objectContaining({ callId, phase: 'result', isError: true }));
    }

    expect(events.filter(event => (
      event.type === 'tool-event'
      && event.tool === 'patch_apply'
      && event.callId === 'patch-1'
    ))).toEqual([
      {
        type: 'tool-event',
        tool: 'patch_apply',
        callId: 'patch-1',
        phase: 'use',
      },
      {
        type: 'tool-event',
        tool: 'patch_apply',
        callId: 'patch-1',
        phase: 'result',
      },
    ]);
    expect(events).toContainEqual({
      type: 'raw-line',
      line: 'codex diagnostic banner',
    });
    expect(events).toContainEqual({
      type: 'stderr-line',
      line: 'temporary stderr progress',
    });
    expect(events).toContainEqual({
      type: 'status',
      status: 'tool-progress',
      callId: 'mcp-1',
      message: 'loading page',
    });
    expect(events).toContainEqual({
      type: 'tool-event',
      tool: 'browser.navigate',
      callId: 'mcp-1',
      phase: 'use',
      input: { url: 'https://example.com' },
    });
    expect(events).toContainEqual({
      type: 'tool-event',
      tool: 'browser.navigate',
      callId: 'mcp-1',
      phase: 'result',
      output: { content: 'ok' },
    });
    expect(events.filter(event => (
      event.type === 'tool-event'
      && event.tool === 'exec_command'
      && event.callId === 'exec-1'
    ))).toEqual([
      {
        type: 'tool-event',
        tool: 'exec_command',
        callId: 'exec-1',
        phase: 'use',
        input: { command: 'run tests' },
      },
      {
        type: 'tool-event',
        tool: 'exec_command',
        callId: 'exec-1',
        phase: 'result',
        output: '.........................',
      },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'completed',
      sessionId: 'fresh-thread',
      output: 'Codex result!',
      usage: { input: 12, output: 3 },
    });
  });

  it('preserves a native thread and leaves the task unsubmitted when the thread store is temporarily unavailable', async () => {
    const tracePath = path.join(tempDir, 'resume-unavailable-trace.json');
    const events: LocalEvent[] = [];
    await codexBackend.run({
      binPath: fakeCodexPath, prompt: 'Current task', cwd: tempDir,
      customArgs: ['--resume-unavailable', '--trace', tracePath],
      signal: new AbortController().signal, timeoutMs: 5_000,
      resumeSessionId: 'existing-thread', resumeFallbackPrompt: 'Bounded context and current task',
      onEvent: event => events.push(event),
    });
    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    expect(requests.filter((entry: any) => /^(thread|turn)\//.test(entry.method)).map((entry: any) => entry.method))
      .toEqual(['thread/resume']);
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'failed', retrySafe: false, executionNotStarted: true });
  });

  it('bridges app-server command approval without persisting a native session grant', async () => {
    const events: any[] = [];
    const requestPermission = vi.fn(async () => 'allow_run' as const);

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'run tests',
      customArgs: ['--approval'],
      permissionPolicy: 'ask',
      requestPermission,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({
      id: 'command-approval-1',
      tool: 'command',
      description: 'Run the focused test suite',
      command: 'npm test',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'permission-request',
      id: 'command-approval-1',
      decision: 'allow',
      reason: 'user',
    }));
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'completed',
      output: 'approved',
    });
  });

  it('bridges an MCP tool-call elicitation to the host prompt and reuses the run grant', async () => {
    const events: any[] = [];
    const requestPermission = vi.fn(async () => 'allow_run' as const);

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'list the browser tabs',
      customArgs: ['--mcp-elicitation'],
      permissionPolicy: 'ask',
      requestPermission,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    // Second identical call is answered by the run-scoped grant, not a prompt.
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'mcp_tool',
      description: 'Allow the orkas MCP server to run tool "browser"?',
      command: '{"operation":"tabs"}',
      subject: 'orkas',
      // No item/started named this call, so the tool stays unknown rather
      // than being read out of Codex's English message.
      mcpCall: { server: 'orkas', input: { operation: 'tabs' } },
    }));
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'completed',
      output: 'browser allowed',
    });
  });

  it('names the tool of an MCP approval from the call Codex started for it', async () => {
    const requestPermission = vi.fn(async () => 'allow_once' as const);
    const events: any[] = [];
    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'merge the PDFs',
      customArgs: ['--mcp-elicitation-started'],
      permissionPolicy: 'ask',
      requestPermission,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(requestPermission).toHaveBeenCalledTimes(2);
    const [first, second] = requestPermission.mock.calls.map(call => (call as any[])[0]);
    expect(first).toMatchObject({
      tool: 'mcp_tool',
      subject: 'orkas',
      mcpCall: { server: 'orkas', tool: 'orkas_run_skill', input: { skill: 'pdf-tools', script: 'scripts/merge.py' } },
    });
    expect(second.mcpCall).toEqual({ server: 'orkas', input: { skill: 'pdf-tools', script: 'scripts/merge.py' } });
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });
  });

  it('declines a non-approval MCP elicitation without prompting the user', async () => {
    const events: any[] = [];
    const requestPermission = vi.fn(async () => 'allow_once' as const);

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'fill the form',
      customArgs: ['--mcp-elicitation-form'],
      permissionPolicy: 'ask',
      requestPermission,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(requestPermission).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'completed',
      output: 'form declined',
    });
  });

  it('denies a file change when the host approval bridge fails', async () => {
    const events: any[] = [];
    const requestPermission = vi.fn(async () => {
      throw new Error('renderer unavailable');
    });

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'write outside the project',
      customArgs: ['--approval-denied'],
      permissionPolicy: 'ask',
      requestPermission,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({
      id: 'file-approval-1',
      tool: 'file_change',
      description: 'Write outside the selected project',
      subject: '/protected/outside',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'permission-request',
      id: 'file-approval-1',
      decision: 'deny',
      reason: 'user',
    }));
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'completed',
      output: 'denied safely',
    });
  });

  it('auto-approves the requested Codex permission profile only in full-access mode', async () => {
    const tracePath = path.join(tempDir, 'permissions-full-trace.json');
    const events: any[] = [];
    const requestPermission = vi.fn(async () => 'deny' as const);

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'use the profile',
      customArgs: ['--permissions-full', '--trace', tracePath],
      permissionPolicy: 'full_access',
      requestPermission,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    const initializeIndex = requests.findIndex((entry: any) => entry.method === 'initialize');
    const permissionRequestIndexes = requests
      .map((entry: any, index: number) => ({ entry, index }))
      .filter(({ entry }: any) => Object.prototype.hasOwnProperty.call(entry.params || {}, 'permissions'));
    expect(initializeIndex).toBeGreaterThanOrEqual(0);
    expect(requests[initializeIndex].params.capabilities).toEqual({ experimentalApi: true });
    expect(permissionRequestIndexes).toHaveLength(2);
    expect(permissionRequestIndexes.every(({ index }: any) => index > initializeIndex)).toBe(true);
    expect(permissionRequestIndexes.map(({ entry }: any) => entry.method)).toEqual([
      'thread/start',
      'turn/start',
    ]);
    expect(permissionRequestIndexes.map(({ entry }: any) => entry.params.permissions)).toEqual([
      ':danger-full-access',
      ':danger-full-access',
    ]);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'permission-request',
      id: 'permissions-approval-1',
      autoDecided: 'allow',
      reason: 'full_access',
    }));
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'completed',
      output: 'auto approved',
    });
  });

  it('steers rich input into the exact active Codex turn and clears ingress at completion', async () => {
    const tracePath = path.join(tempDir, 'steer-trace.json');
    const ingressStates: any[] = [];
    let resolveIngress!: (value: any) => void;
    const ingressReady = new Promise<any>((resolve) => { resolveIngress = resolve; });
    const run = codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'long-running task',
      customArgs: ['--steer', '--trace', tracePath],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: () => {},
      onActiveRunIngress: (ingress) => {
        ingressStates.push(ingress);
        if (ingress) resolveIngress(ingress);
      },
    });

    const ingress = await ingressReady;
    const accepted = await ingress.submit({
      id: 'queue-msg-1',
      text: 'Use the new constraint.',
      localImages: [{ path: '/verified/chart.png', mediaType: 'image/png' }],
    });
    await run;

    expect(accepted).toEqual({ mode: 'steered', acceptedId: 'queue-msg-1' });
    const requests = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    const steer = requests.find((entry: any) => entry.method === 'turn/steer');
    expect(steer.params).toEqual({
      threadId: 'fresh-thread',
      expectedTurnId: 'turn-1',
      clientUserMessageId: 'queue-msg-1',
      input: [
        { type: 'text', text: 'Use the new constraint.' },
        { type: 'localImage', path: '/verified/chart.png' },
      ],
    });
    expect(ingressStates[0]).toBeTruthy();
    expect(ingressStates.at(-1)).toBeNull();
  });

  it('delivers an async question once while work continues and accepts its answer on the same turn', async () => {
    const events: any[] = [];
    let ingress: any;
    const requestUserInput = vi.fn();
    const run = codexBackend.run({
      binPath: fakeCodexPath, prompt: 'inspect scope', customArgs: ['--async-question'],
      cwd: tempDir, signal: new AbortController().signal, timeoutMs: 3000,
      requestUserInput,
      onEvent: event => events.push(event),
      onActiveRunIngress: value => { if (value) ingress = value; },
    });
    await vi.waitFor(() => expect(events.some(event => event.tool === 'exec_command')).toBe(true));
    expect(events.filter(event => event.type === 'async-message')).toHaveLength(1);
    expect(events.some(event => event.type === 'done')).toBe(false);
    expect(requestUserInput).not.toHaveBeenCalled();
    expect(await ingress.submit({ id: 'answer-1', text: 'Which scope?\nCurrent' })).toMatchObject({ mode: 'steered' });
    await run;
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });
    expect(events.at(-1).output).not.toContain('Which scope?');
  });

  it('retains a Codex steer as a follow-up when the native turn rejects it', async () => {
    let resolveIngress!: (value: any) => void;
    const ingressReady = new Promise<any>((resolve) => { resolveIngress = resolve; });
    const run = codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'non-steerable task',
      customArgs: ['--steer-rejected'],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: () => {},
      onActiveRunIngress: (ingress) => { if (ingress) resolveIngress(ingress); },
    });

    const ingress = await ingressReady;
    const result = await ingress.submit({ id: 'queue-msg-rejected', text: 'try now' });
    await run;

    expect(result).toMatchObject({
      mode: 'queued_followup',
      reason: expect.stringContaining('no longer steerable'),
    });
  });

  it('settles an abrupt CLI exit and reaps its child even when inherited pipes stay open', async () => {
    const childPidFile = path.join(tempDir, 'abrupt-child.pid');
    const events: any[] = [];
    const controller = new AbortController();
    let run: Promise<void> | undefined;
    try {
      run = codexBackend.run({
        binPath: fakeCodexPath, customArgs: ['--exit-with-child', '--child-pid', childPidFile],
        prompt: 'Run the fixture.', cwd: tempDir, signal: controller.signal,
        onEvent: e => events.push(e), timeoutMs: 5_000,
      });
      await run;
      const done = events.filter(e => e.type === 'done');
      expect(done).toHaveLength(1);
      expect(done[0]).toMatchObject({ status: 'failed' });
      expect(done[0].error).toContain('exited with code 7');
      const pid = Number(fs.readFileSync(childPidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      await expectProcessToExit(pid, 1_000);
    } finally {
      controller.abort();
      if (fs.existsSync(childPidFile)) {
        const pid = Number(fs.readFileSync(childPidFile, 'utf8'));
        if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch { /* fixture already gone */ } }
      }
      await run;
    }
  }, 8_000);

  it('terminates the child process when protocol initialization fails', async () => {
    const events: any[] = [];
    let pid = -1;

    try {
      await codexBackend.run({
        binPath: fakeCodexPath,
        prompt: 'never starts',
        customArgs: ['--protocol-failure'],
        cwd: process.cwd(),
        signal: new AbortController().signal,
        timeoutMs: 2_000,
        onEvent: event => {
          events.push(event);
          if (event.type === 'process-info') pid = Number(event.pid);
        },
      });

      expect(events.at(-1)).toMatchObject({
        type: 'done',
        status: 'failed',
        error: expect.stringContaining('unsupported protocol'),
        failureKind: 'cli_protocol',
        retrySafe: true,
      });
      await expectProcessToExit(pid);
    } finally {
      if (pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  });

  it.each([
    ['0.146 request shape', 'user-input-146', undefined],
    ['0.151 request shape', 'user-input-151', true],
  ])('answers item/tool/requestUserInput for the Codex %s', async (_label, scenario, isBlocking) => {
    const events: any[] = [];
    const requestUserInput = vi.fn(async () => ({
      cancelled: false,
      answers: { environment: ['staging'] },
    }));

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'choose an environment',
      customArgs: [`--${scenario}`],
      requestUserInput,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(requestUserInput).toHaveBeenCalledWith({
      id: 'user-input-1',
      signal: expect.any(AbortSignal),
      cancel: expect.any(Function),
      questions: [{
        id: 'environment',
        header: 'Environment',
        question: 'Choose target',
        options: [{ label: 'staging', description: 'Use staging' }],
        isOther: true,
        isSecret: false,
      }],
      ...(isBlocking === undefined ? {} : { isBlocking }),
    });
    expect(events.at(-1)).toMatchObject({
      type: 'done', status: 'completed', output: 'staging selected',
    });
  });

  it.each(['resolved', 'completed'])('closes native questions on CLI %s without sending stale RPC replies', async boundary => {
    const executable = path.join(tempDir, `question-${boundary}`);
    const trace = path.join(tempDir, `question-${boundary}.json`);
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const received = [];
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const finish = () => send({ method: 'turn/completed', params: { threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' } } });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  received.push(msg);
  fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(received));
  if (msg.method === 'initialize') send({ id: msg.id, result: {} });
  if (msg.method === 'thread/start') send({ id: msg.id, result: { threadId: 'fresh-thread' } });
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/started', params: { threadId: 'fresh-thread', turn: { id: 'turn-1' } } });
    for (const id of [94, 95]) send({ id, method: 'item/tool/requestUserInput', params: {
      threadId: 'fresh-thread', turnId: 'turn-1', itemId: 'question-' + id,
      questions: [{ id: 'scope', question: 'Choose scope' }], isBlocking: true,
    } });
  }
  if (msg.method === 'turn/steer') {
    send({ method: 'serverRequest/resolved', params: { threadId: 'other-thread', requestId: 95 } });
    send({ method: 'serverRequest/resolved', params: { threadId: 'fresh-thread', requestId: 94 } });
    send({ id: msg.id, result: { turnId: 'turn-1' } });
    if (${JSON.stringify(boundary)} === 'completed') finish();
  }
  if (msg.id === 95 && msg.result) finish();
});
`, { mode: 0o755 });
    const deliveries: Array<{ channel: string; payload: any }> = [];
    const events: any[] = [];
    let ingress: any;
    userInput._setBroadcastForTest((channel, payload) => { deliveries.push({ channel, payload }); });
    const run = codexBackend.run({
      binPath: executable, prompt: 'inspect', cwd: tempDir, signal: new AbortController().signal,
      timeoutMs: 5000, onEvent: event => events.push(event), onActiveRunIngress: value => { ingress = value; },
      requestUserInput: request => userInput.requestUserInput({ uid: 'u-input', cid: 'c-input', runId: 'codex-input', agentId: 'codex', agentName: 'Codex', cli: 'codex', request }),
    });
    try {
      // Startup shares the fixture's run budget; it is not an answer timeout.
      await vi.waitFor(() => expect(deliveries.filter(row => row.channel === 'local-agent:user-input')).toHaveLength(2), { timeout: 5000 });
      const ids = deliveries.filter(row => row.channel === 'local-agent:user-input').map(row => row.payload.request_id);
      await ingress.submit({ id: 'test-control', text: 'continue' });
      await vi.waitFor(() => expect(deliveries.some(row => row.channel === 'local-agent:user-input_cancelled' && row.payload.request_ids.includes(ids[0]))).toBe(true));
      expect(await userInput.respond(ids[0], 'u-input', { scope: ['Late'] })).toEqual({ handled: false });
      if (boundary === 'resolved') {
        expect(await userInput.respond(ids[1], 'u-input', { scope: ['Current'] })).toEqual({ handled: true, cancelled: false });
      }
      await run;
      expect(await userInput.respond(ids[1], 'u-input', { scope: ['Late'] })).toEqual({ handled: false });
      const replies = JSON.parse(fs.readFileSync(trace, 'utf8')).filter((row: any) => !row.method && [94, 95].includes(row.id));
      expect(replies).toEqual(boundary === 'resolved' ? [{ jsonrpc: '2.0', id: 95, result: { answers: { scope: { answers: ['Current'] } } } }] : []);
      expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });
    } finally {
      await run;
      userInput._resetForTest();
    }
  });

  it.each(['confirmed', 'late', 'host-closed'])('codex decline is sent once across %s completion', async boundary => {
    const executable = path.join(tempDir, 'question-decline');
    const trace = path.join(tempDir, 'question-decline.json');
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const replies = [];
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: {} });
  if (msg.method === 'thread/start') send({ id: msg.id, result: { threadId: 'fresh-thread' } });
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/started', params: { threadId: 'fresh-thread', turn: { id: 'turn-1' } } });
    send({ id: 94, method: 'item/tool/requestUserInput', params: {
      threadId: 'fresh-thread', turnId: 'turn-1', itemId: 'question-94',
      questions: [{ id: 'scope', question: 'Choose scope' }], isBlocking: true,
    } });
  }
  if (msg.id === 94 && msg.result) {
    replies.push(msg);
    send({ method: 'serverRequest/resolved', params: { requestId: 94 } });
    send({ method: 'serverRequest/resolved', params: { threadId: 'other-thread', requestId: 94 } });
    send({ method: 'serverRequest/resolved', params: { threadId: 'fresh-thread', requestId: 95 } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'fresh-thread', turnId: 'turn-1', itemId: 'barrier', delta: 'Unrelated receipts delivered.' } });
    fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(replies));
  }
  if (msg.method === 'turn/steer') {
    send({ method: 'serverRequest/resolved', params: { threadId: 'fresh-thread', requestId: 94 } });
    send({ id: msg.id, result: { turnId: 'turn-1' } });
    send({ method: 'turn/completed', params: { threadId: 'fresh-thread', turn: { id: 'turn-1', status: 'completed' } } });
  }
});
`, { mode: 0o755 });
    let requestId = '';
    let ingress: any;
    const events: any[] = [];
    userInput._setBroadcastForTest((channel, payload: any) => {
      if (channel === 'local-agent:user-input') requestId = payload.request_id;
    });
    const run = codexBackend.run({
      binPath: executable, prompt: 'inspect', cwd: tempDir, signal: new AbortController().signal,
      timeoutMs: 15000, onEvent: event => events.push(event), onActiveRunIngress: value => { ingress = value; },
      requestUserInput: request => userInput.requestUserInput({ uid: 'u-input', cid: 'c-input', runId: 'codex-input', agentId: 'codex', agentName: 'Codex', cli: 'codex', request }),
    });
    try {
      await vi.waitFor(() => expect(requestId).not.toBe(''), { timeout: 5000 });
      let finished = false;
      const cancel = userInput.cancelRequest(requestId, 'u-input').then(result => { finished = true; return result; });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'Unrelated receipts delivered.' })));
      expect(finished).toBe(false);
      if (boundary !== 'confirmed') {
        // The real child has consumed our reply. Withhold its receipt through
        // the host's receipt timeout; a second reply must never reach stdin.
        if (boundary === 'host-closed') userInput.cancelForRun('codex-input');
        await expect(cancel).resolves.toEqual({ handled: false, unknown: true });
        await expect(userInput.cancelRequest(requestId, 'u-input')).resolves.toEqual(
          boundary === 'host-closed' ? { handled: false, closed: true } : { handled: false, unknown: true },
        );
        expect(await userInput.respond(requestId, 'u-input', { scope: ['Late answer'] })).toEqual({ handled: false });
      }
      await ingress.submit({ id: 'test-control', text: 'continue' });
      if (boundary === 'confirmed') await expect(cancel).resolves.toEqual({ handled: true, cancelled: true });
      await run;
      await expect(userInput.cancelRequest(requestId, 'u-input')).resolves.toEqual({ handled: false, closed: true });
      expect(JSON.parse(fs.readFileSync(trace, 'utf8'))).toEqual([
        { jsonrpc: '2.0', id: 94, result: { answers: {} } },
      ]);
      expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });
    } finally {
      await run;
      userInput._resetForTest();
    }
  });

  it('fails an unknown app-server request immediately instead of waiting for the watchdog', async () => {
    const events: any[] = [];
    const startedAt = Date.now();

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'request future input',
      customArgs: ['--unknown-request'],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'failed',
      error: expect.stringContaining('future/server/request'),
      failureKind: 'cli_protocol',
      retrySafe: false,
    });
  });

  it.each([
    ['exit-initialize', true], ['exit-turn-start', false],
  ] as const)('keeps existing replay safety after a startup exit on %s', async (scenario, retrySafe) => {
    const events: any[] = [];
    await codexBackend.run({
      binPath: fakeCodexPath, prompt: 'startup exit', customArgs: [`--${scenario}`],
      cwd: tempDir, signal: new AbortController().signal, timeoutMs: 5000, onEvent: event => events.push(event),
    });
    const done = events.filter(event => event.type === 'done');
    expect(done).toEqual([expect.objectContaining({
      status: 'failed', failureKind: 'cli_spawn', retrySafe,
    })]);
    expect(done[0]).not.toHaveProperty('systemCode');
  });

  it('reports a spawn failure as one terminal event', async () => {
    const events: any[] = [];

    await codexBackend.run({
      binPath: path.join(tempDir, 'missing-codex-binary'),
      prompt: 'never starts',
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(events.at(-1)).toMatchObject({
      type: 'done',
      status: 'failed',
      error: expect.stringMatching(/ENOENT|not found/i),
      failureKind: 'cli_spawn',
      retrySafe: true,
    });
    expect(events.at(-1)).not.toHaveProperty('exitCode');
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
  });

  it('settles a fatal protocol error before a lingering CLI process exits', async () => {
    const events: any[] = [];
    let pid = -1;
    const terminalAtFile = path.join(tempDir, 'fatal-terminal-at');

    try {
      await codexBackend.run({
        binPath: fakeCodexPath,
        prompt: 'fails after starting',
        customArgs: ['--fatal-lingers', '--terminal-at', terminalAtFile],
        cwd: process.cwd(),
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        onEvent: event => {
          events.push(event);
          if (event.type === 'process-info') pid = Number(event.pid);
        },
      });

      const terminalAt = Number(fs.readFileSync(terminalAtFile, 'utf8'));
      expect(terminalAt).toBeGreaterThan(0);
      expect(Date.now() - terminalAt).toBeLessThan(750);
      expect(events.at(-1)).toMatchObject({
        type: 'done',
        status: 'failed',
        error: 'network retry limit reached',
      });
      await expectProcessToExit(pid, 2_000);
    } finally {
      if (pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  });

  it.each([
    {
      scenario: 'success-lingers',
      expected: { status: 'completed', output: 'terminal result' },
    },
    {
      scenario: 'idle-lingers',
      expected: { status: 'completed', output: 'terminal result' },
    },
    {
      scenario: 'idle-then-exit',
      expected: { status: 'completed', output: '' },
    },
    ...['idle-then-failed', 'idle-then-closed', 'idle-then-active', 'idle-then-retrying'].map(scenario => ({
      scenario,
      expected: { status: 'failed', error: 'Fixture failed', output: 'partial' },
    })),
    {
      scenario: 'idle-then-interrupted',
      expected: { status: 'cancelled', output: 'partial' },
    },
    {
      scenario: 'idle-then-system-error',
      expected: { status: 'failed', output: 'partial' },
    },
    {
      scenario: 'interrupted-lingers',
      expected: { status: 'cancelled' },
    },
    {
      scenario: 'system-error-lingers',
      expected: { status: 'failed' },
    },
    {
      scenario: 'system-error-then-failed',
      expected: {
        status: 'failed',
        error: 'Selected model is at capacity. Please try a different model.',
      },
    },
    {
      scenario: 'thread-closed',
      expected: { status: 'completed', output: '' },
    },
  ])('settles $scenario from its authoritative terminal event', async ({ scenario, expected }) => {
    const events: any[] = [];
    let pid = -1;
    const terminalAtFile = path.join(tempDir, `terminal-at-${scenario}`);

    try {
      await codexBackend.run({
        binPath: fakeCodexPath,
        prompt: 'terminal matrix',
        customArgs: [`--${scenario}`, '--terminal-at', terminalAtFile],
        cwd: process.cwd(),
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        onEvent: event => {
          events.push(event);
          if (event.type === 'process-info') pid = Number(event.pid);
        },
      });

      const terminalAt = Number(fs.readFileSync(terminalAtFile, 'utf8'));
      expect(terminalAt).toBeGreaterThan(0);
      expect(Date.now() - terminalAt).toBeLessThan(750);
      expect(events.at(-1)).toMatchObject({ type: 'done', ...expected });
      if (scenario === 'system-error-lingers') {
        expect(events.at(-1).error).toBeUndefined();
      }
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      await expectProcessToExit(pid, 2_000);
    } finally {
      if (pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  });

  // Computer Use only clears a user stop when it hears that the Codex turn
  // ended. Codex sends that from a hook that starts after turn/completed, which
  // Orkas's process reaping kills, so Orkas must deliver it itself.
  describe.runIf(process.platform === 'darwin')('Computer Use turn end', () => {
    async function runWithComputerUseClient(scenario: string) {
      const codexHome = fs.mkdtempSync(path.join(tempDir, 'codex-home-'));
      const clientDir = path.join(codexHome, 'computer-use', 'Codex Computer Use.app', 'Contents',
        'SharedSupport', 'SkyComputerUseClient.app', 'Contents', 'MacOS');
      fs.mkdirSync(clientDir, { recursive: true });
      const trace = path.join(codexHome, 'turn-ended.jsonl');
      // Deliberately slow, like the real client connecting to its service: the
      // record must still arrive after the run settles and the tree is reaped.
      fs.writeFileSync(path.join(clientDir, 'SkyComputerUseClient'), `#!/usr/bin/env node
setTimeout(() => {
  require('node:fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)) + '\\n');
}, 300);
`, { mode: 0o755 });
      const previousCodexHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = codexHome;
      const events: any[] = [];
      let pid = -1;
      let traceAtSettle = true;
      try {
        await codexBackend.run({
          binPath: fakeCodexPath,
          prompt: 'use computer use',
          customArgs: [`--${scenario}`],
          cwd: process.cwd(),
          signal: new AbortController().signal,
          timeoutMs: 5_000,
          onEvent: event => {
            events.push(event);
            if (event.type === 'process-info') pid = Number(event.pid);
          },
        });
        traceAtSettle = fs.existsSync(trace);
        await expectProcessToExit(pid, 2_000);
      } finally {
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
        if (pid > 0) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
        }
      }
      const readCalls = (): string[][] => fs.existsSync(trace)
        ? fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        : [];
      return { events, traceAtSettle, readCalls };
    }

    it.each([
      { scenario: 'computer-use', status: 'completed' },
      { scenario: 'computer-use-interrupted', status: 'cancelled' },
    ])('tells Computer Use the turn ended after a $status turn that used it', async ({ scenario, status }) => {
      const { events, traceAtSettle, readCalls } = await runWithComputerUseClient(scenario);

      expect(events.at(-1)).toMatchObject({ type: 'done', status, sessionId: 'fresh-thread' });
      // The run settles without waiting for the client.
      expect(traceAtSettle).toBe(false);
      await vi.waitFor(() => expect(readCalls()).toHaveLength(1), { timeout: 3_000, interval: 50 });
      await new Promise(resolve => setTimeout(resolve, 400));
      const calls = readCalls();
      expect(calls).toHaveLength(1);
      const [command, payload, ...rest] = calls[0];
      expect(command).toBe('turn-ended');
      expect(rest).toEqual([]);
      expect(JSON.parse(payload)).toEqual({
        type: 'agent-turn-complete',
        'thread-id': 'fresh-thread',
        'turn-id': 'turn-1',
        cwd: process.cwd(),
      });
    });

    it('does not call Computer Use for a turn that only used other MCP tools', async () => {
      const { events, readCalls } = await runWithComputerUseClient('orkas-tool-only');

      expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });
      expect(events.some(event => event.type === 'tool-event' && event.tool === 'orkas.library')).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(readCalls()).toEqual([]);
    });
  });

  it.each([
    {
      scenario: 'legacy-complete',
      expected: { status: 'completed', output: 'legacy result' },
    },
    {
      scenario: 'legacy-abort',
      expected: { status: 'cancelled', output: '' },
    },
  ])('supports the $scenario compatibility protocol', async ({ scenario, expected }) => {
    const events: any[] = [];

    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'legacy protocol',
      customArgs: [`--${scenario}`],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      onEvent: event => events.push(event),
    });

    expect(events).toContainEqual({
      type: 'status',
      status: 'running',
    });
    expect(events.filter(event => (
      event.type === 'tool-event' && event.callId === 'legacy-exec'
    ))).toEqual([
      {
        type: 'tool-event',
        tool: 'exec_command',
        callId: 'legacy-exec',
        phase: 'use',
        input: { command: 'legacy command' },
      },
      {
        type: 'tool-event',
        tool: 'exec_command',
        callId: 'legacy-exec',
        phase: 'result',
        ...(scenario === 'legacy-complete' ? { isError: true } : {}),
        output: 'legacy output',
      },
    ]);
    expect(events.filter(event => (
      event.type === 'tool-event' && event.callId === 'legacy-patch'
    ))).toEqual([
      {
        type: 'tool-event',
        tool: 'patch_apply',
        callId: 'legacy-patch',
        phase: 'use',
      },
      {
        type: 'tool-event',
        tool: 'patch_apply',
        callId: 'legacy-patch',
        phase: 'result',
        ...(scenario === 'legacy-complete' ? { isError: true } : {}),
      },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'done', ...expected });
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
  });

  it.each([
    { scenario: 'native-interrupt', mode: 'abort', status: 'cancelled' },
    { scenario: 'native-interrupt', mode: 'timeout', status: 'timeout' },
    { scenario: 'interrupt-ignored', mode: 'abort', status: 'cancelled' },
  ])('interrupts the active native turn before forced cleanup: $scenario / $mode', async ({ scenario, mode, status }) => {
    const trace = path.join(tempDir, `interrupt-${scenario}-${mode}.json`);
    const controller = new AbortController();
    const events: any[] = [];
    let pid = 0;
    try {
      await codexBackend.run({
        binPath: fakeCodexPath, prompt: 'Wait for cancellation', cwd: tempDir,
        customArgs: [`--${scenario}`, '--trace', trace], cliVersion: '0.145.0', modelOverride: 'fixture-model',
        signal: controller.signal, timeoutMs: mode === 'timeout' ? 800 : 5000,
        onEvent: event => {
          events.push(event);
          if (event.type === 'process-info') pid = Number(event.pid);
          if (mode === 'abort' && event.type === 'status' && event.status === 'running') controller.abort();
        },
      });
      const messages = JSON.parse(fs.readFileSync(trace, 'utf8'));
      expect(messages.filter((message: any) => message.method === 'turn/interrupt')).toEqual([
        { jsonrpc: '2.0', id: expect.any(Number), method: 'turn/interrupt', params: { threadId: 'fresh-thread', turnId: 'turn-1' } },
      ]);
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'done', status });
      await expectProcessToExit(pid);
    } finally {
      if (pid > 0) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
    }
  });

  it('reports cancellation when an in-flight Codex process is aborted', async () => {
    const events: any[] = [];
    let pid = -1;
    const controller = new AbortController();

    try {
      const run = codexBackend.run({
        binPath: fakeCodexPath,
        prompt: 'wait forever',
        customArgs: ['--hang'],
        cwd: process.cwd(),
        signal: controller.signal,
        timeoutMs: 5_000,
        onEvent: event => {
          events.push(event);
          if (event.type === 'process-info') pid = Number(event.pid);
        },
      });
      setTimeout(() => controller.abort(), 50);
      await run;

      expect(events.at(-1)).toMatchObject({ type: 'done', status: 'cancelled' });
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      await expectProcessToExit(pid);
    } finally {
      if (pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  });

  it('fails a hung bootstrap fast and retry-safe instead of waiting for the idle watchdog', async () => {
    const events: any[] = [];
    let pid = -1;
    const previous = process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS;
    process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS = '150';
    try {
      await codexBackend.run({
        binPath: fakeCodexPath,
        prompt: 'never answers initialize',
        customArgs: ['--bootstrap-hang'],
        cwd: process.cwd(),
        signal: new AbortController().signal,
        timeoutMs: 10_000,
        onEvent: event => {
          events.push(event);
          if (event.type === 'process-info') pid = Number(event.pid);
        },
      });

      const done = events.at(-1);
      expect(done).toMatchObject({ type: 'done', status: 'failed', failureKind: 'cli_protocol',
        bootstrapTimeout: true, timeoutKind: 'session_start', retrySafe: true, executionNotStarted: true,
        startupStage: 'initialize', startupElapsedMs: { initialize: expect.any(Number) } });
      expect(String(done.error)).toMatch(/bootstrap timed out/);
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      await expectProcessToExit(pid);
    } finally {
      if (previous === undefined) delete process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS;
      else process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS = previous;
      if (pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  });

  it.each([
    ['resume-hang', 'thread/resume'],
    ['thread-start-hang', 'thread/start'],
    ['turn-start-hang', 'turn/start'],
  ])('marks %s recovery safety from task submission, not its acknowledgement', async (scenario, stage) => {
    const trace = path.join(tempDir, `${scenario}.json`);
    const events: any[] = [];
    const checkpoint = vi.fn();
    const previous = process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS;
    // The child is a real Node process. Let it reach the deliberate hang before
    // asserting the phase-specific receipt and whether the task was submitted.
    process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS = '1500';
    try {
      await codexBackend.run({
        binPath: fakeCodexPath, prompt: 'current task', resumeSessionId: 'old-thread',
        resumeFallbackPrompt: 'bounded context and current task', cwd: tempDir,
        customArgs: [`--${scenario}`, '--trace', trace], signal: new AbortController().signal,
        timeoutMs: 5000, onSessionStarted: checkpoint, onEvent: event => events.push(event),
      });
      const requests = JSON.parse(fs.readFileSync(trace, 'utf8'));
      expect(requests.some((request: any) => request.method === 'turn/start')).toBe(scenario === 'turn-start-hang');
      if (scenario === 'resume-hang') {
        expect(requests.some((request: any) => request.method === 'thread/start')).toBe(false);
      }
      expect(events.filter(event => event.type === 'done')).toEqual([
        expect.objectContaining({ status: 'failed', bootstrapTimeout: true,
          timeoutKind: scenario === 'turn-start-hang' ? 'request_ack' : 'session_start',
          retrySafe: scenario !== 'turn-start-hang',
          startupStage: stage, startupElapsedMs: expect.objectContaining({ initialize: expect.any(Number), [stage]: expect.any(Number) }) }),
      ]);
      if (scenario === 'turn-start-hang') expect(events.at(-1)).not.toHaveProperty('executionNotStarted');
      expect(checkpoint).not.toHaveBeenCalled();
      expect(events.at(-1).sessionId).toBeUndefined();
      await expectProcessToExit(Number(events.find(event => event.type === 'process-info').pid));
    } finally {
      if (previous === undefined) delete process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS;
      else process.env.ORKAS_CODEX_BOOTSTRAP_TIMEOUT_MS = previous;
    }
  });

  it('does not hand the bridge env file to the Codex process itself', async () => {
    const envTracePath = path.join(tempDir, `env-${Date.now()}.json`);
    await codexBackend.run({
      binPath: fakeCodexPath,
      prompt: 'plain run',
      customArgs: ['--env-trace', envTracePath],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      timeoutMs: 10_000,
      bridge: {
        mcpConfigPath: path.join(tempDir, 'mcp.json'),
        server: {
          command: 'node',
          args: ['bridge.cjs'],
          env: { ORKAS_BRIDGE_ENV_FILE: path.join(tempDir, 'bridge.env'), ORKAS_PC_DIR: tempDir },
        },
      },
      onEvent: () => {},
    });

    const seen = JSON.parse(fs.readFileSync(envTracePath, 'utf8'));
    expect(seen.ORKAS_BRIDGE_ENV_FILE).toBeNull();
    expect(seen.ORKAS_PC_DIR).toBeNull();
    expect(seen.ORKAS_CANVAS_CLIENT).toBeNull();
  });

  it('reports timeout when Codex never emits a terminal event', async () => {
    const events: any[] = [];
    let pid = -1;

    try {
      await codexBackend.run({
        binPath: fakeCodexPath,
        prompt: 'wait forever',
        customArgs: ['--hang'],
        cwd: process.cwd(),
        signal: new AbortController().signal,
        timeoutMs: 100,
        onEvent: event => {
          events.push(event);
          if (event.type === 'process-info') pid = Number(event.pid);
        },
      });

      expect(events.at(-1)).toMatchObject({ type: 'done', status: 'timeout' });
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      await expectProcessToExit(pid);
    } finally {
      if (pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  });
});

describe('CodexActivityHeartbeat', () => {
  it('emits content-free pulses only for active reasoning and command items', () => {
    const activity = new CodexActivityHeartbeat();

    expect(activity.startReasoning('reasoning-1')).toBe(true);
    expect(activity.startReasoning('reasoning-1')).toBe(false);
    expect(activity.startCommand('command-1')).toBe(true);
    expect(activity.pulseEvents()).toEqual([
      { type: 'thinking', chars: 0, itemId: 'reasoning-1', heartbeat: true, synthetic: true },
      {
        type: 'status',
        status: 'tool-progress',
        tool: 'exec_command',
        callId: 'command-1',
        heartbeat: true,
        synthetic: true,
      },
    ]);

    activity.complete('reasoning-1');
    activity.complete('command-1');
    expect(activity.pulseEvents()).toEqual([]);
  });

  it('ignores empty/duplicate ids and removes active item kinds independently', () => {
    const activity = new CodexActivityHeartbeat();

    expect(activity.startReasoning('')).toBe(false);
    expect(activity.startCommand('')).toBe(false);
    expect(activity.startReasoning('reasoning-1')).toBe(true);
    expect(activity.startCommand('command-1')).toBe(true);
    expect(activity.startCommand('command-1')).toBe(false);
    activity.complete('unknown-id');
    expect(activity.pulseEvents()).toHaveLength(2);

    activity.complete('reasoning-1');
    expect(activity.pulseEvents()).toEqual([
      {
        type: 'status',
        status: 'tool-progress',
        tool: 'exec_command',
        callId: 'command-1',
        heartbeat: true,
        synthetic: true,
      },
    ]);
    activity.complete('command-1');
    expect(activity.pulseEvents()).toEqual([]);
  });

  it('never puts reasoning or command content into heartbeat payloads', () => {
    const activity = new CodexActivityHeartbeat();
    activity.startReasoning('reasoning-private');
    activity.startCommand('command-private');

    for (const event of activity.pulseEvents()) {
      expect(event).not.toHaveProperty('text');
      expect(event).not.toHaveProperty('delta');
      expect(event).not.toHaveProperty('output');
      expect(event.heartbeat).toBe(true);
      expect(event.synthetic).toBe(true);
    }
  });
});

async function expectProcessToExit(pid: number, timeoutMs = 750): Promise<void> {
  expect(pid).toBeGreaterThan(0);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Codex child process ${pid} is still alive after protocol failure`);
}

describe('CodexMcpCallsInProgress', () => {
  const call = (id: string, server: string, tool: string, args: unknown) => ({ id, type: 'mcpToolCall', server, tool, arguments: args });

  it('names the tool when every in-progress match on the server is the same tool', () => {
    const calls = new CodexMcpCallsInProgress();
    calls.start(call('a', 'orkas', 'library', { action: 'search', query: 'q' }));
    calls.start(call('b', 'orkas', 'library', { query: 'q', action: 'search' }));
    expect(calls.toolFor('orkas', { query: 'q', action: 'search' })).toBe('library');
  });

  it('leaves the tool unknown for different matching tools, other arguments or another server', () => {
    const calls = new CodexMcpCallsInProgress();
    calls.start(call('a', 'orkas', 'orkas_list_skills', {}));
    calls.start(call('b', 'orkas', 'orkas_list_connector_tools', {}));
    calls.start(call('c', 'github', 'search', { q: 'x' }));
    expect(calls.toolFor('orkas', {})).toBeUndefined();
    expect(calls.toolFor('orkas', { q: 'x' })).toBeUndefined();
    expect(calls.toolFor('gitlab', { q: 'x' })).toBeUndefined();
    expect(calls.toolFor('github', { q: 'x', extra: 1 })).toBeUndefined();
    expect(calls.toolFor('github', { q: 'x' })).toBe('search');
  });

  it('forgets a finished call and ignores items without a server, tool or id', () => {
    const calls = new CodexMcpCallsInProgress();
    calls.start(call('a', 'orkas', 'orkas_list_skills', {}));
    calls.start(call('b', 'orkas', 'orkas_list_connector_tools', {}));
    calls.complete('b');
    expect(calls.toolFor('orkas', {})).toBe('orkas_list_skills');
    calls.complete('a');
    calls.start(call('', 'orkas', 'x', {}));
    calls.start(call('c', '', 'x', {}));
    calls.start(call('d', 'orkas', '', {}));
    expect(calls.toolFor('orkas', {})).toBeUndefined();
  });

  it('keeps only the newest 32 unfinished calls', () => {
    const calls = new CodexMcpCallsInProgress();
    calls.start(call('stale', 'orkas', 'orkas_list_skills', { n: -1 }));
    for (let n = 0; n < 32; n += 1) calls.start(call(`c${n}`, 'orkas', 'library', { n }));
    expect(calls.toolFor('orkas', { n: -1 })).toBeUndefined();
    expect(calls.toolFor('orkas', { n: 0 })).toBe('library');
    expect(calls.toolFor('orkas', { n: 31 })).toBe('library');
  });
});
