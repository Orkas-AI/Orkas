import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import nativeFs from 'node:fs';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const interactiveDiagnostics = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn((message, data) => {
    if (message === 'interactive CLI diagnostic') interactiveDiagnostics.push(data);
  }), warn: vi.fn((message, data) => {
    if (message === 'interactive CLI diagnostic') interactiveDiagnostics.push(data);
  }), error: vi.fn() }),
}));

import { makeMinimalPdf } from '../../../fixtures/make-minimal-pdf';

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;
const UID = 'u-localtools-001';
const CID = 'conv-edit';

it.each(['apply_patch', 'edit_file'])('advertises the accepted read/write baseline before a %s call', async name => {
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const tool = createLocalTools({}).find(tool => tool.name === name)!;
  expect(tool.description).toContain('unchanged baseline from this run');
  expect(tool.description).toContain('read_files and successful file-tool writes establish');
  expect(tool.description).toContain('bash reads/writes');
  expect(tool.description).toContain('do not');
  if (name === 'edit_file') {
    expect(tool.description).toContain('or a matching expected_hash');
    expect(tool.description).toContain('earlier turns alone do not');
  }
});

let tmpDir: string;
let prevWs: string | undefined;

it('binds the capacity receipt to the host user and conversation and withholds IDs for incomplete bindings', async () => {
  await allFilesAuto();
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const { _resetProcessSessionsForTest } = await import('../../../../src/core-agent/src/tools/process-session');
  const { startCommandSession } = await import('../../../../src/core-agent/src/tools/command-sessions');
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const executor = { execute: async () => {
    await pending;
    return { stdout: '', stderr: '', exitCode: 0, stdoutBytes: 0, stderrBytes: 0,
      startFailed: false, timedOut: false, outputLimitExceeded: false };
  } };
  const seed = async (owner: string) => JSON.parse((await startCommandSession(executor, 'private',
    { workingDir: tmpDir, state: { processSessionOwner: owner } }, 0, async () => ({ content: 'done' }))).content).session_id;
  const ctx = { workingDir: tmpDir, state: { commandSessionEnabled: true, processSessionOwner: 'forged' } };
  try {
    await seed('forged');
    await seed(UID + ':other');
    await seed('other:' + CID);
    for (const cid of [CID, undefined]) {
      const ids = await Promise.all(Array.from({ length: 12 }, () => seed(UID + ':' + (cid ?? ''))));
      const tools = createLocalTools({ userId: UID, cid });
      const result = await tools.find(t => t.name === 'bash')!.execute({ command: 'echo blocked', yield_time_ms: 0 }, ctx);
      expect(result.isError).toBe(true);
      const [message, details] = result.content.split('\n');
      expect(message).toMatch(/^E_PROCESS_SESSION_LIMIT: at most 12 /);
      if (!cid) {
        expect(details).toBeUndefined();
        continue;
      }
      expect(JSON.parse(details)).toEqual({ limit: 12, running_sessions: ids.map(session_id => ({ session_id, status: 'running' })) });
      const input = { action: 'read', session_id: ids[0], yield_time_ms: 0 };
      const foreign = createLocalTools({ userId: UID, cid: 'other' }).find(t => t.name === 'process_session')!;
      expect((await foreign.execute(input, ctx)).isError).toBe(true);
      expect(JSON.parse((await tools.find(t => t.name === 'process_session')!.execute(input, ctx)).content).status).toBe('running');
    }
  } finally { finish(); await _resetProcessSessionsForTest(); }
});

it('waits for a host-bound command without losing output tracking or conversation isolation', async () => {
  await allFilesAuto();
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const { _resetProcessSessionsForTest } = await import('../../../../src/core-agent/src/tools/process-session');
  const onShellFileObserved = vi.fn();
  const tools = createLocalTools({ userId: UID, cid: CID, onShellFileObserved });
  const bash = tools.find(t => t.name === 'bash')!;
  const session = tools.find(t => t.name === 'process_session')!;
  const foreign = createLocalTools({ userId: UID, cid: 'other-conversation' }).find(t => t.name === 'process_session')!;
  const quote = (s: string) => "'" + s.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''") + "'";
  const script = "console.log('ready');process.stdin.once('data',()=>{require('fs').writeFileSync('waited.txt','complete');process.exit(0)})";
  const command = `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} -e ${quote(script)}`;
  const ctx = { workingDir: tmpDir, state: { commandSessionEnabled: true, processSessionOwner: 'forged' } };
  try {
    const initial = JSON.parse((await bash.execute({ command, yield_time_ms: 0 }, ctx)).content);
    const input = { action: 'read', session_id: initial.session_id, wait_for: 'exit', yield_time_ms: 600000 };
    expect((await foreign.execute(input, ctx)).isError).toBe(true);
    expect(foreign.inspectReadContinuation!(input, ctx)).toBeUndefined();
    expect(session.inspectReadContinuation!(input, ctx)?.waiting).toBe(true);
    const pending = session.execute(input, ctx);
    await session.execute({ action: 'write', session_id: initial.session_id, chars: 'finish\n' }, ctx);
    const result = await pending;
    expect(JSON.parse(result.content)).toMatchObject({ status: 'exited', exit_code: 0 });
    expect(result.observations?.fileChanges).toEqual([expect.objectContaining({ sourcePath: path.join(tmpDir, 'waited.txt') })]);
    expect(fs.readFileSync(path.join(tmpDir, 'waited.txt'), 'utf8')).toBe('complete');
    expect(onShellFileObserved).toHaveBeenCalledTimes(1);
    expect((await session.execute(input, ctx)).observations).toBeUndefined();
  } finally { await _resetProcessSessionsForTest(); }
});

it('recovers the original complete command output after persistent Result Store failure', async () => {
  await allFilesAuto();
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const { _resetProcessSessionsForTest } = await import('../../../../src/core-agent/src/tools/process-session');
  const { capToolResultWithRetry } = await import('../../../../src/main/util/tool-result-cap');
  const workingDir = path.join(tmpDir, 'command-work');
  fs.mkdirSync(workingDir);
  const toolResultsDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'command-result-')));
  const ctx = { workingDir, state: {
    commandSessionEnabled: true, toolResultSpoolDir: toolResultsDir, acknowledgeCommandSpoolAdoption: true,
  } };
  const tools = createLocalTools({ userId: UID, cid: CID });
  const bash = tools.find(tool => tool.name === 'bash')!;
  const session = tools.find(tool => tool.name === 'process_session')!;
  const marker = 'start-of-original-output\n';
  const logTail = '\nend-of-original-output';
  const logSize = 1_200_000;
  const script = `require('fs').appendFileSync('starts.txt','1'); process.stdout.write(${JSON.stringify(marker)} + 'X'.repeat(${logSize}) + ${JSON.stringify(logTail)})`;
  const scriptPath = path.join(tmpDir, 'spool-fixture.cjs');
  fs.writeFileSync(scriptPath, script);
  const quote = (value: string) => `'${value.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
  const command = `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} ${quote(scriptPath)}`;
  const originalRename = nativeFs.renameSync;
  const adopt = (result: Parameters<typeof capToolResultWithRetry>[1]) =>
    capToolResultWithRetry('process_session', result, ctx, { toolResultsDir, maxInlineTokens: 8000 });
  try {
    const start = await bash.execute({ command, yield_time_ms: 0 }, ctx);
    expect(start.isError, start.content).toBeFalsy();
    const initial = JSON.parse(start.content);
    expect(initial.status).toBe('running');
    const read = () => session.execute({ action: 'read', session_id: initial.session_id,
      wait_for: 'exit', yield_time_ms: 10_000, cursor: 0, max_chars: 128 }, ctx);
    const terminal = await read();
    expect(JSON.parse(terminal.content)).toMatchObject({ exit_code: 0, truncated_before_cursor: true });
    expect(terminal.content).not.toContain('start-of-original-output');
    expect(terminal.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(terminal.observations?.fileChanges).toEqual([expect.objectContaining({ sourcePath: path.join(workingDir, 'starts.txt') })]);
    expect(terminal.streamedOutput).toBeDefined();

    const rename = vi.spyOn(nativeFs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === terminal.streamedOutput?.path) throw Object.assign(new Error('fixture storage failure'), { code: 'EACCES' });
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await expect(adopt(terminal)).rejects.toMatchObject({ code: 'TOOL_RESULT_PERSISTENCE_FAILED' });
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }

    // Both requests obtain their receipts before either can adopt the spool.
    const receipts = await Promise.all([read(), read()]);
    const recovered = await Promise.all(receipts.map(adopt));
    const stored = recovered.flatMap(result => result.persistedOutput ? [result.persistedOutput] : []);
    expect(stored).toHaveLength(1);
    expect(fs.readFileSync(stored[0].path, 'utf8')).toContain(marker + 'X'.repeat(logSize) + logTail);
    expect(recovered.every(result => !result.isError && !result.observations)).toBe(true);
    expect(fs.readdirSync(toolResultsDir)).toEqual([path.basename(stored[0].path)]);
    expect(fs.readFileSync(path.join(workingDir, 'starts.txt'), 'utf8')).toBe('1');
    const subsequent = await read();
    expect(JSON.parse(subsequent.content)).toMatchObject({ exit_code: 0 });
    expect(subsequent.streamedOutput).toBeUndefined();
    expect(subsequent.observations).toBeUndefined();
  } finally { await _resetProcessSessionsForTest(); }
}, process.platform === 'win32' ? 45_000 : 15_000);

it('routes browser runtime installation through the ordinary bash permission path', async () => {
  await allFilesAuto();
  const core = await import('../../../../src/core-agent/src/tools/builtin');
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  // A stub receipt proves dispatch without installing a package during tests.
  const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'fixture package manager receipt' });
  try {
    const bash = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'bash')!;
    expect(bash.inputSchema.properties).not.toHaveProperty('allow_browser_runtime_install');
    const command = 'npx playwright install chromium';
    const result = await bash.execute({ command }, { workingDir: tmpDir, state: {} } as any);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('fixture package manager receipt');
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0].command).toBe(command);
  } finally { execute.mockRestore(); }
});

it.each(['814b61b027f0', '79df9cc89f5f'])('does not add an agent-specific browser keyword veto to shell execution for %s', async agentId => {
  await allFilesAuto();
  const core = await import('../../../../src/core-agent/src/tools/builtin');
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'ordinary shell receipt' });
  try {
    const bash = createLocalTools({ userId: UID, cid: CID, agentId }).find(tool => tool.name === 'bash')!;
    const command = 'echo playwright';
    expect(await bash.execute({ command }, { workingDir: tmpDir, state: {} } as any)).toMatchObject({ content: 'ordinary shell receipt' });
    expect(execute).toHaveBeenCalledOnce();
  } finally { execute.mockRestore(); }
});

it('passes a prototype-named executable to the shell without inventing package approval', async () => {
  await allFilesApproval();
  const core = await import('../../../../src/core-agent/src/tools/builtin');
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'shell receipt' });
  try {
    const bash = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'bash')!;
    const result = await bash.execute({ command: 'constructor probe' }, { workingDir: tmpDir, state: {} } as any);
    expect(result).toMatchObject({ content: 'shell receipt' });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0].command).toBe('constructor probe');
  } finally { execute.mockRestore(); }
});

it('keeps network approval after a prototype-named executable and prevents dispatch on denial', async () => {
  await allFilesApproval();
  const core = await import('../../../../src/core-agent/src/tools/builtin');
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
  const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'must not run' });
  const requests: any[] = [];
  bp._setBroadcastForTest((_channel, request: any) => {
    requests.push(request);
    bp.respond(request.request_id, 'deny');
  });
  try {
    const bash = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'bash')!;
    const result = await bash.execute({ command: '__proto__ probe; curl https://example.com' }, {
      workingDir: tmpDir, state: {},
    } as any);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('network_egress');
    expect(execute).not.toHaveBeenCalled();
  } finally { execute.mockRestore(); bp._setBroadcastForTest(null); bp._resetForTest(); }
});

it('evaluates owned-file cleanup with prototype-named segments without exempting recursive deletion', async () => {
  const { bashDestructiveRiskIsOnlyProducedFileDeletion } = await import('../../../../src/main/model/core-agent/local-tools');
  const target = path.join(tmpDir, 'generated.txt');
  const owns = (candidate: string) => candidate === target;
  for (const hostPlatform of ['darwin', 'win32'] as const) {
    const remove = hostPlatform === 'win32'
      ? `Remove-Item -LiteralPath ${JSON.stringify(target)} -Force`
      : `rm -f ${JSON.stringify(target)}`;
    const recursive = hostPlatform === 'win32'
      ? `Remove-Item -LiteralPath ${JSON.stringify(target)} -Recurse -Force`
      : `rm -rf ${JSON.stringify(target)}`;
    expect(bashDestructiveRiskIsOnlyProducedFileDeletion(
      `constructor probe; ${remove}`, tmpDir, {}, owns, hostPlatform,
    )).toBe(true);
    expect(bashDestructiveRiskIsOnlyProducedFileDeletion(
      `__proto__ probe; ${recursive}`, tmpDir, {}, owns, hostPlatform,
    )).toBe(false);
  }
});

it('rejects retired process startup before asking permission or touching the workspace', async () => {
  await allFilesApproval();
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
  const { processStartTool } = await import('../../../../src/core-agent/src/tools/process-session');
  const start = vi.spyOn(processStartTool, 'execute');
  const asks: unknown[] = [];
  bp._setBroadcastForTest((_channel, request: any) => { asks.push(request); bp.respond(request.request_id, 'deny'); });
  const before = fs.readdirSync(tmpDir);
  try {
    const tool = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'process_session')!;
    const result = await tool.execute({ action: 'start', command: 'rm -rf must-not-start' }, { workingDir: tmpDir, state: {} } as any);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('action');
    expect(asks).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect(fs.readdirSync(tmpDir)).toEqual(before);
  } finally { start.mockRestore(); bp._setBroadcastForTest(null); bp._resetForTest(); }
});

it('offers detached lifetime explicitly without directing ordinary long tasks away from managed sessions', async () => {
  const { bashTool } = await import('../../../../src/core-agent/src/tools/builtin');
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const hostBash = createLocalTools({}).find(tool => tool.name === 'bash')!;
  const core = (bashTool.inputSchema.properties as any).run_in_background;
  const host = (hostBash.inputSchema.properties as any).run_in_background;
  expect(host).toEqual(core);
  expect(host.description).toContain('only when');
  expect(host.description).toContain('after the conversation ends');
  expect(host.description).toContain('timeoutMs does not apply');
  expect(host.description).toContain('Otherwise omit for long tasks and temporary services');
  expect(host.description).toContain('process_session');
  expect(host.description).not.toContain('Use for long builds');
});

it('keeps Redis service shutdown behind one-time host approval without executing it', async () => {
  await allFilesApproval();
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const { SandboxExecutor } = await import('../../../../src/core-agent/src/sandbox/executor');
  const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
  // A regression must fail without ever running the service-control command.
  const execute = vi.spyOn(SandboxExecutor.prototype, 'execute').mockImplementation(async () => {
    throw new Error('Command must not reach execution');
  });
  const requests: any[] = [];
  bp._setBroadcastForTest((_channel, info: any) => {
    requests.push(info);
    bp.respond(info.request_id, 'deny');
  });
  try {
    const bash = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'bash')!;
    const result = await bash.execute({ command: 'redis-cli -p 6379 shutdown nosave' }, {
      workingDir: tmpDir, state: {},
    } as any);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      can_allow_run: false,
      external_mutations: [{ kind: 'service_change', action: 'shutdown' }],
    });
    expect(execute).not.toHaveBeenCalled();
  } finally {
    execute.mockRestore();
    bp._setBroadcastForTest(null);
    bp._resetForTest();
  }
});

it.each([
  ['Get-Process fixture-runtime | ForEach-Object { if ($true) { Stop-Process -Id $_.Id -Force } }', true],
  ['Get-Process fixture-runtime | ForEach-Object { while ($true) { Stop-Process -Id $_.Id -Force; break } }', true],
  ['Get-Process fixture-runtime | ForEach-Object { for ($i=0; $i -lt 1; $i++) { Stop-Process -Id $_.Id -Force } }', true],
  ['if (Stop-Process -Name fixture-runtime -Force) { Write-Output done }', true],
  ['Get-Process fixture-runtime | ForEach-Object { if ($true) { Stop-Process -Id $_.Id -WhatIf } }', false],
  ['Get-Process fixture-runtime | ForEach-Object { while ($true) { Stop-Process -Id 10444 -Force; break } }', false],
  ['Get-Process fixture-runtime | ForEach-Object { Write-Output "if ($true) { Stop-Process -Id $_.Id -Force }" }', false],
  ['Write-Output { if ($true) { Stop-Process -Name fixture-runtime -Force } }', false],
  ['Get-Process fixture-runtime | ForEach-Object { Stop-Process -Id $_.Id -Force }', true],
  ['Get-Process fixture-runtime | % { Stop-Process -Id $_.Id -Force }', true],
  ['Stop-Process -Id (Get-Process fixture-runtime).Id -Force', true],
  ['Get-Process fixture-runtime | Stop-Process -Force', true],
  ['Stop-Process -Id 10444 -Force', false],
  ['Get-Process fixture-runtime | ForEach-Object { try { Stop-Process -Id $_.Id -Force } catch {} }', true],
  ['Get-Process fixture-runtime | ForEach-Object -Process { spps -Id $PSItem.Id -Force }', true],
  ['Stop-Process -Id (Get-Process -Name fixture-runtime).Id -Force', true],
  ['Stop-Process -Name fixture-runtime -ErrorVariable 10444 -Force', true],
  ['Get-Process fixture-runtime | ForEach-Object { Stop-Process -Id $_.Id -WhatIf }', false],
  ['Get-Process -Id 10444 | ForEach-Object { Stop-Process -Id $_.Id -Force }', false],
  ['Get-Process fixture-runtime | ForEach-Object { Write-Output "Stop-Process -Id $_.Id -Force" }', false],
] as const)('keeps the broad-selection approval boundary through host admission: %s', async (command, broad) => {
  await allFilesAuto();
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const core = await import('../../../../src/core-agent/src/tools/builtin');
  const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
  // Never execute a process-control command, including on a failing baseline.
  const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'fixture execution receipt' });
  const requests: any[] = [];
  bp._setBroadcastForTest((_channel, info: any) => {
    requests.push(info);
    bp.respond(info.request_id, 'deny');
  });
  try {
    const bash = createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' }).find(tool => tool.name === 'bash')!;
    const result = await bash.execute({ command }, { workingDir: tmpDir, state: {} } as any);
    if (broad) {
      expect.soft(requests).toHaveLength(1);
      expect.soft(requests[0]?.irreversible ?? []).toContain('untargeted_process_kill');
      expect.soft(result.isError).toBe(true);
      expect.soft(result.content).toContain('E_BASH_RISK_DENIED');
      expect.soft(execute).not.toHaveBeenCalled();
    } else {
      expect(requests).toHaveLength(0);
      expect(result.isError).toBeFalsy();
      expect(execute).toHaveBeenCalledExactlyOnceWith({ command }, expect.anything());
    }
  } finally {
    execute.mockRestore();
    bp._setBroadcastForTest(null);
    bp._resetForTest();
  }
});

describe('local-tools › Windows PowerShell compatibility preflight', () => {
  it.each([
    { platform: 'darwin', override: undefined, interpreter: '/bin/sh', syntax: 'POSIX shell syntax', outputDir: '$ORKAS_OUTPUT_DIR' },
    { platform: 'linux', override: 'cmd.exe', interpreter: '/bin/sh', syntax: 'POSIX shell syntax', outputDir: '$ORKAS_OUTPUT_DIR' },
    { platform: 'win32', override: undefined, interpreter: 'Windows PowerShell 5.1', syntax: 'use PowerShell syntax', outputDir: '$env:ORKAS_OUTPUT_DIR' },
    { platform: 'win32', override: 'C:\\Program Files\\PowerShell\\7\\PWSH.EXE', interpreter: 'PowerShell (`pwsh`)', syntax: 'use PowerShell syntax', outputDir: '$env:ORKAS_OUTPUT_DIR' },
    { platform: 'win32', override: 'cmd.exe', interpreter: 'cmd.exe', syntax: 'Use cmd syntax', outputDir: '%ORKAS_OUTPUT_DIR%' },
    { platform: 'win32', override: 'C:\\Program Files\\Git\\bin\\bash.exe', interpreter: 'Bash', syntax: 'Use Bash syntax', outputDir: '$ORKAS_OUTPUT_DIR' },
    { platform: 'win32', override: 'C:\\Private\\custom-shell.exe', interpreter: 'configured Windows shell', syntax: "Use the configured shell's syntax", outputDir: 'ORKAS_OUTPUT_DIR' },
  ] as const)('advertises $interpreter for $platform with shell override $override', async ({ platform, override, interpreter, syntax, outputDir }) => {
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const { toToolDefinition } = await import('../../../../src/core-agent/src/tools/base');
    vi.stubEnv('ORKAS_WINDOWS_SHELL', override);
    try {
      const tools = createLocalTools({ hostPlatform: platform });
      const tool = toToolDefinition(tools.find(candidate => candidate.name === 'bash')!);
      const command = (tool.inputSchema.properties as Record<string, { type: string; description: string }>).command;
      expect(tool.description).toContain(interpreter);
      expect(command).toMatchObject({ type: 'string', description: expect.stringContaining(syntax) });
      expect(command.description).toContain(`\`${outputDir}\``);
      expect(tool.inputSchema.required).toEqual(['command']);
      expect(tools.filter(candidate => candidate.name === 'bash')).toHaveLength(1);
      if (interpreter === '/bin/sh') expect(command.description).toContain('<(...)');
      if (!interpreter.includes('PowerShell')) {
        expect(tool.description).not.toContain('PowerShell');
        expect(command.description).not.toContain('PowerShell');
      }
      if (override?.includes('\\')) {
        expect(tool.description).not.toContain(override);
        expect(command.description).not.toContain(override);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    "Write-Output 'first && literal' && Write-Output second || Write-Output recovery",
    "$s = @'\necho 'left && right'\n'@\nWrite-Output $s",
    'Write-Output “literal && /dev/null”',
    'Write-Output ready # export EXAMPLE=value && /dev/null',
    'node --% /dev/null && literal',
  ])('authorizes original command bytes once before passing them to the shell adapter: %s', async command => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'completed' });
    try {
      const bash = createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' })
        .find(tool => tool.name === 'bash')!;
      const result = await bash.execute({ command }, { workingDir: tmpDir, state: {} } as any);
      expect(result.isError).toBeFalsy();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0][0].command).toBe(command);
    } finally { execute.mockRestore(); }
  });

  it.each(['bash', 'interactive_cli'])('keeps conditional removal behind approval: %s', async name => {
    await allFilesApproval();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const target = path.join(tmpDir, 'protected-chain-target.txt');
    fs.writeFileSync(target, 'keep');
    const command = `Write-Output ready && Remove-Item '${target.replace(/'/g, "''")}'`;
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => {
      requests.push(info);
      bp.respond(info.request_id, 'deny');
    });
    try {
      const tool = createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' })
        .find(candidate => candidate.name === name)!;
      const result = await tool.execute({ command, ...(name === 'bash' ? {} : { action: 'start' }) }, {
        workingDir: path.join(tmpDir, 'chain-workspace'), state: {},
      } as any);
      expect(requests).toHaveLength(1);
      expect(result.isError).toBe(true);
      expect(result.content).not.toContain('E_SHELL_SYNTAX_MISMATCH');
      expect(fs.readFileSync(target, 'utf8')).toBe('keep');
      expect(fs.existsSync(path.join(tmpDir, 'chain-workspace'))).toBe(false);
    } finally {
      bp._setBroadcastForTest(null);
      bp._resetForTest();
    }
  });

  it('rejects high-confidence POSIX syntax before execution and leaves PowerShell syntax alone', async () => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    expect(windowsPowerShellCompatibilityError('npm install && npm test', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('npm test || npm run report', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('echo done && mkdir -p api', 'win32')).toContain('POSIX mkdir -p');
    expect(windowsPowerShellCompatibilityError('npm test && (npm run report)', 'win32')).toContain('unsupported complex');
    expect(windowsPowerShellCompatibilityError('Write-Output "C:\\data\\" "&&"', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('Write-Output "C:\\data\\" "&&" && Write-Output done', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('Write-Output `&`&', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError("cat <<'TEXT'\nnode run-skill.cjs missing-skill probe\nTEXT", 'win32')).toContain('POSIX heredoc');
    expect(windowsPowerShellCompatibilityError('export TOKEN=x; head -n 3 a.txt > /dev/null', 'win32')).toContain('source/export');
    expect(windowsPowerShellCompatibilityError('mkdir -p api core/data core/analysis', 'win32')).toContain('POSIX mkdir -p');
    expect(windowsPowerShellCompatibilityError('curl -s http://localhost:8181/sse', 'win32')).toContain('curl.exe -s');
    expect(windowsPowerShellCompatibilityError('Write-Output ready; curl -s https://example.com', 'win32')).toContain('Invoke-WebRequest');
    expect(windowsPowerShellCompatibilityError('Write-Output "curl -s https://example.com"', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('curl.exe -s https://example.com', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('cmd /c curl -s https://example.com', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('curl -s https://example.com', 'darwin')).toBeNull();
    const priorShell = process.env.ORKAS_WINDOWS_SHELL;
    try {
      process.env.ORKAS_WINDOWS_SHELL = 'pwsh.exe';
      expect(windowsPowerShellCompatibilityError('curl -s https://example.com', 'win32')).toBeNull();
      process.env.ORKAS_WINDOWS_SHELL = 'cmd.exe';
      expect(windowsPowerShellCompatibilityError('curl -s https://example.com', 'win32')).toBeNull();
    } finally {
      if (priorShell === undefined) delete process.env.ORKAS_WINDOWS_SHELL;
      else process.env.ORKAS_WINDOWS_SHELL = priorShell;
    }
    expect(windowsPowerShellCompatibilityError('$env:TOKEN = "x"; Get-Content a.txt | Select-Object -First 3', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('New-Item -ItemType Directory -Force -Path "api", "core/data"', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('npm install && npm test', 'darwin')).toBeNull();
    expect(windowsPowerShellCompatibilityError('mkdir -p api core/data core/analysis', 'darwin')).toBeNull();
  });

  // U005 and 2026-11-14..21 samples: 56% of rejections were heredocs, mostly
  // `python - <<'PY'`. The old text pointed every heredoc at a `.ps1` file and
  // also reported assignments inside the Python source as POSIX syntax.
  it('reports only the command shapes around a Python or Node heredoc and points the script at a matching file', async () => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    const python = windowsPowerShellCompatibilityError(
      "cd LOCAL_AI; python - <<'PY'\nimport sqlite3\nDB=r\"C:\\Proje\\AYD.db\" # target\nhead = rows[:5] if rows and ok else []\nprint(head)\nPY",
      'win32',
    )!;
    expect(python).toContain('E_SHELL_SYNTAX_MISMATCH');
    expect(python).toContain('contains POSIX heredoc.');
    expect(python).not.toContain('inline environment');
    expect(python).not.toMatch(/contains[^.]*\bhead\b/);
    expect(python).toContain('`.py` file with `write_file`');
    expect(python).not.toContain('.ps1');

    const node = windowsPowerShellCompatibilityError(
      "node - <<'JS'\nconst ok = a && b || c;\nexport_name=1\nJS",
      'win32',
    )!;
    expect(node).toContain('contains POSIX heredoc.');
    expect(node).not.toContain('unsupported complex');
    expect(node).toContain('`.js` file with `write_file`');

    const fileWrite = windowsPowerShellCompatibilityError("cat > notes.md <<'EOF'\nexport TOKEN=x\nEOF", 'win32')!;
    expect(fileWrite).toContain('contains POSIX heredoc.');
    expect(fileWrite).not.toContain('source/export');
    expect(fileWrite).toContain('create that file with `write_file`');

    const printed = windowsPowerShellCompatibilityError("cat <<'TEXT'\nnode run-skill.cjs missing-skill probe\nTEXT", 'win32')!;
    expect(printed).toContain('`.ps1` file');
  });

  it('keeps reporting shell syntax in shell-receiver heredocs and outside heredocs', async () => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    const shellPayload = windowsPowerShellCompatibilityError("bash <<'SH'\nexport TOKEN=x\nSH", 'win32')!;
    expect(shellPayload).toContain('POSIX heredoc, source/export');
    expect(shellPayload).toContain('`.ps1` file');
    expect(shellPayload).toContain('$env:NAME = value');

    const afterPayload = windowsPowerShellCompatibilityError("python - <<'PY'\nprint(1)\nPY\nhead -n 3 out.txt", 'win32')!;
    expect(afterPayload).toContain('POSIX heredoc, head');
    expect(afterPayload).toContain('`.py` file');
    expect(afterPayload).toContain('Select-Object -First N');

    const assignment = windowsPowerShellCompatibilityError('NODE_ENV=production node app.js', 'win32')!;
    expect(assignment).toContain('POSIX inline environment assignment');
    expect(assignment).toContain('$env:NAME = value');
  });

  it('gives guidance only for the shapes it found', async () => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    const head = windowsPowerShellCompatibilityError('Get-Content a.txt | head -n 3', 'win32')!;
    expect(head).toContain('Select-Object -First N');
    expect(head).not.toContain('New-Item -ItemType Directory');
    expect(head).not.toContain('heredoc');
    expect(head).not.toContain('command chains are supported');

    const chain = windowsPowerShellCompatibilityError('cd app && python -m pytest -q 2>&1 | Select-Object -Last 15', 'win32')!;
    expect(chain).toContain('unsupported complex &&/|| chain');
    expect(chain).toContain('if ($?) { ... }');
    expect(chain).not.toContain('Select-Object -First N');

    const mixed = windowsPowerShellCompatibilityError('mkdir -p out > /dev/null', 'win32')!;
    expect(mixed).toContain('New-Item -ItemType Directory -Force');
    expect(mixed).toContain('`$null`');
  });

  it('distinguishes script initialization from environment assignment when rejecting a legacy shell command', async () => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    const source = windowsPowerShellCompatibilityError('source ./setup.sh', 'win32')!;
    expect(source).toContain('E_SHELL_SYNTAX_MISMATCH: Command was not executed.');
    expect(source).toContain('PowerShell initialization script');
    expect(source).toContain('`.sh`');
    expect(source).not.toContain('$env:NAME = value');

    const exported = windowsPowerShellCompatibilityError('export REPORT_MODE=summary', 'win32')!;
    expect(exported).toContain('Command was not executed.');
    expect(exported).toContain('$env:NAME = value');
    expect(exported).not.toContain('PowerShell initialization script');

    const mixed = windowsPowerShellCompatibilityError('source ./setup.sh; export REPORT_MODE=summary', 'win32')!;
    expect(mixed).toContain('PowerShell initialization script');
    expect(mixed).toContain('$env:NAME = value');
    expect(windowsPowerShellCompatibilityError('. ./setup.ps1; $env:REPORT_MODE = "summary"', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('Write-Output "source ./setup.sh; export REPORT_MODE=summary"', 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('source ./setup.sh; export REPORT_MODE=summary', 'darwin')).toBeNull();
  });

  it.each([
    "$s = @'\necho 'left && right'\n'@\nWrite-Output $s",
    "$s = @'\r\necho 'EXAMPLE=value sh fixture.sh'\r\n'@\r\nWrite-Output $s",
    '$s = @"\n"export EXAMPLE=value"\n"@\nWrite-Output $s',
    'Write-Output “literal && /dev/null”',
    'Write-Output ready # reference /dev/null && literal',
    '<#\nexport EXAMPLE=value\n#>\nWrite-Output ready',
    'Write-Output /dev/null',
    'node --% /dev/null && literal',
  ])('admits native literal regions without treating their contents as code: %s', async command => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    expect(windowsPowerShellCompatibilityError(command, 'win32')).toBeNull();
  });

  it('treats the native Export-Csv command name the same in either casing', async () => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    const args = ' -InputObject $record -Path report.csv -NoTypeInformation';
    expect(windowsPowerShellCompatibilityError('Export-Csv' + args, 'win32')).toBeNull();
    expect(windowsPowerShellCompatibilityError('export EXAMPLE=value', 'win32')).toContain('source/export');
    expect(windowsPowerShellCompatibilityError('export-csv' + args, 'win32')).toBeNull();
  });

  it.each([
    '$s = @"\n$(export EXAMPLE=value)\n"@',
    'Write-Output "$(head -n 1 fixture.txt)"',
    "<# literal export #> export EXAMPLE=value",
    "node --% literal\nexport EXAMPLE=value",
    "$s = @'\nexport literal\n'@\nexport EXAMPLE=value",
  ])('still checks executable expansion and real code after literal regions: %s', async command => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    expect(windowsPowerShellCompatibilityError(command, 'win32')).toContain('E_SHELL_SYNTAX_MISMATCH');
  });

  it.each([
    ['bash.exe', 'export EXAMPLE=value; head -n 1 fixture.txt > /dev/null'],
    ['cmd.exe', 'echo one && (echo two)'],
    ['powershell.exe', 'cmd /c echo one && (echo two)'],
    ['pwsh.exe', 'Write-Output one && (Write-Output two)'],
  ])('keeps native grammar with the actual selected interpreter: %s', async (shell, command) => {
    const { windowsPowerShellCompatibilityError } = await import('../../../../src/main/model/core-agent/local-tools');
    vi.stubEnv('ORKAS_WINDOWS_SHELL', shell);
    try { expect(windowsPowerShellCompatibilityError(command, 'win32')).toBeNull(); }
    finally { vi.unstubAllEnvs(); }
  });

  it.each([
    '$body = @{\n  page=1\n  limit=20\n}',
    '$body = @{\r\n\tpage=1\r\n}',
    '$body = [ordered]@{\n  date=Get-Date -Format yyyyMMdd\n  path=Join-Path $root "report.txt"\n}',
    '$body = @{\n  inner=@{\n    key=1\n  }\n  total=1 + 2\n}',
    '$body = @{\n  page=1 # pagination\n  name="}"\n  date=Get-Date -Format yyyyMMdd\n}',
  ])('allows compact PowerShell hashtable entries like their spaced equivalents: %s', async command => {
    const { windowsPowerShellCompatibilityError: check } = await import('../../../../src/main/model/core-agent/local-tools');
    expect(check(command.replaceAll('=', ' = '), 'win32')).toBeNull();
    expect(check(command, 'win32')).toBeNull();
  });

  it.each([
    '$body = @{\n  page=1\n}\nMODE=test node app.js',
    '$body = @{\n  run={\n    MODE=test node app.js\n  }\n}',
    'Write-Output "@{" # @{\nMODE=test node app.js',
    '$body = @{\n  page=1\n}\nGet-Content report.txt | head -n 1',
  ])('still rejects POSIX syntax alongside hashtable data: %s', async command => {
    const { windowsPowerShellCompatibilityError: check } = await import('../../../../src/main/model/core-agent/local-tools');
    const error = check(command, 'win32');
    expect(error).toContain('E_SHELL_SYNTAX_MISMATCH');
    expect(error).toContain(command.includes('MODE=') ? 'POSIX inline environment assignment' : 'Select-Object');
    expect(check(command, 'darwin')).toBeNull();
  });

  it.each(['bash', 'interactive_cli'])('passes accepted here-string and hashtable bytes to the command starter once: %s', async name => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const { bashTool } = await import('../../../../src/core-agent/src/tools/builtin');
    const interactive = await import('../../../../src/main/model/core-agent/interactive-cli-sessions');
    const command = "$s = @'\necho 'left && right'\n'@\n$body = @{\n  page=1\n  value=$s\n}\nWrite-Output $body";
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: JSON.stringify({ status: 'exited', exit_code: 0 }) });
    const view = { session_id: 'fixture-session', status: 'exited', exit_code: 0, output: '', urls: [] } as any;
    const start = vi.spyOn(interactive, 'startInteractiveCliSession').mockReturnValue(view);
    const read = vi.spyOn(interactive, 'readInteractiveCliSession').mockReturnValue(view);
    try {
      const tool = createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' }).find(tool => tool.name === name)!;
      const result = await tool.execute(name === 'bash' ? { command } : { action: 'start', command }, { workingDir: tmpDir, state: {} } as any);
      expect(result.isError).toBeFalsy();
      if (name === 'bash') {
        expect(execute).toHaveBeenCalledOnce();
        expect(execute.mock.calls[0][0].command).toBe(command);
        expect(start).not.toHaveBeenCalled();
      } else {
        expect(start).toHaveBeenCalledOnce();
        expect(start.mock.calls[0][0].command).toBe(command);
        expect(execute).not.toHaveBeenCalled();
      }
    } finally { execute.mockRestore(); start.mockRestore(); read.mockRestore(); }
  });

  it.each(['bash', 'interactive_cli'])('retains one approval for mutations after literal here-string data: %s', async name => {
    await allFilesApproval();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const target = path.join(tmpDir, 'here-string-protected.txt');
    fs.writeFileSync(target, 'keep');
    const command = `$s = @'\necho 'left && right'\n'@\n$body = @{\n  page=1\n}\nRemove-Item '${target.replace(/'/g, "''")}'`;
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => { requests.push(info); bp.respond(info.request_id, 'deny'); });
    try {
      const tool = createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' }).find(tool => tool.name === name)!;
      const result = await tool.execute({ command, ...(name === 'bash' ? {} : { action: 'start' }) }, {
        workingDir: path.join(tmpDir, 'here-string-workspace'), state: {},
      } as any);
      expect(result.isError).toBe(true);
      expect(result.content).not.toContain('E_SHELL_SYNTAX_MISMATCH');
      expect(requests).toHaveLength(1);
      expect(fs.readFileSync(target, 'utf8')).toBe('keep');
      expect(fs.existsSync(path.join(tmpDir, 'here-string-workspace'))).toBe(false);
    } finally { bp._setBroadcastForTest(null); bp._resetForTest(); }
  });

  it('rejects the PowerShell curl alias before launching the command', async () => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const execute = vi.spyOn(core.bashTool, 'execute').mockImplementation(async () => {
      throw new Error('The incompatible curl alias must not reach execution');
    });
    try {
      const bash = createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' })
        .find(tool => tool.name === 'bash')!;
      const result = await bash.execute({ command: 'curl -s http://localhost:8181/sse' }, {
        workingDir: tmpDir, state: {},
      } as any);
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain('E_SHELL_SYNTAX_MISMATCH');
      expect(result.content).toContain('Command was not executed.');
      expect(result.content).toContain('curl.exe -s');
      expect(execute).not.toHaveBeenCalled();
    } finally { execute.mockRestore(); }
  });

  it('blocks incompatible commands through the two current command starters before spawning them', async () => {
    await allFilesAuto();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const tools = localTools.createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' });
    const bash = tools.find((tool) => tool.name === 'bash')!;
    const interactive = tools.find((tool) => tool.name === 'interactive_cli')!;
    const marker = path.join(tmpDir, 'must-not-run.txt');
    const command = `node -e "require('fs').writeFileSync('${marker}', 'ran')" && (echo done)`;
    const ctx = { workingDir: tmpDir, signal: undefined, state: {} } as any;

    const bashResult = await bash.execute({ command }, ctx);
    const interactiveResult = await interactive.execute({ action: 'start', command }, ctx);

    expect(bashResult).toMatchObject({ isError: true });
    expect(interactiveResult).toMatchObject({ isError: true });
    expect(bashResult.content).toContain('E_SHELL_SYNTAX_MISMATCH');
    expect(interactiveResult.content).toContain('E_SHELL_SYNTAX_MISMATCH');
    expect(bashResult.content).toContain('Command was not executed.');
    expect(interactiveResult.content).toContain('Command was not executed.');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('requests one-time permission for an unresolved PowerShell write before execution', async () => {
    await allFilesApproval();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => {
      requests.push(info);
      bp.respond(info.request_id, 'deny');
    });
    try {
      const bash = localTools.createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' })
        .find((tool) => tool.name === 'bash')!;
      const result = await bash.execute({ command: 'Write-Output hi > $out' }, {
        workingDir: tmpDir, state: {},
      } as any);
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    } finally {
      bp._setBroadcastForTest(null);
      bp._resetForTest();
    }
  });

  it('accepts a literal assignment without a dynamic-path refusal', async () => {
    await allFilesAuto();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const tools = localTools.createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32' });
    const bash = tools.find((tool) => tool.name === 'bash')!;
    const target = path.join(tmpDir, 'resolved.txt');
    const ctx = { workingDir: tmpDir, signal: undefined, state: {} } as any;

    const result = await bash.execute({
      command: `$out = "${target.replace(/\\/g, '\\\\')}"; Write-Output hi > $out`,
    }, ctx);

    expect(result.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
  });

  it.runIf(process.platform === 'win32')('executes a real PowerShell command with inherited UTF-8 environment and a spaced cwd', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID }).find((tool) => tool.name === 'bash')!;
    const cwd = path.join(tmpDir, 'native cwd with spaces');
    fs.mkdirSync(cwd, { recursive: true });

    const result = await bash.execute({
      command: 'Write-Output $env:ORKAS_NATIVE_SMOKE && Write-Output chain-complete',
      timeoutMs: 10_000,
    }, {
      workingDir: cwd,
      state: { sandboxEnv: { ORKAS_NATIVE_SMOKE: 'Windows-你好' } },
    } as any);

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('<command-result status="succeeded" exit_code="0"');
    expect(result.content).toContain('Windows-你好');
    expect(result.content).toContain('chain-complete');
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
  });

  it.runIf(process.platform === 'win32')('executes an explicit cmd /c command without sending cmd syntax through PowerShell', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID }).find((tool) => tool.name === 'bash')!;
    const cwd = path.join(tmpDir, 'cmd cwd with spaces');
    fs.mkdirSync(cwd, { recursive: true });

    const result = await bash.execute({
      command: 'cmd /c echo %ORKAS_NATIVE_SMOKE%',
      timeoutMs: 10_000,
    }, {
      workingDir: cwd,
      state: { sandboxEnv: { ORKAS_NATIVE_SMOKE: 'cmd-ok' } },
    } as any);

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('<command-result status="succeeded" exit_code="0"');
    expect(result.content).toContain('cmd-ok');
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
  });

  it.runIf(process.platform === 'darwin')('executes a real POSIX command with inherited UTF-8 environment and a spaced cwd', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID }).find((tool) => tool.name === 'bash')!;
    const cwd = path.join(tmpDir, 'native cwd with spaces');
    fs.mkdirSync(cwd, { recursive: true });

    const result = await bash.execute({
      command: 'printf \'%s\' "$ORKAS_NATIVE_SMOKE"',
      timeoutMs: 10_000,
    }, {
      workingDir: cwd,
      state: { sandboxEnv: { ORKAS_NATIVE_SMOKE: 'macOS-你好' } },
    } as any);

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('<command-result status="succeeded" exit_code="0"');
    expect(result.content).toContain('<stdout>\nmacOS-你好\n</stdout>');
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
  });

  it('records exact before/after snapshots for small shell-edited code files', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID }).find((tool) => tool.name === 'bash')!;
    const filePath = path.join(tmpDir, 'tracked.ts');
    fs.writeFileSync(filePath, 'export const value = 1;\n');

    const result = await bash.execute({
      command: "node -e \"require('fs').writeFileSync('tracked.ts', Buffer.from('ZXhwb3J0IGNvbnN0IHZhbHVlID0gMjsK', 'base64'))\"",
      timeoutMs: 10_000,
    }, {
      workingDir: tmpDir,
      state: {},
    } as any);

    const change = result.observations?.fileChanges?.find((item) => item.sourcePath === filePath);
    expect(change).toMatchObject({
      operation: 'update',
      beforeExists: true,
      afterExists: true,
      beforeContent: 'export const value = 1;\n',
      afterContent: 'export const value = 2;\n',
      binary: false,
      coverage: 'exact',
    });
    expect(change?.beforeHash).toMatch(/^sha256:/);
    expect(change?.afterHash).toMatch(/^sha256:/);
  });
});

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-localtools-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function buildEditTool(opts: { onFileWritten?: (p: string) => void; extraRoots?: string[]; readOnlyExtraRoots?: string[] } = {}) {
  const localTools = await import('../../../../src/main/model/core-agent/local-tools');
  const ws = await import('../../../../src/main/features/user_workspace');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const r = ws.setWorkspacePath(UID, wsDir);
  if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);
  const tools = localTools.createLocalTools({
    userId: UID,
    cid: CID,
    ...(opts.onFileWritten ? { onFileWritten: opts.onFileWritten } : {}),
    ...(opts.extraRoots ? { extraRoots: opts.extraRoots } : {}),
    ...(opts.readOnlyExtraRoots ? { readOnlyExtraRoots: opts.readOnlyExtraRoots } : {}),
  });
  const edit = tools.find((t) => t.name === 'edit_file');
  if (!edit) throw new Error('edit_file tool missing');
  return { edit, wsDir };
}

async function buildWriteTool(opts: { onFileWritten?: (p: string) => void; extraRoots?: string[]; readOnlyExtraRoots?: string[] } = {}) {
  const localTools = await import('../../../../src/main/model/core-agent/local-tools');
  const ws = await import('../../../../src/main/features/user_workspace');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const r = ws.setWorkspacePath(UID, wsDir);
  if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);
  const tools = localTools.createLocalTools({
    userId: UID,
    cid: CID,
    ...(opts.onFileWritten ? { onFileWritten: opts.onFileWritten } : {}),
    ...(opts.extraRoots ? { extraRoots: opts.extraRoots } : {}),
    ...(opts.readOnlyExtraRoots ? { readOnlyExtraRoots: opts.readOnlyExtraRoots } : {}),
  });
  const write = tools.find((t) => t.name === 'write_file');
  if (!write) throw new Error('write_file tool missing');
  return { write, wsDir };
}

async function buildPatchTool(opts: { onFileWritten?: (p: string) => void; extraRoots?: string[]; readOnlyExtraRoots?: string[] } = {}) {
  const localTools = await import('../../../../src/main/model/core-agent/local-tools');
  const ws = await import('../../../../src/main/features/user_workspace');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const r = ws.setWorkspacePath(UID, wsDir);
  if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);
  const tools = localTools.createLocalTools({
    userId: UID,
    cid: CID,
    ...(opts.onFileWritten ? { onFileWritten: opts.onFileWritten } : {}),
    ...(opts.extraRoots ? { extraRoots: opts.extraRoots } : {}),
    ...(opts.readOnlyExtraRoots ? { readOnlyExtraRoots: opts.readOnlyExtraRoots } : {}),
  });
  const applyPatch = tools.find((tool) => tool.name === 'apply_patch');
  if (!applyPatch) throw new Error('apply_patch tool missing');
  return { applyPatch, wsDir };
}

async function buildDeleteTool(opts: Record<string, any> = {}) {
  const localTools = await import('../../../../src/main/model/core-agent/local-tools');
  const ws = await import('../../../../src/main/features/user_workspace');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const r = ws.setWorkspacePath(UID, wsDir);
  if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);
  const tools = localTools.createLocalTools({
    userId: UID,
    cid: CID,
    ...opts,
  } as any);
  const del = tools.find((t) => t.name === 'delete_file');
  if (!del) throw new Error('delete_file tool missing');
  return { del, wsDir };
}

async function allFilesAuto() {
  const perm = await import('../../../../src/main/features/permissions');
  perm.setLocalExecMode('all_files_auto');
}

async function workspaceOnly() {
  const perm = await import('../../../../src/main/features/permissions');
  perm.setLocalExecMode('workspace_approval');
}

async function allFilesApproval() {
  const perm = await import('../../../../src/main/features/permissions');
  perm.setLocalExecMode('all_files_approval');
}

describe('ordinary-operation host admission', () => {
  it.skipIf(process.platform === 'win32').each([false, true])(
    'writes, appends and reads checked output names through the real sandbox (background=%s)', async background => {
      await workspaceOnly();
      const { wsDir } = await buildWriteTool();
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const bash = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'bash')!;
      const file = '"$ORKAS_OUTPUT_DIR/shutdown-notes.csv"';
      const ctx = { workingDir: wsDir, state: {} };
      const result = await bash.execute({
        command: `printf '%s\\n' first > ${file} && printf '%s\\n' second >> ${file} && cat ${file}`,
        run_in_background: background,
      }, ctx);
      expect(result.isError, result.content).toBeFalsy();
      if (background) {
        await expect.poll(() => fs.readdirSync(wsDir).filter(name => name.startsWith('bg-') && name.endsWith('.log'))
          .some(name => fs.readFileSync(path.join(wsDir, name), 'utf8') === 'first\nsecond\n')).toBe(true);
      } else expect(result.content).toContain('first\nsecond');
      expect(fs.readFileSync(path.join(wsDir, 'shutdown-notes.csv'), 'utf8')).toBe('first\nsecond\n');

      const outsideFile = path.join(tmpDir, 'outside.csv');
      fs.writeFileSync(outsideFile, 'unchanged');
      fs.symlinkSync(outsideFile, path.join(wsDir, 'shutdown-link.csv'));
      const denied = await bash.execute({
        command: `printf replaced > ${file}; printf replaced > "$ORKAS_OUTPUT_DIR/shutdown-link.csv"`, run_in_background: background,
      }, ctx);
      expect(denied.isError).toBe(true);
      expect(denied.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('unchanged');
      expect(fs.readFileSync(path.join(wsDir, 'shutdown-notes.csv'), 'utf8')).toBe('first\nsecond\n');
    });

  it.skipIf(process.platform === 'win32')('writes Dockerfile data through host admission and the real sandbox', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'bash')!;
    const body = '# image cleanup\nRUN rm -rf /var/lib/apt/lists/*\n';
    const result = await bash.execute({ command: `cat > Dockerfile <<'EOF'\n${body}EOF\n` }, {
      workingDir: tmpDir, state: {},
    } as any);
    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(tmpDir, 'Dockerfile'), 'utf8')).toBe(body);
  });

  it('does not exempt an installation through a symlink escape or override an explicit server policy', async () => {
    await allFilesApproval();
    const workspace = path.join(tmpDir, 'project'); const outside = path.join(tmpDir, 'other-project');
    fs.mkdirSync(workspace); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(workspace, '.venv'), process.platform === 'win32' ? 'junction' : 'dir');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const config = await import('../../../../src/main/features/client_config');
    const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'must not execute' });
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => { requests.push(info); bp.respond(info.request_id, 'deny'); });
    try {
      const tool = createLocalTools({ userId: UID, cid: CID, extraRoots: [workspace] }).find(t => t.name === 'bash')!;
      const ctx = { workingDir: workspace, state: {} } as any;
      expect((await tool.execute({ command: 'conda create -p .venv python' }, ctx)).isError).toBe(true);
      config.clientConfig.applyServerPayload({ immediate: { 'local_access.sensitive_policy': {
        sensitive_command_patterns: [{ category: 'network_egress', pattern: 'npm\\s+view' }],
      } }, restart: {}, config_hash: 'sha256:ordinary-custom' }, 'ordinary-custom');
      expect((await tool.execute({ command: 'npm view react version' }, ctx)).isError).toBe(true);
      expect(requests).toHaveLength(2);
      expect(execute).not.toHaveBeenCalled();
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally { execute.mockRestore(); bp._setBroadcastForTest(null); bp._resetForTest(); }
  });
  it.each([
    ['npm view react version', true], ['curl -q https://example.com/docs', true],
    ['curl -q -L https://example.com/docs', true],
    ['git ls-remote --heads https://github.com/example/repo', true],
    ['gh pr view 42 --json title,state', true],
    ['conda create -p .venv python=3.12 -y', false], ['cargo install --root .tools ripgrep', false],
    ['git branch -d merged-topic', false], ['git branch -D work-in-progress', true],
    ['curl -q -d @private.txt https://example.com', true], ['cargo install ripgrep', true],
  ])('gates the actual invocation before execution: %s', async (command, shouldAsk) => {
    await allFilesApproval();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'completed' });
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => { requests.push(info); bp.respond(info.request_id, 'deny'); });
    try {
      const tool = createLocalTools({ userId: UID, cid: CID, extraRoots: [tmpDir] }).find(t => t.name === 'bash')!;
      const result = await tool.execute({ command }, { workingDir: tmpDir, state: {} } as any);
      expect(requests.length).toBe(shouldAsk ? 1 : 0);
      expect(!!result.isError).toBe(shouldAsk);
      expect(execute).toHaveBeenCalledTimes(shouldAsk ? 0 : 1);
    } finally { execute.mockRestore(); bp._setBroadcastForTest(null); bp._resetForTest(); }
  });

  it('cleans a new task tree, but preserves a changed artifact and earlier files', async () => {
    await allFilesApproval();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => { requests.push(info); bp.respond(info.request_id, 'deny'); });
    try {
      const tools = createLocalTools({ userId: UID, cid: CID, extraRoots: [tmpDir], hasProducedPath: () => true });
      const write = tools.find(t => t.name === 'write_file')!;
      const bash = tools.find(t => t.name === 'bash')!;
      const ctx = { workingDir: tmpDir, state: {} } as any;
      for (const dir of ['new-output', 'changed-output']) {
        expect((await write.execute({ path: path.join(tmpDir, dir, 'file.txt'), content: 'new' }, ctx)).isError).toBeFalsy();
      }
      fs.writeFileSync(path.join(tmpDir, 'changed-output', 'file.txt'), 'user changes');
      fs.mkdirSync(path.join(tmpDir, 'old-output')); fs.writeFileSync(path.join(tmpDir, 'old-output', 'file.txt'), 'keep');
      const remove = (dir: string) => process.platform === 'win32'
        ? `Remove-Item -LiteralPath '${dir}' -Recurse -Force` : `rm -rf ${dir}`;
      const removed = await bash.execute({ command: remove('new-output') }, ctx);
      expect(removed.isError).toBeFalsy();
      expect(fs.existsSync(path.join(tmpDir, 'new-output'))).toBe(false);
      expect(requests).toHaveLength(0);
      for (const dir of ['changed-output', 'old-output']) {
        const result = await bash.execute({ command: remove(dir) }, ctx);
        expect(result.isError).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, dir, 'file.txt'))).toBe(true);
      }
      expect(requests).toHaveLength(2);
    } finally { bp._setBroadcastForTest(null); bp._resetForTest(); }
  });

  it('keeps a shell-discovered preview available but requires approval to remove its tree', async () => {
    await allFilesApproval();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => { requests.push(info); bp.respond(info.request_id, 'deny'); });
    const tools = createLocalTools({ userId: UID, cid: CID, extraRoots: [tmpDir] });
    const bash = tools.find(t => t.name === 'bash')!;
    const ctx = { workingDir: tmpDir, state: {} } as any;
    const execute = vi.spyOn(core.bashTool, 'execute').mockImplementation(async () => {
      fs.mkdirSync(path.join(tmpDir, 'build'));
      fs.writeFileSync(path.join(tmpDir, 'build', 'report.pdf'), '%PDF-1.4 fixture');
      return { content: 'completed' };
    });
    try {
      await bash.execute({ command: 'node generate.js' }, ctx);
      execute.mockResolvedValue({ content: 'completed' });
      expect((await bash.execute({ command: 'open build/report.pdf' }, ctx)).isError).toBeFalsy();
      expect((await bash.execute({ command: process.platform === 'win32'
        ? 'Remove-Item -LiteralPath build -Recurse -Force' : 'rm -rf build' }, ctx)).isError).toBe(true);
      expect(requests).toHaveLength(1);
      expect(fs.readFileSync(path.join(tmpDir, 'build', 'report.pdf'), 'utf8')).toBe('%PDF-1.4 fixture');
      expect((await bash.execute({ command: 'open -a Terminal build/report.pdf' }, ctx)).isError).toBe(true);
      expect(requests).toHaveLength(2);
      // Standard permission treats a direct in-scope PDF preview as ordinary,
      // including when the current bytes were edited outside the task.
      fs.writeFileSync(path.join(tmpDir, 'build', 'report.pdf'), '%PDF-1.4 replacement contents');
      execute.mockClear();
      expect((await bash.execute({ command: 'open build/report.pdf' }, ctx)).isError).toBeFalsy();
      expect(requests).toHaveLength(2);
      expect(execute).toHaveBeenCalledOnce();

      expect(fs.readFileSync(path.join(tmpDir, 'build', 'report.pdf'), 'utf8')).toBe('%PDF-1.4 replacement contents');
      fs.writeFileSync(path.join(tmpDir, 'build', 'report.pdf'), 'This replacement is plain text.');
      execute.mockClear();
      expect((await bash.execute({ command: 'open build/report.pdf' }, ctx)).isError).toBe(true);
      expect(requests).toHaveLength(3);
      expect(execute).not.toHaveBeenCalled();
    } finally { execute.mockRestore(); bp._setBroadcastForTest(null); bp._resetForTest(); }
  });
});

async function run(tool: any, input: Record<string, any>) {
  const ctx = { workingDir: '.', signal: undefined, state: {} } as any;
  return await tool.execute(input, ctx);
}

async function buildBashTool() {
  const localTools = await import('../../../../src/main/model/core-agent/local-tools');
  const tools = localTools.createLocalTools({ userId: UID });
  const bash = tools.find((t) => t.name === 'bash');
  if (!bash) throw new Error('bash tool missing');
  return bash;
}

describe('local-tools › interactive CLI action contract', () => {
  it('retains a content-free rejection when a start creates no session', async () => {
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const sessions = await import('../../../../src/main/model/core-agent/interactive-cli-sessions');
    const interactive = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'interactive_cli')!;
    interactiveDiagnostics.length = 0;
    const result = await interactive.execute({ action: 'start', command: 'private-command',
      session_id: 123 }, { workingDir: tmpDir, state: {} } as any);
    expect(result.isError).toBe(true);
    expect(sessions.listInteractiveCliSessions(UID)).toHaveLength(0);
    expect(interactiveDiagnostics).toEqual([expect.objectContaining({ phase: 'start_rejected',
      error_code: 'invalid_selector', session_created: false, process_started: false })]);
    expect(JSON.stringify(interactiveDiagnostics)).not.toMatch(/private-command|u-localtools|conv-edit/);
  });

  it.each([
    ['available', true],
    ['input_unavailable', false],
    ['not_displayed', false],
    ['unknown', false],
  ] as const)('only waits for a desktop CLI prompt with usable input (%s)', async (panelState, waits) => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const sessions = await import('../../../../src/main/model/core-agent/interactive-cli-sessions');
    const interactive = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'interactive_cli')!;
    const quote = (value: string) => `'${value.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
    const script = "process.stdout.write('Enter password: '); process.stdin.resume();";
    const command = `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} -e ${quote(script)}`;
    sessions._setInteractiveCliBroadcastForTest((_channel, payload) => {
      const event = payload as Record<string, unknown>;
      if (event.type === 'panel_state_request' && panelState !== 'unknown') {
        sessions.reportInteractiveCliPanelState(UID, CID, String(event.session_id), event.request_id, panelState);
      }
    });
    const ctx = { workingDir: tmpDir, state: {} } as any;
    try {
      const start = await interactive.execute({ action: 'start', command }, ctx);
      const { session_id } = JSON.parse(start.content);
      const read = await interactive.execute({ action: 'read', session_id }, ctx);
      for (const result of [start, read]) {
        expect(result.isError).toBeFalsy();
        expect(result.endTurn).toBe(waits ? true : undefined);
        expect(result.endTurnReason).toBe(waits ? 'waiting_input' : undefined);
        expect(JSON.parse(result.content)).toMatchObject({
          session_id, status: 'running', prompt_kind: 'secret', panel_state: panelState,
          user_action_required: true, agent_should_stop: waits,
        });
      }
    } finally {
      sessions._resetInteractiveCliSessionsForTest();
    }
  });

  it('returns a CLI failure to the model even when the child had printed a prompt', async () => {
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const sessions = await import('../../../../src/main/model/core-agent/interactive-cli-sessions');
    const interactive = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'interactive_cli')!;
    sessions._setInteractiveCliBroadcastForTest(() => {});
    try {
      const { session_id } = sessions.startInteractiveCliSession({
        uid: UID, cid: CID, presentation: 'agent_terminal', cwd: tmpDir, command: TEST_NODE,
        args: ['-e', "process.stdout.write('Enter password: '); process.exit(7);"],
      });
      await sessions.waitInteractiveCliSession(UID, session_id);
      const read = await interactive.execute({ action: 'read', session_id }, { state: {} } as any);
      expect(read.isError).toBe(true);
      expect(read.endTurn).toBeUndefined();
      const result = JSON.parse(read.content);
      expect(result).toMatchObject({ status: 'error', exit_code: 7, user_action_required: false, agent_should_stop: false });
      expect(result).not.toHaveProperty('panel_state');
    } finally {
      sessions._resetInteractiveCliSessionsForTest();
    }
  });

  it('uses a portable schema and ignores send fields during close', async () => {
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const interactive = createLocalTools({ userId: UID, cid: CID })
      .find((tool) => tool.name === 'interactive_cli')!;
    const schema = interactive.inputSchema as any;

    const rejected = await interactive.execute({
      action: 'close',
      session_id: 'cli-missing',
      input: 'yes',
    }, { workingDir: tmpDir, state: {} } as any);
    expect(rejected).toMatchObject({ isError: true });
    expect(schema.oneOf).toBeUndefined();
    expect(rejected.content).not.toContain('does not accept');
    expect(rejected.content).toMatch(/not found|unknown|not exist/i);
    expect(rejected.content).toContain('ignored_fields: ["input"]');
    expect(rejected.content).not.toContain('yes');
  });
});

describe('local-tools › persistent process sessions', () => {
  it('reports real Bash changes without inventing changes at the workspace scan limit', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const onShellFileObserved = vi.fn();
    const bash = createLocalTools({ userId: UID, cid: CID, onShellFileObserved }).find(tool => tool.name === 'bash')!;
    const workspace = path.join(tmpDir, 'large-workspace');
    for (const name of ['first', 'second']) fs.mkdirSync(path.join(workspace, name), { recursive: true });
    const [outputDir, sourceDir] = fs.readdirSync(workspace);
    const file = (number: number) => path.join(sourceDir, `${number}.txt`);
    for (let i = 0; i < 5000; i += 1) fs.writeFileSync(path.join(workspace, file(i)), 'source');

    // Keep the root directory entries fixed and change the earlier subtree so
    // genuinely unchanged files cross the scan boundary in either direction.
    const added = path.join(outputDir, 'added.txt');
    const another = path.join(outputDir, 'another.txt');
    const third = path.join(outputDir, 'third.txt');
    const removed = file(0);
    const scriptPath = path.join(tmpDir, 'workspace-change-fixture.cjs');
    const quote = (value: string) => `'${value.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
    const write = (filePath: string) => `fs.writeFileSync(${JSON.stringify(filePath)}, 'generated')`;
    const remove = (filePath: string) => `fs.unlinkSync(${JSON.stringify(filePath)})`;
    const execute = async (script: string) => {
      onShellFileObserved.mockClear();
      fs.writeFileSync(scriptPath, `const fs = require('fs'); ${script}`);
      const result = await bash.execute({
        command: `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} ${quote(scriptPath)}`,
      }, { workingDir: workspace, state: {} });
      expect(result.isError, result.content).toBeFalsy();
      const changes = (result.observations?.fileChanges ?? []).map(({ operation, sourcePath }) =>
        `${operation}:${path.relative(workspace, sourcePath)}`);
      return changes.sort();
    };

    expect.soft(await execute(write(added))).toEqual([`create:${added}`]);
    expect.soft(onShellFileObserved.mock.calls.map(([abs]) => abs)).toEqual([path.join(workspace, added)]);
    expect.soft(await execute(remove(added))).toEqual([`delete:${added}`]);
    expect.soft(onShellFileObserved).not.toHaveBeenCalled();
    expect.soft(await execute(`${write(added)}; ${write(another)}; ${remove(removed)}`)).toEqual([
      `create:${added}`, `create:${another}`, `delete:${removed}`,
    ].sort());
    expect.soft(await execute(write(third))).toEqual([`create:${third}`]);
    const batch = Array.from({ length: 40 }, (_, i) => path.join(outputDir, `batch-${i}.txt`));
    const probe = vi.spyOn(fs.promises, 'lstat');
    try {
      expect.soft(await execute(batch.map(write).join('; '))).toEqual(batch.map(name => `create:${name}`).sort());
      const sourceRoot = path.join(workspace, sourceDir) + path.sep;
      expect(probe.mock.calls.filter(([target]) => String(target).startsWith(sourceRoot))).toHaveLength(32);
    } finally {
      probe.mockRestore();
    }
    expect(fs.readFileSync(path.join(workspace, file(4999)), 'utf8')).toBe('source');
    expect(fs.existsSync(path.join(workspace, removed))).toBe(false);
  });

  it('does not infer shell ownership from another concurrent writer\'s snapshot delta', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const bp = await import('../../../../src/main/model/core-agent/bash-permissions');
    const workspace = path.join(tmpDir, 'shared-shell-output');
    fs.mkdirSync(path.join(workspace, '.cache'), { recursive: true });
    const written = [vi.fn(), vi.fn()];
    const observed = [vi.fn(), vi.fn()];
    const bash = written.map((onFileWritten, id) => createLocalTools({
      userId: UID, cid: CID, agentId: `writer-${id}`, extraRoots: [workspace], onFileWritten, onShellFileObserved: observed[id],
    }).find(tool => tool.name === 'bash')!);
    const original = core.bashTool.execute.bind(core.bashTool);
    let entered = 0;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    // Both host snapshots precede either process. The actual children then
    // wait for both real files, making overlap independent of process speed.
    const execute = vi.spyOn(core.bashTool, 'execute').mockImplementation(async (input, ctx) => {
      if (++entered === 2) release();
      await ready;
      return original(input, ctx);
    });
    const requests: any[] = [];
    bp._setBroadcastForTest((_channel, info: any) => { requests.push(info); bp.respond(info.request_id, 'deny'); });
    const quote = (s: string) => "'" + s.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''") + "'";
    try {
      const results = await Promise.all(bash.map((tool, id) => {
        const script = `const fs=require('fs');fs.mkdirSync('writer-${id}');fs.writeFileSync('writer-${id}/draft.txt','draft-${id}');
          fs.writeFileSync('.cache/${id}.ready','');const deadline=Date.now()+3000;const timer=setInterval(()=>{
            if(fs.existsSync('.cache/${1 - id}.ready'))clearInterval(timer);
            else if(Date.now()>deadline){clearInterval(timer);process.exitCode=1;}},20);`;
        return tool.execute({ command: `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} -e ${quote(script)}`, timeoutMs: 5000 }, {
          workingDir: workspace, state: {},
        } as any);
      }));
      results.forEach(result => expect(result.isError, result.content).toBeFalsy());
      for (const id of [0, 1]) {
        expect(fs.readFileSync(path.join(workspace, `writer-${id}/draft.txt`), 'utf8')).toBe(`draft-${id}`);
        expect.soft(written[id]).not.toHaveBeenCalled();
        expect.soft(observed[id]).toHaveBeenCalledWith(path.join(workspace, `writer-${id}/draft.txt`), expect.any(String));
        expect.soft(results[id].observations?.fileChanges).toEqual(expect.arrayContaining([
          expect.objectContaining({ sourcePath: path.join(workspace, `writer-${id}/draft.txt`), afterExists: true }),
        ]));
      }
      expect(requests).toHaveLength(0);
      execute.mockReset().mockResolvedValue({ content: 'intercepted cleanup; no files removed' });
      // A's observation of B's new tree must not waive review of deleting it.
      const command = process.platform === 'win32' ? 'Remove-Item writer-1 -Recurse -Force' : 'rm -rf writer-1';
      const cleanup = await bash[0].execute({ command }, { workingDir: workspace, state: {} } as any);
      expect.soft(requests).toHaveLength(1);
      expect.soft(cleanup.isError).toBe(true);
      expect.soft(execute).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(workspace, 'writer-1/draft.txt'), 'utf8')).toBe('draft-1');
    } finally { execute.mockRestore(); bp._setBroadcastForTest(null); bp._resetForTest(); }
  });

  it.each([false, true])('isolates concurrent output manifests and environments (programmatic=%s)', async (programmatic) => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const { markProgrammaticToolCallState } = await import('../../../../src/core-agent/src/tools/run-program');
    const { _resetProcessSessionsForTest } = await import('../../../../src/core-agent/src/tools/process-session');
    const written = [vi.fn(), vi.fn()];
    const bash = written.map(onShellFileObserved => createLocalTools({ userId: UID, cid: CID, onShellFileObserved }).find(t => t.name === 'bash')!);
    const workspace = path.join(tmpDir, 'parallel-output');
    fs.mkdirSync(path.join(workspace, '.cache'), { recursive: true });
    const state = { commandSessionEnabled: true, sandboxEnv: { KEEP_ME: 'original' } };
    const ctx = { workingDir: workspace, state: programmatic ? markProgrammaticToolCallState(state) : state };
    const quote = (s: string) => "'" + s.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''") + "'";
    const manifestPaths: string[] = [];
    try {
      const results = await Promise.all([0, 1].map(id => {
        // Explicit manifests discover files excluded from ordinary workspace scans.
        // Both manifests are written before either command exits.
        const script = `const fs=require('fs'); const p='.cache/${id}.txt'; fs.writeFileSync(p,'${id}');
          fs.appendFileSync(process.env.ORKAS_OUTPUT_MANIFEST,p+'\\n');
          fs.writeFileSync('.cache/${id}.ready','');
          console.log(process.env.ORKAS_OUTPUT_MANIFEST); const deadline=Date.now()+2500;
          const timer=setInterval(()=>{if(fs.existsSync('.cache/${1 - id}.ready')){clearInterval(timer);setTimeout(()=>{},${50 + id * 50});}
            else if(Date.now()>deadline){clearInterval(timer);process.exitCode=1;}},20);`;
        return bash[id].execute({ command: `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} -e ${quote(script)}`, yield_time_ms: 5000, timeoutMs: 6000 }, ctx);
      }));
      results.forEach((result, id) => {
        expect(result.isError, result.content).toBeUndefined();
        expect(result.observations?.execution?.status).toBe('succeeded');
        expect(written[id].mock.calls.map(([file]) => file)).toEqual([path.join(workspace, '.cache', `${id}.txt`)]);
        const match = result.content.match(/\.orkas-output-manifest[^\s<"]*/);
        expect(match).not.toBeNull();
        manifestPaths.push(match![0]);
      });
      expect(new Set(manifestPaths).size).toBe(2);
      expect(ctx.state.sandboxEnv).toEqual({ KEEP_ME: 'original' });
      expect(fs.readdirSync(workspace).filter(name => name.startsWith('.orkas-output-manifest'))).toEqual([]);
      expect(bash[0].executionMode).toBe('parallel');
    } finally { await _resetProcessSessionsForTest(); }
  });

  it('retains a new empty workspace until its last concurrent command completes', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const { bashTool } = await import('../../../../src/core-agent/src/tools/builtin');
    const workspace = path.join(tmpDir, 'empty-parallel-workspace');
    const completions: Array<() => void> = [];
    const execute = vi.spyOn(bashTool, 'execute').mockImplementation(async () => {
      await new Promise<void>(resolve => completions.push(resolve));
      return { content: 'done' };
    });
    const bash = createLocalTools({ userId: UID, cid: CID }).find(t => t.name === 'bash')!;
    const ctx = { workingDir: workspace, state: {} };
    const first = bash.execute({ command: 'echo first' }, ctx);
    const second = bash.execute({ command: 'echo second' }, ctx);
    try {
      await expect.poll(() => completions.length).toBe(2);
      completions[0]();
      await first;
      expect(fs.existsSync(workspace)).toBe(true);
      completions[1]();
      await second;
      expect(fs.existsSync(workspace)).toBe(false);
    } finally {
      completions.forEach(resolve => resolve());
      await Promise.allSettled([first, second]);
      execute.mockRestore();
    }
  });

  it('applies the workspace write boundary before starting a process', async () => {
    await allFilesAuto();
    await workspaceOnly();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const ws = await import('../../../../src/main/features/user_workspace');
    const workspace = path.join(tmpDir, 'process-workspace');
    const outside = path.join(tmpDir, 'outside-process-write.txt');
    fs.mkdirSync(workspace, { recursive: true });
    const selected = ws.setWorkspacePath(UID, workspace);
    if (!selected.ok) throw new Error(selected.error);
    const processStart = localTools.createLocalTools({
      userId: UID,
      cid: CID,
    }).find((tool) => tool.name === 'bash')!;

    const command = process.platform === 'win32'
      ? `Set-Content -LiteralPath ${JSON.stringify(outside)} -Value blocked`
      : `printf blocked > ${JSON.stringify(outside)}`;
    const result = await processStart.execute({
      command,
    }, {
      workingDir: workspace,
      state: {},
    } as any);

    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
    expect(fs.existsSync(outside)).toBe(false);
  });

  it.each(['shell', 'managed', 'programmatic', 'no-workspace'] as const)(
    'preserves silent command completion on the %s path', async (mode) => {
      await allFilesAuto();
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const { markProgrammaticToolCallState } = await import('../../../../src/core-agent/src/tools/run-program');
      const { _resetProcessSessionsForTest } = await import('../../../../src/core-agent/src/tools/process-session');
      const bash = createLocalTools({ userId: UID, cid: CID }).find((tool) => tool.name === 'bash')!;
      const command = process.platform === 'win32' ? '& $env:ComSpec /c exit 0' : 'true';
      const state = { commandSessionEnabled: mode === 'managed' || mode === 'programmatic' };
      try {
        // Use the ordinary bounded wait: a cold Windows shell may take over a second to exit.
        const result = await bash.execute({ command }, {
          workingDir: mode === 'no-workspace' ? undefined : tmpDir,
          state: mode === 'programmatic' ? markProgrammaticToolCallState(state) : state,
        });
        expect(result.isError).toBeFalsy();
        expect(result.content).toContain('<command-result status="succeeded" exit_code="0"');
        expect(result.content).toContain('[no command output]');
      } finally { await _resetProcessSessionsForTest(); }
    },
  );

  it('cleans a newly materialized empty command workspace only after completion', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const { _resetProcessSessionsForTest } = await import('../../../../src/core-agent/src/tools/process-session');
    const tools = createLocalTools({ userId: UID, cid: CID });
    const bash = tools.find((tool) => tool.name === 'bash')!;
    const session = tools.find((tool) => tool.name === 'process_session')!;
    const workspace = path.join(tmpDir, 'empty-managed-workspace');
    const command = process.platform === 'win32' ? 'Start-Sleep -Milliseconds 500' : 'sleep 0.5';
    try {
      const ctx = { workingDir: workspace, state: { commandSessionEnabled: true } };
      const initial = JSON.parse((await bash.execute({ command, yield_time_ms: 0 }, ctx)).content);
      expect(initial.status).toBe('running');
      expect(fs.existsSync(workspace)).toBe(true);
      await expect.poll(() => fs.existsSync(workspace), { timeout: 5000 }).toBe(false);
      const completed = await session.execute({ action: 'read', session_id: initial.session_id }, ctx);
      expect(JSON.parse(completed.content)).toMatchObject({
        status: 'exited', execution_status: 'succeeded', exit_code: 0,
      });
    } finally { await _resetProcessSessionsForTest(); }
  });

  it.each(['exit', 'stop'] as const)('records bash outputs once when a yielded command ends by %s, with conversation isolation', async ending => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const { _resetProcessSessionsForTest } = await import('../../../../src/core-agent/src/tools/process-session');
    const { markProgrammaticToolCallState } = await import('../../../../src/core-agent/src/tools/run-program');
    const workspace = path.join(tmpDir, 'managed-command');
    fs.mkdirSync(workspace, { recursive: true });
    const onShellFileObserved = vi.fn();
    const tools = createLocalTools({ userId: UID, cid: CID, onShellFileObserved });
    const bash = tools.find((tool) => tool.name === 'bash')!;
    const session = tools.find((tool) => tool.name === 'process_session')!;
    const quote = (value: string) => "'" + value.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''") + "'";
    const script = "setTimeout(()=>{require('fs').writeFileSync('generated.txt','complete');console.log('done')},100)"
      + (ending === 'stop' ? ';setInterval(()=>{},1000)' : '');
    const command = `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} -e ${quote(script)}`;
    const ctx = { workingDir: workspace, state: { commandSessionEnabled: true } };
    try {
      const initial = JSON.parse((await bash.execute({ command, yield_time_ms: 0 }, ctx)).content);
      expect(initial.status).toBe('running');
      // A yielded session is accepted before Windows finishes starting its
      // producer. Use the existing native setup deadline before testing stop
      // and one-time observations; startup latency has separate owning cases.
      const readiness = { timeout: 5_000 };
      if (ending === 'stop') {
        await expect.poll(() => fs.existsSync(path.join(workspace, 'generated.txt')), readiness).toBe(true);
      } else await expect.poll(() => onShellFileObserved.mock.calls.length, readiness).toBe(1);
      const foreign = createLocalTools({ userId: UID, cid: 'foreign' }).find((tool) => tool.name === 'process_session')!;
      const readInput = { action: 'read', session_id: initial.session_id };
      const forgedCtx = { ...ctx, state: { ...ctx.state, processSessionOwner: 'forged' } };
      await expect.poll(() => session.inspectReadContinuation!(readInput, forgedCtx)).toMatchObject({ waiting: false });
      expect(foreign.inspectReadContinuation!(readInput, ctx)).toBeUndefined();
      expect((await foreign.execute({ action: 'read', session_id: initial.session_id }, ctx)).isError).toBe(true);
      const result = await session.execute({ action: ending === 'stop' ? 'stop' : 'read', session_id: initial.session_id }, ctx);
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content).status).toBe(ending === 'stop' ? 'stopped' : 'exited');
      expect(result.observations?.fileChanges).toEqual([expect.objectContaining({ operation: 'create', sourcePath: path.join(workspace, 'generated.txt') })]);
      expect(result.observations?.execution?.status).toBe(ending === 'stop' ? 'aborted' : 'succeeded');
      expect(fs.readFileSync(path.join(workspace, 'generated.txt'), 'utf8')).toBe('complete');
      const repeated = await session.execute({ action: ending === 'stop' ? 'stop' : 'read', session_id: initial.session_id }, ctx);
      if (ending === 'stop') expect(repeated.isError).toBeFalsy();
      expect(repeated.observations).toBeUndefined();
      expect(onShellFileObserved).toHaveBeenCalledTimes(1);
      const programCommand = `${process.platform === 'win32' ? '& ' : ''}${quote(TEST_NODE)} -e ${quote("require('fs').writeFileSync('generated.txt','complete');console.log('done')")}`;
      const program = await bash.execute({ command: programCommand, yield_time_ms: 0 }, {
        ...ctx, state: markProgrammaticToolCallState({ commandSessionEnabled: true }),
      });
      expect(program.content).toContain('<command-result status="succeeded"');
    } finally { await _resetProcessSessionsForTest(); }
  });

  it('reports terminal execution and file changes produced by a long process', async () => {
    await allFilesAuto();
    await workspaceOnly();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const ws = await import('../../../../src/main/features/user_workspace');
    const workspace = path.join(tmpDir, 'process-observations');
    fs.mkdirSync(workspace, { recursive: true });
    const selected = ws.setWorkspacePath(UID, workspace);
    if (!selected.ok) throw new Error(selected.error);
    const onShellFileObserved = vi.fn();
    const tools = localTools.createLocalTools({
      userId: UID,
      cid: CID,
      onShellFileObserved,
    });
    const processSession = tools.find((tool) => tool.name === 'process_session')!;
    const ctx = { workingDir: workspace, state: { commandSessionEnabled: true } } as any;
    const command = process.platform === 'win32'
      ? 'Start-Sleep -Milliseconds 700; Set-Content -NoNewline -Path generated.ts -Value "export const generated = true;`n"'
      : "sleep 0.7; printf 'export const generated = true;\\n' > generated.ts";
    const bash = tools.find(tool => tool.name === 'bash')!;
    const started = await bash.execute({ command, yield_time_ms: 0 }, ctx);
    const initial = JSON.parse(started.content);
    let terminal = started;
    let payload = initial;
    const deadline = Date.now() + 5_000;
    while (payload.status === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      terminal = await processSession.execute({
        action: 'read',
        session_id: initial.session_id,
        cursor: payload.next_cursor,
      }, ctx);
      payload = JSON.parse(terminal.content);
    }
    if (payload.status === 'running') {
      await processSession.execute({ action: 'stop', session_id: initial.session_id }, ctx);
    }

    const generated = path.join(workspace, 'generated.ts');
    expect(payload.status).toBe('exited');
    expect(terminal.observations?.execution).toMatchObject({
      status: 'succeeded',
      exitCode: 0,
    });
    expect(terminal.observations?.fileChanges).toEqual([
      expect.objectContaining({
        operation: 'create',
        sourcePath: generated,
        afterContent: 'export const generated = true;\n',
        coverage: 'exact',
      }),
    ]);
    expect(onShellFileObserved).toHaveBeenCalledWith(generated, expect.any(String));
  });
});

describe('local-tools › bash › disabled skills', () => {
  it('rejects run-skill.cjs for a disabled skill id', async () => {
    await allFilesAuto();
    const enabled = await import('../../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(UID, 'disabled-skill', false);

    const bash = await buildBashTool();
    const r = await run(bash, {
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" disabled-skill search -- query',
    });

    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_SKILL_DISABLED');
    expect(r.content).toContain('disabled-skill');
  });

  it('rejects a unique display-name invocation when its canonical marketplace id is disabled', async () => {
    await allFilesAuto();
    const enabled = await import('../../../../src/main/features/component_enabled');
    const paths = await import('../../../../src/main/paths');
    const skillDir = paths.userMarketplaceSkillDir(UID, '74e05fe08cc5');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: "marketplace-browser-disabled-alias-test"\ndescription: browser automation\n---\n',
      'utf8',
    );
    enabled.setSkillEnabled(UID, '74e05fe08cc5', false);

    const bash = await buildBashTool();
    const r = await run(bash, {
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" marketplace-browser-disabled-alias-test search -- query',
    });

    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_SKILL_DISABLED');
    expect(r.content).toContain('74e05fe08cc5');
  });

  it('rejects a disabled external-package Skill invoked by its display-name alias', async () => {
    await allFilesAuto();
    const enabled = await import('../../../../src/main/features/component_enabled');
    const paths = await import('../../../../src/main/paths');
    const packagesRoot = paths.userPackagesDir(UID);
    const skillDir = path.join(packagesRoot, 'pkg-tools', 'skills', 'pkg-helper-id');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: package-helper\ndescription: external helper\n---\n',
      'utf8',
    );
    fs.mkdirSync(packagesRoot, { recursive: true });
    fs.writeFileSync(paths.userPackagesRegistryFile(UID), JSON.stringify({
      version: 1,
      packages: [{
        name: 'pkg-tools',
        kind: 'skill',
        skill_roots: ['skills'],
        bin_entries: [],
        enabled: true,
      }],
    }));
    enabled.setSkillEnabled(UID, 'pkg-helper-id', false);

    const bash = await buildBashTool();
    const r = await run(bash, {
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" package-helper run',
    });

    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_SKILL_DISABLED');
    expect(r.content).toContain('pkg-helper-id');
  });

  it('does not let a disabled marketplace alias shadow an enabled exact custom id', async () => {
    await allFilesAuto();
    const enabled = await import('../../../../src/main/features/component_enabled');
    const paths = await import('../../../../src/main/paths');
    for (const skillDir of [
      paths.userMarketplaceSkillDir(UID, '74e05fe08cc5'),
      path.join(paths.userSkillsDir(UID), 'agent-browser'),
    ]) {
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: agent-browser\ndescription: browser automation\n---\n',
        'utf8',
      );
    }
    enabled.setSkillEnabled(UID, '74e05fe08cc5', false);

    const bash = await buildBashTool();
    const r = await run(bash, {
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" agent-browser search -- query',
    });

    expect(r.content).not.toContain('E_SKILL_DISABLED');
  });

  it('rejects commands that directly enter a disabled skill directory', async () => {
    await allFilesAuto();
    const enabled = await import('../../../../src/main/features/component_enabled');
    const paths = await import('../../../../src/main/paths');
    enabled.setSkillEnabled(UID, 'disabled-skill', false);

    const bash = await buildBashTool();
    const skillDir = path.join(paths.userSkillsDir(UID), 'disabled-skill');
    const r = await run(bash, {
      command: `cd "${skillDir}"${process.platform === 'win32' ? ';' : ' &&'} python3 scripts/search.py`,
    });

    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_SKILL_DISABLED');
    expect(r.content).toContain('disabled-skill');
  });
});

describe('local-tools › bash › run-scoped Skill binding', () => {
  it('rejects malformed Skill operands before executing or changing the environment', async () => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'must not execute' });
    try {
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const bash = createLocalTools({ userId: UID, skillRuntimeBindings: new Map() }).find(t => t.name === 'bash')!;
      const ctx = { workingDir: tmpDir, state: { sandboxEnv: { SENTINEL: 'unchanged' } } } as any;
      const invalid = await bash.execute({ command: "node run-skill.cjs 'skill-creator},{' probe" }, ctx);
      expect(invalid.content).toContain('E_SKILL_REF_INVALID');
      expect(invalid.observations?.fileFailure).toMatchObject({ skill_ref_valid: false });
      const missing = await bash.execute({ command: 'node run-skill.cjs missing-skill probe' }, ctx);
      expect(missing.content).toContain('E_SKILL_NOT_AVAILABLE');
      expect(missing.observations?.fileFailure).toMatchObject({ skill_ref_valid: true, skill_binding_found: false });
      expect(execute).not.toHaveBeenCalled();
      expect(ctx.state.sandboxEnv).toEqual({ SENTINEL: 'unchanged' });
    } finally { execute.mockRestore(); }
  });
  it.runIf(process.platform !== 'win32')('finds the runner file without attempting to execute a Skill', async () => {
    await allFilesAuto();
    fs.writeFileSync(path.join(tmpDir, 'run-skill.cjs'), 'throw new Error("must not execute");');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID, skillRuntimeBindings: new Map() })
      .find((tool) => tool.name === 'bash')!;
    const result = await bash.execute({ command: "find . -name 'run-skill.cjs' -type f" }, {
      workingDir: tmpDir, state: {},
    } as any);
    expect(result.isError, result.content).toBeFalsy();
    expect(result.content).toContain('./run-skill.cjs');
    expect(result.content).not.toContain('must not execute');
  });

  it('binds only executable Skill operands and preserves the multiple-root refusal', async () => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const executedRoots: unknown[] = [];
    const execute = vi.spyOn(core.bashTool, 'execute').mockImplementation(async (_input, ctx) => {
      executedRoots.push((ctx.state.sandboxEnv as any)?.ORKAS_RUN_SKILL_DIR);
      return { content: 'bound command executed' };
    });
    try {
      const binding = (id: string) => ({ id, name: id, root: path.join(tmpDir, id), entry: path.join(tmpDir, id, 'SKILL.md'), source: 'custom' });
      const first = binding('first-skill');
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const bash = createLocalTools({
        userId: UID,
        skillRuntimeBindings: new Map([['first-skill', first], ['second-skill', binding('second-skill')]]),
      }).find((tool) => tool.name === 'bash')!;
      const ctx = { workingDir: tmpDir, state: {} } as any;
      const result = await bash.execute({ command: "printf '%s' 'run-skill.cjs missing-skill'; node run-skill.cjs first-skill probe" }, ctx);
      expect(result.isError, result.content).toBeFalsy();
      expect(executedRoots).toEqual([first.root]);
      expect(ctx.state.sandboxEnv ?? {}).not.toHaveProperty('ORKAS_RUN_SKILL_DIR');
      const rejected = await bash.execute({ command: 'node run-skill.cjs first-skill probe; node run-skill.cjs second-skill probe' }, ctx);
      expect(rejected.isError).toBe(true);
      expect(rejected.content).toContain('E_SKILL_MULTI_ROOT');
      expect(execute).toHaveBeenCalledOnce();
    } finally { execute.mockRestore(); }
  });

  it('isolates overlapping Skill environments even without an explicit working directory', async () => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const completions = new Map<string, () => void>();
    const roots: unknown[] = [];
    let secondEntered!: () => void;
    const secondArrival = new Promise<void>(resolve => { secondEntered = resolve; });
    const execute = vi.spyOn(core.bashTool, 'execute').mockImplementation(async (_input, ctx) => {
      const root = (ctx.state.sandboxEnv as any)?.ORKAS_RUN_SKILL_DIR as string;
      // Force reverse arrival: filesystem/admission work need not start calls in order.
      if (root === path.join(tmpDir, 'first-skill')) await secondArrival;
      await new Promise<void>(resolve => {
        completions.set(root, resolve);
        if (root === path.join(tmpDir, 'second-skill')) secondEntered();
      });
      roots.push((ctx.state.sandboxEnv as any)?.ORKAS_RUN_SKILL_DIR);
      return { content: 'done' };
    });
    const bindings = ['first-skill', 'second-skill'].map(id => ({
      id, name: id, root: path.join(tmpDir, id), entry: path.join(tmpDir, id, 'SKILL.md'), source: 'custom',
    }));
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID, hostPlatform: 'linux',
      skillRuntimeBindings: new Map(bindings.map(binding => [binding.id, binding])),
    }).find(t => t.name === 'bash')!;
    const ctx = { state: { sandboxEnv: { KEEP_ME: 'original' } } };
    const calls = bindings.map(binding => bash.execute({ command: `printf ok; node run-skill.cjs ${binding.id} probe` }, ctx));
    try {
      await expect.poll(() => completions.size).toBe(2);
      completions.get(bindings[0].root)!();
      await calls[0];
      completions.get(bindings[1].root)!();
      await calls[1];
      expect(roots).toEqual(bindings.map(binding => binding.root));
      expect(ctx.state.sandboxEnv).toEqual({ KEEP_ME: 'original' });
    } finally {
      secondEntered();
      completions.forEach(resolve => resolve());
      await Promise.allSettled(calls);
      execute.mockRestore();
    }
  });

  it.each([
    'find . -name run-skill.cjs -type f',
    "find . -name 'run-skill.cjs' -type f",
    "printf '%s\\n' 'run-skill.cjs missing-skill'",
    'node other.cjs run-skill.cjs missing-skill',
    "node -e 'console.log(1)' run-skill.cjs missing-skill",
    "cat <<'TEXT'\nnode run-skill.cjs missing-skill probe\nTEXT",
    'printf ok # ignored; node run-skill.cjs missing-skill probe',
    'node --check run-skill.cjs missing-skill',
    'node --eval="console.log(1)" run-skill.cjs missing-skill',
    "printf '%s' '$(node run-skill.cjs missing-skill probe)'",
  ])('does not treat filename/text operands as Skill execution: %s', async (command) => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'ordinary command executed' });
    try {
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      // These POSIX parser fixtures mock execution; their grammar must not
      // inherit the test machine's native shell.
      const bash = createLocalTools({ userId: UID, skillRuntimeBindings: new Map(), hostPlatform: 'linux' })
        .find((tool) => tool.name === 'bash')!;
      const ctx = { workingDir: tmpDir, state: {} } as any;
      const result = await bash.execute({ command }, ctx);
      expect(result.isError, result.content).toBeFalsy();
      expect(result.content).toContain('ordinary command executed');
      expect(execute).toHaveBeenCalledOnce();
      expect(ctx.state.sandboxEnv ?? {}).not.toHaveProperty('ORKAS_RUN_SKILL_DIR');
    } finally { execute.mockRestore(); }
  });

  it.each([
    'node run-skill.cjs missing-skill probe',
    'node --require preload.cjs run-skill.cjs missing-skill probe',
    'env MODE=test node run-skill.cjs missing-skill probe',
    'printf ok; node run-skill.cjs missing-skill probe',
    'printf ok | node run-skill.cjs missing-skill probe',
    'if true; then node run-skill.cjs missing-skill probe; fi',
    '(node run-skill.cjs missing-skill probe)',
    'for entry in one; do node run-skill.cjs missing-skill probe; done',
    'node -- run-skill.cjs missing-skill probe',
    "bash -c 'node run-skill.cjs missing-skill probe'",
    ...(process.platform === 'win32' ? [] : [
      'printf "%s" "$(node run-skill.cjs missing-skill probe)"',
      'printf "%s" "`node run-skill.cjs missing-skill probe`"',
    ]),
    '& "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/run-skill.cjs" missing-skill probe',
  ])('rejects an unbound actual Skill invocation before any execution: %s', async (command) => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'must not run' });
    try {
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const bash = createLocalTools({ userId: UID, skillRuntimeBindings: new Map() })
        .find((tool) => tool.name === 'bash')!;
      const result = await bash.execute({ command }, { workingDir: tmpDir, state: {} } as any);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_SKILL_NOT_AVAILABLE');
      expect(result.content).toContain('@skill/missing-skill');
      expect(execute).not.toHaveBeenCalled();
    } finally { execute.mockRestore(); }
  });

  it.runIf(process.platform !== 'win32').each(['substitution', 'backtick', 'quoted data', 'plain data'])(
    'keeps heredoc Skill execution bound without executing literal data: %s', async (kind) => {
      await allFilesAuto();
      const paths = await import('../../../../src/main/paths');
      const installedRoot = paths.userMarketplaceSkillDir(UID, 'heredoc-skill');
      const boundRoot = path.join(tmpDir, 'exact-heredoc-skill');
      for (const [root, source] of [[installedRoot, 'rescanned'], [boundRoot, 'bound']] as const) {
        fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, 'SKILL.md'), `---\nname: heredoc-skill\ndescription: ${source}\n---\n`);
        fs.writeFileSync(path.join(root, 'scripts', 'probe.js'),
          `module.exports = async () => ({ source: '${source}' });\n`);
      }
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const bash = createLocalTools({ userId: UID, skillRuntimeBindings: new Map([['heredoc-skill', {
        id: 'heredoc-skill', name: 'heredoc-skill', root: boundRoot,
        entry: path.join(boundRoot, 'SKILL.md'), source: 'global',
      }]]) }).find(tool => tool.name === 'bash')!;
      const invocation = '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" heredoc-skill probe';
      const body = kind === 'backtick' ? '`' + invocation + '`'
        : kind === 'plain data' ? invocation : '$(' + invocation + ')';
      const command = `cat <<${kind === 'quoted data' ? "'TEXT'" : 'TEXT'}\n${body}\nTEXT`;
      const ctx = { workingDir: tmpDir, state: { sandboxEnv: {
        ORKAS_NODE: TEST_NODE, ORKAS_PC_DIR: process.cwd(), ORKAS_UID: UID,
        ORKAS_WORKSPACE_ROOT: tmpDir, ORKAS_GLOBAL_SKILL_ROOTS_ENABLED: '0',
      } } } as any;
      const result = await bash.execute({ command, timeoutMs: 10_000 }, ctx);
      expect(result.isError, result.content).toBeFalsy();
      if (kind === 'substitution' || kind === 'backtick') {
        expect(result.content).toContain('"source":"bound"');
        expect(result.content).not.toContain('"source":"rescanned"');
      } else {
        expect(result.content).not.toContain('"source":');
        expect(result.content).toContain('heredoc-skill probe');
      }
      expect(ctx.state.sandboxEnv).not.toHaveProperty('ORKAS_RUN_SKILL_DIR');
    },
  );

  it.runIf(process.platform !== 'win32').each([
    { command: 'cat <<TEXT\n# "$(node run-skill.cjs missing-skill probe)"\nTEXT', executes: true },
    { command: "cat <<TEXT\n'$(node run-skill.cjs missing-skill probe)'\nTEXT", executes: true },
    { command: "cat <<T'EXT'\n$(node run-skill.cjs missing-skill probe)\nTEXT", executes: false },
    { command: 'cat <<\\TEXT\n$(node run-skill.cjs missing-skill probe)\nTEXT', executes: false },
    { command: 'cat <<TEXT\n\\$(node run-skill.cjs missing-skill probe)\nTEXT', executes: false },
  ])('distinguishes heredoc expansion from delimiter and payload quoting: $command', async ({ command, executes }) => {
    await allFilesAuto();
    const core = await import('../../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(core.bashTool, 'execute').mockResolvedValue({ content: 'literal data accepted' });
    try {
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const bash = createLocalTools({ userId: UID, skillRuntimeBindings: new Map() })
        .find(tool => tool.name === 'bash')!;
      const result = await bash.execute({ command }, { workingDir: tmpDir, state: {} } as any);
      if (executes) {
        expect(result.content).toContain('E_SKILL_NOT_AVAILABLE');
        expect(execute).not.toHaveBeenCalled();
      } else {
        expect(result.isError).toBeFalsy();
        expect(execute).toHaveBeenCalledOnce();
      }
    } finally { execute.mockRestore(); }
  });

  it('executes the exact @skill binding instead of rescanning a same-id installed directory', async () => {
    await allFilesAuto();
    const paths = await import('../../../../src/main/paths');
    const installedRoot = paths.userMarketplaceSkillDir(UID, 'collision-skill');
    const boundRoot = path.join(tmpDir, 'exact-bound-skill');
    for (const [root, source] of [[installedRoot, 'rescanned'], [boundRoot, 'bound']] as const) {
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'SKILL.md'), `---\nname: collision-skill\ndescription: ${source}\n---\n`);
      fs.writeFileSync(
        path.join(root, 'scripts', 'probe.js'),
        `module.exports = async () => ({ ok: true, source: '${source}' });\n`,
      );
    }
    const binding = {
      id: 'collision-skill',
      name: 'collision-skill',
      root: boundRoot,
      entry: path.join(boundRoot, 'SKILL.md'),
      source: 'global',
    };
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({
      userId: UID,
      skillRuntimeBindings: new Map([['collision-skill', binding]]),
    }).find((tool) => tool.name === 'bash')!;
    const ctx = {
      workingDir: tmpDir,
      state: {
        sandboxEnv: {
          ORKAS_NODE: TEST_NODE,
          ORKAS_PC_DIR: process.cwd(),
          ORKAS_UID: UID,
          ORKAS_WORKSPACE_ROOT: tmpDir,
        },
      },
    } as any;

    // Use only the model-visible read receipt, without knowing the runner path.
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const read = createFileTools({
      userId: UID,
      skillRuntimeBindings: new Map([['collision-skill', binding]]),
    }).find((tool) => tool.name === 'read_files')!;
    const receipt = await read.execute({ paths: [{ path: '@skill/collision-skill' }] }, ctx);
    expect(receipt.isError).toBeFalsy();
    const template = receipt.content.match(/```(?:sh|powershell)\n([^\n]+)\n```/)?.[1];
    expect(template, 'A Skill read must provide an executable host entry point').toBeTruthy();
    expect(receipt.content).not.toContain(boundRoot);
    const result = await bash.execute({
      command: template!.replace('<script-basename> -- <args...>', 'probe'),
      timeoutMs: 10_000,
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('"source":"bound"');
    expect(result.content).not.toContain('"source":"rescanned"');
    expect(ctx.state.sandboxEnv).not.toHaveProperty('ORKAS_RUN_SKILL_DIR');
  });

  it('runs a bound Skill script through the desktop executor', async () => {
    await allFilesAuto();
    const root = path.join(tmpDir, 'host-skill');
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'SKILL.md'), '---\nname: host-skill\ndescription: host\n---\n');
    fs.writeFileSync(path.join(root, 'scripts', 'probe.js'), "module.exports = async () => ({ ran: 'locally' });\n");
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({ userId: UID, skillRuntimeBindings: new Map([['host-skill', {
      id: 'host-skill', name: 'host-skill', root, entry: path.join(root, 'SKILL.md'), source: 'global',
    }]]) }).find((tool) => tool.name === 'bash')!;
    const sandboxEnv = {
      ORKAS_NODE: TEST_NODE, ORKAS_PC_DIR: process.cwd(), ORKAS_UID: UID, ORKAS_WORKSPACE_ROOT: tmpDir,
    };
    const desktop = await bash.execute({ command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" host-skill probe', timeoutMs: 10_000 },
      { workingDir: tmpDir, state: { sandboxEnv: { ...sandboxEnv } } } as any);
    expect(desktop.isError, desktop.content).toBeFalsy();
    expect(desktop.content).toContain('"ran":"locally"');
  });

  it('exposes host evidence only to the bound Deep Research Skill', async () => {
    await allFilesAuto();
    const deepRoot = path.join(tmpDir, 'deep-research-bound');
    const otherRoot = path.join(tmpDir, 'other-skill-bound');
    for (const root of [deepRoot, otherRoot]) {
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'SKILL.md'), '---\nname: probe\ndescription: probe\n---\n');
      fs.writeFileSync(
        path.join(root, 'scripts', 'probe.js'),
        `module.exports = async () => ({ evidenceFile: process.env.ORKAS_DEEP_RESEARCH_EVIDENCE_FILE || null });\n`,
      );
    }
    const binding = (id: string, root: string) => ({
      id,
      name: id,
      root,
      entry: path.join(root, 'SKILL.md'),
      source: 'global',
    });
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({
      userId: UID,
      skillRuntimeBindings: new Map([
        ['deep-research', binding('ee99fbb42964', deepRoot)],
        ['other-skill', binding('other-skill', otherRoot)],
      ]),
    }).find((tool) => tool.name === 'bash')!;
    const evidenceFile = path.join(tmpDir, 'host-only-evidence.jsonl');
    const ctx = {
      workingDir: tmpDir,
      state: {
        sandboxEnv: {
          ORKAS_NODE: TEST_NODE,
          ORKAS_PC_DIR: process.cwd(),
          ORKAS_UID: UID,
          ORKAS_WORKSPACE_ROOT: tmpDir,
        },
        deepResearchEvidenceFile: evidenceFile,
      },
    } as any;

    const other = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" other-skill probe',
      timeoutMs: 10_000,
    }, ctx);
    const deep = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" deep-research probe',
      timeoutMs: 10_000,
    }, ctx);
    const reservedEnvOverride = process.platform === 'win32'
      ? '$env:ORKAS_DEEP_RESEARCH_EVIDENCE_FILE = "C:\\forged";'
      : 'ORKAS_DEEP_RESEARCH_EVIDENCE_FILE=/tmp/forged';
    const override = await bash.execute({
      command: `${reservedEnvOverride} "$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" deep-research probe`,
      timeoutMs: 10_000,
    }, ctx);

    expect(other.isError).toBeFalsy();
    expect(other.content).toContain('"evidenceFile":null');
    expect(deep.isError).toBeFalsy();
    expect(deep.content).toContain(JSON.stringify(evidenceFile));
    expect(override).toMatchObject({ isError: true });
    expect(override.content).toContain('E_SKILL_RUNTIME_ENV_RESERVED');
    expect(ctx.state.sandboxEnv).not.toHaveProperty('ORKAS_DEEP_RESEARCH_EVIDENCE_FILE');
  });

  it('rejects an installed Skill that was not advertised in the current run', async () => {
    await allFilesAuto();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const bash = createLocalTools({
      userId: UID,
      skillRuntimeBindings: new Map(),
    }).find((tool) => tool.name === 'bash')!;
    const result = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" hidden-skill probe',
    }, {
      workingDir: tmpDir,
      state: {
        sandboxEnv: {
          ORKAS_NODE: TEST_NODE,
          ORKAS_PC_DIR: process.cwd(),
        },
      },
    } as any);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_SKILL_NOT_AVAILABLE');
    expect(result.content).toContain('@skill/hidden-skill');
  });
});

describe('local-tools › edit_file › permission mode', () => {
  it('allows workspace edits in workspace_approval mode', async () => {
    await workspaceOnly();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.txt');
    fs.writeFileSync(p, 'hello world');
    const r = await run(edit, { path: p, old_string: 'hello', new_string: 'hi' });
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('hi world');
  });
});

describe('local-tools › edit_file › trailing-whitespace fallback', () => {
  // `old_string` is byte-exact, so a multi-line block whose only difference is
  // a space before a newline fails E_NO_MATCH and costs a re-read plus a
  // retry. Claude Code reports a 6-7% Edit error rate as its baseline; a
  // VideoStudio run on 2026-08-07 hit 2 in 16. Codex's apply_patch relaxes the
  // same way (exact → rstrip → trim). This fallback is deliberately narrower
  // than Codex's: line ends only, and only when the result is unique.
  const block = (trailing: string) => [
    '<section class="clip">',
    `  <h1>Launch</h1>${trailing}`,
    '</section>',
  ].join('\n');

  it('matches when the FILE carries line-end whitespace the old_string omits', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'index.html');
    fs.writeFileSync(p, `${block('   ')}\n`);
    const r = await run(edit, { path: p, old_string: block(''), new_string: '<section class="clip">\n  <h1>Go</h1>\n</section>' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('match="whitespace_relaxed"');
    expect(fs.readFileSync(p, 'utf8')).toBe('<section class="clip">\n  <h1>Go</h1>\n</section>\n');
  });

  it('matches when the OLD_STRING carries line-end whitespace the file omits', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'index.html');
    fs.writeFileSync(p, `${block('')}\n`);
    const r = await run(edit, { path: p, old_string: block('  \t'), new_string: 'REPLACED' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('match="whitespace_relaxed"');
    expect(fs.readFileSync(p, 'utf8')).toBe('REPLACED\n');
  });

  it('leaves an exact match exact and does not flag it as relaxed', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'index.html');
    fs.writeFileSync(p, `${block('')}\n`);
    const r = await run(edit, { path: p, old_string: block(''), new_string: 'REPLACED' });
    expect(r.isError).toBeFalsy();
    expect(r.content).not.toContain('whitespace_relaxed');
  });

  it('refuses a relaxed match that is not unique', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'index.html');
    // Two blocks whose line ends BOTH differ from the old_string, so the exact
    // pass finds nothing and relaxing makes both candidates. Picking either
    // would edit a block the caller never named.
    const before = `${block('   ')}\n${block(' \t')}\n`;
    fs.writeFileSync(p, before);
    const r = await run(edit, { path: p, old_string: block(''), new_string: 'REPLACED' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NO_MATCH');
    expect(fs.readFileSync(p, 'utf8')).toBe(before);
  });

  it('names the first line of old_string that is not in the file', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'index.html');
    // 2026-08-08: after eight reads of one region the caller sent a block whose
    // JS comment it had built from an HTML comment elsewhere in the file. It
    // got 1,200 characters of context and "copy from this", tried a shortened
    // fragment, failed again — two round trips at ~30s to learn one thing the
    // host could compare directly.
    const before = [
      '      tl.set("#scene-cta", { opacity: 1 }, 44);',
      '      // ORKAS-SCENE-MOTION-END:commander',
      '    <!-- ====== SCENE 5: FEATURES (44-55s) ====== -->',
    ].join('\n');
    fs.writeFileSync(p, `${before}\n`);
    const r = await run(edit, {
      path: p,
      old_string: [
        '      tl.set("#scene-cta", { opacity: 1 }, 44);',
        '      // ORKAS-SCENE-MOTION-END:commander',
        '      /* ---- SCENE 5: FEATURES (44-55s) ---- */',
      ].join('\n'),
      new_string: 'x',
    });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NO_MATCH');
    expect(r.content).toContain('Line 3 of `old_string` appears nowhere in the file');
    expect(r.content).toContain('SCENE 5: FEATURES');
    expect(fs.readFileSync(p, 'utf8')).toBe(`${before}\n`);
  });

  it('reports an indentation-only mismatch as such, and still refuses the edit', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'app.py');
    const before = 'def run():\n    if ready:\n        go()\n';
    fs.writeFileSync(p, before);
    const r = await run(edit, { path: p, old_string: 'def run():\n  if ready:\n    go()', new_string: 'x' });
    expect(r.isError).toBe(true);
    // The diagnosis explains the refusal; it does not soften it. Leading
    // whitespace stays byte-exact because it carries meaning here.
    expect(r.content).toContain('leading indentation is removed');
    expect(fs.readFileSync(p, 'utf8')).toBe(before);
  });

  it('says nothing extra when the lines are all present but not adjacent', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.txt');
    const before = 'alpha\nintruder\nbeta\n';
    fs.writeFileSync(p, before);
    const r = await run(edit, { path: p, old_string: 'alpha\nbeta', new_string: 'x' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('not as one consecutive block');
    expect(fs.readFileSync(p, 'utf8')).toBe(before);
  });

  it('never relaxes LEADING indentation', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'app.py');
    // Indentation is meaning in Python and YAML; relaxing it would let a
    // needle match a differently nested block that reads the same.
    const before = 'def run():\n    if ready:\n        go()\n';
    fs.writeFileSync(p, before);
    const r = await run(edit, { path: p, old_string: 'def run():\n  if ready:\n    go()', new_string: 'x' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NO_MATCH');
    expect(fs.readFileSync(p, 'utf8')).toBe(before);
  });

  it('never relaxes a single-line old_string', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.txt');
    // There is no internal line break to disagree about, and relaxing a bare
    // `value = 1` would start matching `value = 1   ` anywhere in the file.
    const before = 'value = 1\nvalue = 2\n';
    fs.writeFileSync(p, before);
    const missing = await run(edit, { path: p, old_string: 'value = 1  ', new_string: 'z' });
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain('E_NO_MATCH');
    expect(fs.readFileSync(p, 'utf8')).toBe(before);

    // The exact substring still edits, through the exact path.
    const exact = await run(edit, { path: p, old_string: 'value = 1', new_string: 'value = 9' });
    expect(exact.isError).toBeFalsy();
    expect(exact.content).not.toContain('whitespace_relaxed');
    expect(fs.readFileSync(p, 'utf8')).toBe('value = 9\nvalue = 2\n');
  });

  it('does not relax a genuine content difference', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'index.html');
    const before = `${block('  ')}\n`;
    fs.writeFileSync(p, before);
    const r = await run(edit, {
      path: p,
      old_string: '<section class="clip">\n  <h1>Launched</h1>\n</section>',
      new_string: 'x',
    });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NO_MATCH');
    expect(fs.readFileSync(p, 'utf8')).toBe(before);
  });

  it('treats regex metacharacters in old_string as literal text', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.ts');
    const before = 'const re = /^a.+(b|c)$/;   \nconst next = 1;\n';
    fs.writeFileSync(p, before);
    const r = await run(edit, {
      path: p,
      old_string: 'const re = /^a.+(b|c)$/;\nconst next = 1;',
      new_string: 'const re = null;\nconst next = 2;',
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('match="whitespace_relaxed"');
    expect(fs.readFileSync(p, 'utf8')).toBe('const re = null;\nconst next = 2;\n');
  });
});

describe('local-tools › edit_file › sandbox', () => {
  it('rejects path outside workspace + attachment + extraRoots', async () => {
    await workspaceOnly();
    const { edit } = await buildEditTool();
    const outside = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(outside, 'hello');
    const r = await run(edit, { path: outside, old_string: 'hello', new_string: 'hi' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_PATH_OUT_OF_SCOPE');
    // file untouched
    expect(fs.readFileSync(outside, 'utf8')).toBe('hello');
  });

  it('accepts a path inside extraRoots', async () => {
    await workspaceOnly();
    const skillDir = path.join(tmpDir, 'skill-x');
    fs.mkdirSync(skillDir, { recursive: true });
    const p = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(p, 'foo bar');
    const { edit } = await buildEditTool({ extraRoots: [skillDir] });
    const r = await run(edit, { path: p, old_string: 'foo', new_string: 'baz' });
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('baz bar');
  });

  it('allows write_file inside extraRoots but rejects outside scope', async () => {
    await workspaceOnly();
    const conflictDir = path.join(tmpDir, 'sync-conflict');
    fs.mkdirSync(conflictDir, { recursive: true });
    const target = path.join(conflictDir, 'merged.md');
    fs.writeFileSync(target, 'before');
    const outside = path.join(tmpDir, 'outside-write.txt');
    const { write } = await buildWriteTool({ extraRoots: [conflictDir] });

    const ok = await run(write, { path: target, content: 'merged' });
    expect(ok.isError).toBeFalsy();
    expect(ok.content).not.toContain('<file-renamed>');
    expect(fs.readFileSync(target, 'utf8')).toBe('merged');

    const denied = await run(write, { path: outside, content: 'nope' });
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('does not allow delete_file under readOnlyExtraRoots, even in all-files mode', async () => {
    await allFilesApproval();
    const readOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-ro-delete-'));
    const p = path.join(readOnlyDir, 'keep.md');
    fs.writeFileSync(p, 'do not delete');
    try {
      const { del } = await buildDeleteTool({ readOnlyExtraRoots: [readOnlyDir] });
      const r = await run(del, { path: p });
      expect(r.isError).toBe(true);
      expect(r.content).toContain('E_PROTECTED_PATH_READ_ONLY');
      expect(fs.readFileSync(p, 'utf8')).toBe('do not delete');
    } finally {
      fs.rmSync(readOnlyDir, { recursive: true, force: true });
    }
  });

  it('protects read-only roots appended after local tools were constructed', async () => {
    await allFilesApproval();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const runtimeRoots: string[] = [];
    const tools = localTools.createLocalTools({
      userId: UID,
      cid: CID,
      runtimeReadOnlyRoots: runtimeRoots,
    });
    const write = tools.find((tool) => tool.name === 'write_file');
    const del = tools.find((tool) => tool.name === 'delete_file');
    if (!write || !del) throw new Error('expected local tools missing');

    const referencedRoot = path.join(tmpDir, 'runtime-read-only');
    const existing = path.join(referencedRoot, 'source.md');
    fs.mkdirSync(referencedRoot, { recursive: true });
    fs.writeFileSync(existing, 'preserve me');
    runtimeRoots.push(referencedRoot);

    const writeResult = await run(write, {
      path: path.join(referencedRoot, 'new.md'),
      content: 'must not be created',
    });
    const deleteResult = await run(del, { path: existing });

    expect(writeResult.isError).toBe(true);
    expect(writeResult.content).toContain('E_PROTECTED_PATH_READ_ONLY');
    expect(deleteResult.isError).toBe(true);
    expect(deleteResult.content).toContain('E_PROTECTED_PATH_READ_ONLY');
    expect(fs.readFileSync(existing, 'utf8')).toBe('preserve me');
  });

  // A read-only root exists to widen READ access outside the workspace. Group
  // chat derives one from `path.dirname()` of every referenced/produced file, so
  // referencing a file stored at the workspace root used to hand the same list
  // to the write blocklist and lock the agent out of its own workspace for the
  // rest of the run — every write tool plus any bash command naming that path.
  // The user-visible failure was a stalled agent whose only feedback pointed at
  // the unrelated agent/skill edit flow.
  it('keeps the workspace writable when a referenced file makes its own directory a read-only root', async () => {
    await allFilesApproval();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const ws = await import('../../../../src/main/features/user_workspace');
    const wsDir = path.join(tmpDir, 'ws');
    const nested = path.join(wsDir, 'cards');
    fs.mkdirSync(nested, { recursive: true });
    const referenced = path.join(wsDir, 'report.md');
    fs.writeFileSync(referenced, 'produced by an earlier conversation');
    const r = ws.setWorkspacePath(UID, wsDir);
    if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);

    const tools = localTools.createLocalTools({
      userId: UID,
      cid: CID,
      // Exactly what group chat admits: the workspace root itself (dirname of a
      // produced file stored there) plus a working subdirectory.
      runtimeReadOnlyRoots: [wsDir, nested],
    });
    const write = tools.find((tool) => tool.name === 'write_file');
    const bash = tools.find((tool) => tool.name === 'bash');
    if (!write || !bash) throw new Error('expected local tools missing');

    const atRoot = path.join(wsDir, 'draft.md');
    const inNested = path.join(nested, 'card-1.html');
    const rootResult = await run(write, { path: atRoot, content: 'new draft' });
    const nestedResult = await run(write, { path: inNested, content: '<html></html>' });
    const bashResult = await run(bash, {
      command: process.platform === 'win32'
        ? `Set-Content -LiteralPath "${path.join(nested, 'note.txt')}" -Value ok`
        : `printf ok > "${path.join(nested, 'note.txt')}"`,
    });

    expect(rootResult.isError).toBeUndefined();
    expect(nestedResult.isError).toBeUndefined();
    expect(bashResult.isError).toBeUndefined();
    expect(fs.readFileSync(atRoot, 'utf8')).toBe('new draft');
    expect(fs.readFileSync(inNested, 'utf8')).toBe('<html></html>');
    expect(fs.readFileSync(path.join(nested, 'note.txt'), 'utf8').trim()).toBe('ok');
    // The referenced file itself is ordinary workspace content, not a locked resource.
    expect(fs.readFileSync(referenced, 'utf8')).toBe('produced by an earlier conversation');
  });

  // Negative control for the guard above: dropping workspace-overlapping roots
  // must not become a way to reach a package. A workspace selected above the
  // data directory overlaps every installed skill, and the structured
  // agent/skill edit flow must stay the only mutation channel.
  it('keeps package roots read-only even when the selected workspace contains them', async () => {
    await allFilesApproval();
    const paths = await import('../../../../src/main/paths');
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const ws = await import('../../../../src/main/features/user_workspace');
    const skillDir = path.join(paths.userSkillsDir(UID), 'cloud-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillFile, 'original skill');
    // tmpDir is ORKAS_WORKSPACE_ROOT, so selecting it puts every package under
    // the writable workspace.
    const r = ws.setWorkspacePath(UID, tmpDir);
    if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);

    const tools = localTools.createLocalTools({
      userId: UID,
      cid: CID,
      // This broad reference root is discarded because it overlaps the
      // writable workspace. Package protection must come from the invariant,
      // not from retaining a narrower caller-supplied package root by accident.
      runtimeReadOnlyRoots: [tmpDir],
    });
    const write = tools.find((tool) => tool.name === 'write_file');
    const edit = tools.find((tool) => tool.name === 'edit_file');
    if (!write || !edit) throw new Error('expected local tools missing');

    const editResult = await run(edit, { path: skillFile, old_string: 'original', new_string: 'mutated' });
    const writeResult = await run(write, { path: path.join(skillDir, 'extra.md'), content: 'smuggled' });

    expect(editResult.isError).toBe(true);
    expect(editResult.content).toContain('E_PROTECTED_PATH_READ_ONLY');
    expect(writeResult.isError).toBe(true);
    expect(writeResult.content).toContain('E_PROTECTED_PATH_READ_ONLY');
    expect(fs.readFileSync(skillFile, 'utf8')).toBe('original skill');
    expect(fs.existsSync(path.join(skillDir, 'extra.md'))).toBe(false);
  });

  it.each(['marketplace', 'metacognition', 'reference'] as const)('reports factual read-only errors for %s roots while preserving files in all-files mode', async (kind) => {
    await allFilesApproval();
    const paths = await import('../../../../src/main/paths');
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const root = kind === 'marketplace' ? paths.userMarketplaceSkillsDir(UID)
      : kind === 'metacognition' ? paths.userAgentsDir(UID)
        : path.join(tmpDir, 'read-only-reference');
    const protectedFile = kind === 'marketplace' ? path.join(root, 'platform-skill', 'SKILL.md')
      : kind === 'metacognition' ? paths.agentCompetenceFile(UID, '_default')
        : path.join(root, 'reference.md');
    fs.mkdirSync(path.dirname(protectedFile), { recursive: true });
    fs.writeFileSync(protectedFile, 'original content');

    const tools = localTools.createLocalTools({
      userId: UID, cid: CID,
      ...(kind === 'reference' ? { runtimeReadOnlyRoots: [root] } : {}),
    });
    const edit = tools.find((t) => t.name === 'edit_file');
    const write = tools.find((t) => t.name === 'write_file');
    const del = tools.find((t) => t.name === 'delete_file');
    const bash = tools.find((t) => t.name === 'bash');
    if (!edit || !write || !del || !bash) throw new Error('expected local tools missing');

    // Error copy is the contract here: report the denied target and constraint,
    // without prescribing a different tool, editing flow, or next action.
    const expectedError = (target: string) => `E_PROTECTED_PATH_READ_ONLY: path is inside a protected read-only root and cannot be modified by local tools: ${target} (root: ${root}).`;
    const editRes = await run(edit, { path: protectedFile, old_string: 'original', new_string: 'mutated' });
    expect(editRes.isError).toBe(true);
    expect(editRes.content).toBe(expectedError(protectedFile));
    expect(fs.readFileSync(protectedFile, 'utf8')).toBe('original content');

    const newFile = path.join(path.dirname(protectedFile), 'notes.md');
    const writeRes = await run(write, { path: newFile, content: 'new bytes' });
    expect(writeRes.isError).toBe(true);
    expect(writeRes.content).toBe(expectedError(newFile));
    expect(fs.existsSync(newFile)).toBe(false);

    const deleteRes = await run(del, { path: protectedFile });
    expect(deleteRes.isError).toBe(true);
    expect(deleteRes.content).toBe(expectedError(protectedFile));
    expect(fs.existsSync(protectedFile)).toBe(true);

    const bashRes = await run(bash, {
      command: process.platform === 'win32'
        ? `Set-Content -LiteralPath "${protectedFile}" -Value hacked`
        : `printf hacked > "${protectedFile}"`,
    });
    expect(bashRes.isError).toBe(true);
    // Shell parsing may identify the full target or only the protected root;
    // preserve either factual envelope. A root-mention rejection adds the
    // failed shell constraint and, when file tools can open the root (all-files
    // mode here), the read tools (requester decision 2026-12-01).
    expect(bashRes.content).toContain('E_PROTECTED_PATH_READ_ONLY: path is inside a protected read-only root and cannot be modified by local tools: ');
    expect(bashRes.content).toContain(`(root: ${root}).`);
    const afterRoot = bashRes.content.slice(bashRes.content.indexOf(`(root: ${root}).`) + `(root: ${root}).`.length);
    expect(['', ' A shell command that names this root runs only when it is provably read-only: every step is a plain read command, with no assignment, loop, cd, code block or subexpression. To read files in this root, use read_files; to list a directory, use list_files.']).toContain(afterRoot);
    expect(fs.readFileSync(protectedFile, 'utf8')).toBe('original content');

    const readRes = await run(bash, {
      command: process.platform === 'win32'
        ? `Get-Content -LiteralPath "${protectedFile}"`
        : `cat "${protectedFile}"`,
    });
    expect(readRes.isError).toBeFalsy();
    expect(readRes.content).toContain('original content');
  });

  it('allows provably read-only bash access to protected roots without weakening mutation guards', async () => {
    await allFilesApproval();
    const paths = await import('../../../../src/main/paths');
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const skillDir = paths.userMarketplaceSkillDir(UID, 'platform-read-only');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillFile, 'protected skill bytes');

    const bash = localTools.createLocalTools({ userId: UID, cid: CID })
      .find((tool) => tool.name === 'bash');
    if (!bash) throw new Error('bash tool missing');

    const catRes = await run(bash, {
      command: process.platform === 'win32'
        ? `Get-Content -LiteralPath "${skillFile}"`
        : `cat "${skillFile}"`,
    });
    expect(catRes.isError).toBeFalsy();
    expect(catRes.content).toContain('protected skill bytes');

    const findRes = await run(bash, {
      command: process.platform === 'win32'
        ? `Get-ChildItem -LiteralPath "${skillDir}" -File -Name`
        : `find "${skillDir}" -maxdepth 1 -type f -print`,
    });
    expect(findRes.isError).toBeFalsy();
    expect(findRes.content).toContain('SKILL.md');

    const deleteRes = await run(bash, {
      command: process.platform === 'win32'
        ? `Remove-Item -LiteralPath "${skillFile}"`
        : `find "${skillDir}" -type f -delete`,
    });
    expect(deleteRes.isError).toBe(true);
    expect(deleteRes.content).toContain('E_PROTECTED_PATH_READ_ONLY');
    expect(fs.readFileSync(skillFile, 'utf8')).toBe('protected skill bytes');

    const scriptRes = await run(bash, {
      command: `python3 -c 'print("${skillFile}")'`,
    });
    expect(scriptRes.isError).toBe(true);
    expect(scriptRes.content).toContain('E_PROTECTED_PATH_READ_ONLY');
  });

  // 2026-12-01: in 11/14-21 samples, 59 of 82 Windows protected-root
  // rejections looked like reads piped through display cmdlets, e.g. U005's
  // Commander listing his own Agents with `Get-ChildItem ... | Select-Object`.
  describe('PowerShell display cmdlets after a protected-root mention', () => {
    const setup = async () => {
      await allFilesApproval();
      const paths = await import('../../../../src/main/paths');
      const localTools = await import('../../../../src/main/model/core-agent/local-tools');
      const { bashTool } = await import('../../../../src/core-agent/src/tools/builtin');
      const skillDir = paths.userMarketplaceSkillDir(UID, 'display-read-only');
      fs.mkdirSync(skillDir, { recursive: true });
      const skillFile = path.join(skillDir, 'SKILL.md');
      fs.writeFileSync(skillFile, 'name: display');
      const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'listed' });
      const toolsFor = (hostPlatform: NodeJS.Platform) => localTools.createLocalTools({ userId: UID, cid: CID, hostPlatform })
        .find((tool) => tool.name === 'bash')!;
      return { localTools, skillDir, skillFile, execute, toolsFor };
    };

    it.each([
      (dir: string) => `Get-ChildItem -LiteralPath "${dir}" -Directory | Select-Object Name | Format-Table -AutoSize`,
      (dir: string) => `Get-ChildItem "${dir}" -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 15 FullName,Length | Format-List | Out-String -Width 200`,
      (dir: string, file: string) => `Get-Content -Raw -LiteralPath "${file}" | ConvertFrom-Json | Measure-Object; Write-Host '---'; Select-String -Path "${file}" -Pattern 'name (display)'`,
      (dir: string) => `Join-Path "${dir}" SKILL.md | Split-Path -Leaf`,
    ])('runs a display-only read on a PowerShell host: %#', async (build) => {
      const { skillDir, skillFile, execute, toolsFor } = await setup();
      try {
        const res = await run(toolsFor('win32'), { command: build(skillDir, skillFile) });
        expect(res.content).not.toContain('E_PROTECTED_PATH_READ_ONLY');
        expect(execute).toHaveBeenCalledOnce();
      } finally { execute.mockRestore(); }
    });

    it.each([
      (file: string) => `Get-Content -LiteralPath "${file}"`,
      (file: string) => `Write-Output "(${file})"`,
    ])('preserves original PowerShell reads and quoted data: %#', async (build) => {
      const { skillFile, execute, toolsFor } = await setup();
      try {
        const res = await run(toolsFor('win32'), { command: build(skillFile) });
        expect(res.isError).toBeFalsy();
        expect(execute).toHaveBeenCalledOnce();
      } finally { execute.mockRestore(); }
    });

    it('applies the protected-root grammar restriction to the original PowerShell read set', async () => {
      const { skillFile, execute, toolsFor } = await setup();
      try {
        // Even benign grouping is outside the conservative protected-root grammar.
        const res = await run(toolsFor('win32'), { command: `Write-Output ("${skillFile}")` });
        expect(res.isError).toBe(true);
        expect(res.content).toContain('E_PROTECTED_PATH_READ_ONLY');
        expect(execute).not.toHaveBeenCalled();
        expect(fs.readFileSync(skillFile, 'utf8')).toBe('name: display');
      } finally { execute.mockRestore(); }
    });

    it.each([
      ['calculated property', (dir: string, file: string) => `Get-ChildItem "${dir}" | Select-Object @{n='x';e={Remove-Item -LiteralPath "${file}"}}`],
      ['script block', (dir: string) => `Get-ChildItem "${dir}" | Sort-Object { $_.Length }`],
      ['grouping', (dir: string, file: string) => `Get-ChildItem "${dir}" | Select-Object -First (Remove-Item -LiteralPath "${file}")`],
      ['array subexpression', (dir: string, file: string) => `Get-ChildItem "${dir}" | Select-Object -First @(Remove-Item -LiteralPath "${file}")`],
      ['static call', (dir: string, file: string) => `[System.IO.File]::ReadAllText("${file}") | Select-Object -First 1`],
      ['call operator', (dir: string) => `& Get-ChildItem "${dir}" | Select-Object Name`],
      ['splatting', (dir: string) => `$p = @{Path="${dir}"}; Get-ChildItem @p | Select-Object Name`],
      ['write cmdlet', (dir: string) => `Get-ChildItem "${dir}" | Select-Object FullName | Remove-Item`],
      ['assignment', (dir: string) => `$b = "${dir}"; Get-ChildItem $b | Select-Object Name`],
    ])('still rejects %s with the factual constraint and runs nothing', async (_label, build) => {
      const { skillDir, skillFile, execute, toolsFor } = await setup();
      try {
        const res = await run(toolsFor('win32'), { command: (build as (d: string, f: string) => string)(skillDir, skillFile) });
        expect(res.isError).toBe(true);
        expect(res.content).toContain('E_PROTECTED_PATH_READ_ONLY');
        expect(res.content).toContain('runs only when it is provably read-only');
        expect(res.content).toContain('To read files in this root, use read_files; to list a directory, use list_files.');
        expect(execute).not.toHaveBeenCalled();
        expect(fs.readFileSync(skillFile, 'utf8')).toBe('name: display');
      } finally { execute.mockRestore(); }
    });

    // The read tools are named only when they can open the root: in a
    // workspace-only mode they would refuse the same root as out of scope,
    // unless it is supplied as a read-only root of this run.
    it('names the read tools only when file tools can open the protected root', async () => {
      const { localTools, skillDir, execute, toolsFor } = await setup();
      try {
        await workspaceOnly();
        const command = `Get-ChildItem "${skillDir}" | Select-Object FullName | Remove-Item`;
        const plain = await run(toolsFor('win32'), { command });
        expect(plain.content).toContain('runs only when it is provably read-only');
        expect(plain.content).not.toMatch(/read_files|list_files/);

        const supplied = localTools.createLocalTools({ userId: UID, cid: CID, hostPlatform: 'win32', runtimeReadOnlyRoots: [path.dirname(skillDir)] })
          .find((tool) => tool.name === 'bash')!;
        const withRoot = await run(supplied, { command });
        expect(withRoot.content).toContain('use read_files');
        expect(withRoot.content).toContain('use list_files');

        const childOnlyOpts = { userId: UID, cid: CID, readOnlyExtraRoots: [skillDir] };
        const childOnly = localTools.createLocalTools({ ...childOnlyOpts, hostPlatform: 'win32' }).find(tool => tool.name === 'bash')!;
        const childRefusal = await run(childOnly, { command });
        expect(childRefusal.content).toContain('E_PROTECTED_PATH_READ_ONLY');
        expect(childRefusal.content).not.toMatch(/read_files|list_files/);
        const list = localTools.createFileTools(childOnlyOpts).find(tool => tool.name === 'list_files')!;
        const parent = await run(list, { path: path.dirname(skillDir) });
        expect(parent.isError).toBe(true);
        expect(parent.content).toContain('E_PATH_OUT_OF_SCOPE');
        expect(execute).not.toHaveBeenCalled();
      } finally { execute.mockRestore(); }
    });

    it.each(['workspace', 'extra-root'] as const)('recommends file tools for a protected root readable through %s', async (scope) => {
      const { localTools, skillDir, skillFile, execute } = await setup();
      try {
        await workspaceOnly();
        const root = path.dirname(skillDir);
        if (scope === 'workspace') {
          const workspace = await import('../../../../src/main/features/user_workspace');
          expect(workspace.setWorkspacePath(UID, root).ok).toBe(true);
        }
        const opts = { userId: UID, cid: CID, ...(scope === 'extra-root' ? { extraRoots: [root] } : {}) };
        const fileTools = localTools.createFileTools(opts);
        const listed = await run(fileTools.find(tool => tool.name === 'list_files')!, { path: root });
        expect(listed.isError).toBeFalsy();
        expect(listed.content).toContain(path.basename(skillDir));
        const read = await run(fileTools.find(tool => tool.name === 'read_files')!, { paths: [{ path: skillFile }] });
        expect(read.isError).toBeFalsy();
        expect(read.content).toContain('name: display');

        const bash = localTools.createLocalTools({ ...opts, hostPlatform: 'win32' }).find(tool => tool.name === 'bash')!;
        const refused = await run(bash, { command: `cd "${root}"` });
        expect(refused.isError).toBe(true);
        expect(refused.content).toContain('E_PROTECTED_PATH_READ_ONLY');
        expect(refused.content).toContain('use read_files');
        expect(refused.content).toContain('use list_files');
        expect(execute).not.toHaveBeenCalled();
      } finally { execute.mockRestore(); }
    });

    it('admits the display cmdlets only on a PowerShell host and leaves concurrency admission unchanged', async () => {
      const { localTools, skillDir, execute, toolsFor } = await setup();
      try {
        const posix = await run(toolsFor('darwin'), { command: `ls "${skillDir}" | select-object Name` });
        expect(posix.content).toContain('E_PROTECTED_PATH_READ_ONLY');
        expect(execute).not.toHaveBeenCalled();
        expect(localTools.bashCommandIsProvablyReadOnly('Get-ChildItem . | Select-Object Name', 'win32')).toBe(false);
      } finally { execute.mockRestore(); }
    });
  });
});

describe('local-tools › delete_file › confirmation scope', () => {
  it('deletes files inside the writable workspace scope without confirmation', async () => {
    await workspaceOnly();
    const { del, wsDir } = await buildDeleteTool();
    const p = path.join(wsDir, 'old-plan.json');
    fs.writeFileSync(p, '{"old":true}');

    const r = await run(del, { path: p });

    expect(r.isError).toBeFalsy();
    expect(r.content).toBe(`Deleted ${p}`);
    expect(r.content).not.toContain('confirmation_token');
    expect(fs.existsSync(p)).toBe(false);
  });

  it('keeps allowed outside-workspace deletes behind the confirmation card', async () => {
    await allFilesApproval();
    const broadcasts: Array<{ channel: string; payload: any }> = [];
    vi.doMock('../../../../src/main/ipc', () => ({
      broadcastToRenderer: (channel: string, payload: any) => {
        broadcasts.push({ channel, payload });
      },
    }));
    try {
      const { del } = await buildDeleteTool();
      const p = path.join(tmpDir, 'outside-plan.json');
      fs.writeFileSync(p, '{"outside":true}');

      const pending = run(del, { path: p });
      await vi.waitFor(() => expect(broadcasts).toHaveLength(1));
      const confirm = await import('../../../../src/main/model/core-agent/delete-file-confirm');
      expect(confirm.markConfirmationVisible(broadcasts[0].payload.confirm_id)).toBe(true);
      const r = await pending;

      expect(broadcasts[0].channel).toBe('delete_file.confirmation_required');
      expect(r.isError).toBeFalsy();
      expect(r.content).toContain('requires_user_confirmation');
      expect(r.content).toContain('confirmation_token:');
      expect(fs.readFileSync(p, 'utf8')).toBe('{"outside":true}');
    } finally {
      vi.doUnmock('../../../../src/main/ipc');
    }
  });

  // 2026-08-26: a card mounted while the user was on another view acked
  // nothing, so the 1200ms window expired, the token was destroyed, and the
  // click 49s later died as "unknown token". The model read the failure as
  // "the gate is broken" and moved the file out with `bash mv` instead.
  it('keeps the token alive when the card mounts off-screen', async () => {
    await allFilesApproval();
    const broadcasts: Array<{ channel: string; payload: any }> = [];
    vi.doMock('../../../../src/main/ipc', () => ({
      broadcastToRenderer: (channel: string, payload: any) => {
        broadcasts.push({ channel, payload });
      },
    }));
    try {
      const { del } = await buildDeleteTool();
      const p = path.join(tmpDir, 'offscreen-plan.json');
      fs.writeFileSync(p, '{"outside":true}');

      const pending = run(del, { path: p });
      await vi.waitFor(() => expect(broadcasts).toHaveLength(1));
      const confirm = await import('../../../../src/main/model/core-agent/delete-file-confirm');
      const token = broadcasts[0].payload.confirm_id;
      expect(confirm.markConfirmationVisible(token, false)).toBe(true);
      const first = await pending;

      expect(first.isError).toBeFalsy();
      expect(first.content).toContain('confirmation_token:');
      expect(first.content).toContain('off-screen');

      // The user switches back and clicks Delete. The token must still exist.
      expect(confirm.resolveConfirmation(token, true)).toBe(true);
      const second = await run(del, { path: p, confirmation_token: token });

      expect(second.isError).toBeFalsy();
      expect(second.content).toBe(`Deleted ${p}`);
      expect(fs.existsSync(p)).toBe(false);
    } finally {
      vi.doUnmock('../../../../src/main/ipc');
    }
  });

  it('retracts a card it gave up on so a late click cannot land on a dead token', async () => {
    await allFilesApproval();
    const broadcasts: Array<{ channel: string; payload: any }> = [];
    vi.doMock('../../../../src/main/ipc', () => ({
      broadcastToRenderer: (channel: string, payload: any) => {
        broadcasts.push({ channel, payload });
      },
    }));
    try {
      const { del } = await buildDeleteTool();
      const p = path.join(tmpDir, 'unacked-plan.json');
      fs.writeFileSync(p, '{"outside":true}');

      // No ack of any kind → no card exists anywhere → still fails closed.
      const r = await run(del, { path: p });

      expect(r.isError).toBe(true);
      expect(r.content).toContain('E_CONFIRMATION_UNAVAILABLE');
      expect(broadcasts.map((b) => b.channel)).toEqual([
        'delete_file.confirmation_required',
        'delete_file.confirmation_invalidated',
      ]);
      expect(broadcasts[1].payload).toMatchObject({
        confirm_id: broadcasts[0].payload.confirm_id,
        reason: 'cancelled',
      });
      expect(fs.existsSync(p)).toBe(true);
    } finally {
      vi.doUnmock('../../../../src/main/ipc');
    }
  });
});

describe('local-tools \u203a bash \u203a removing files outside the writable workspace', () => {
  const moveSourceOperation = process.platform === 'win32' ? 'move-item source' : 'mv source';

  async function buildScopedTool(name: string) {
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const ws = await import('../../../../src/main/features/user_workspace');
    const wsDir = path.join(tmpDir, 'bash-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const r = ws.setWorkspacePath(UID, wsDir);
    if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);
    const tool = localTools.createLocalTools({ userId: UID, cid: CID } as any).find((t) => t.name === name);
    if (!tool) throw new Error(`${name} tool missing`);
    return { tool, wsDir };
  }

  async function withBashPermission(
    decision: 'allow_once' | 'deny',
    fn: (seen: any[]) => Promise<void>,
  ) {
    const perms = await import('../../../../src/main/model/core-agent/bash-permissions');
    const seen: any[] = [];
    perms._resetForTest();
    perms._setBroadcastForTest((_channel: string, payload: any) => {
      seen.push(payload);
      setTimeout(() => perms.respond(payload.request_id, decision), 0);
      return true;
    });
    try {
      await fn(seen);
    } finally {
      perms._setBroadcastForTest(null);
      perms._resetForTest();
    }
  }

  // `delete_file` charges a user click for an out-of-workspace delete. `mv`
  // reaches the same end state — the file is gone from where the user put it
  // — and used to cost nothing, which is how a blocked delete turned into a
  // successful `mv <file> /tmp/...` ten seconds later.
  it('asks before mv walks a file out of the workspace, and a denial keeps it in place', async () => {
    await allFilesApproval();
    await withBashPermission('deny', async (seen) => {
      const { tool: bash } = await buildScopedTool('bash');
      const outsideDir = path.join(tmpDir, 'outside-repo');
      fs.mkdirSync(outsideDir, { recursive: true });
      const src = path.join(outsideDir, 'keep-me.ts');
      const dest = path.join(tmpDir, 'moved-away.ts');
      fs.writeFileSync(src, 'export const keep = 1;\n');

      const r = await bash.execute(
        { command: `mv ${src} ${dest}` },
        { workingDir: outsideDir, state: {} } as any,
      );

      expect(r.isError).toBe(true);
      expect(r.content).toContain('E_BASH_RISK_DENIED');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ subject: src, operation: moveSourceOperation, reasons: ['destructive'] });
      expect(fs.existsSync(src)).toBe(true);
      expect(fs.existsSync(dest)).toBe(false);
    });
  });

  it.each(['bash', 'interactive_cli'])(
    'preserves an outside source when a PowerShell move is denied through %s', async (name) => {
      await allFilesApproval();
      await withBashPermission('deny', async (seen) => {
        const { tool, wsDir } = await buildScopedTool(name);
        const source = path.join(tmpDir, 'outside source.txt');
        const destination = path.join(wsDir, 'moved.txt');
        fs.writeFileSync(source, 'keep outside source');
        const result = await tool.execute({
          action: 'start',
          command: `Move-Item -Destination "${destination}" -LiteralPath "${source}"`,
        }, { workingDir: wsDir, state: {} } as any);
        expect(result.isError).toBe(true);
        expect(result.content).toContain('E_BASH_RISK_DENIED');
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ subject: source, reasons: ['destructive'] });
        expect(fs.readFileSync(source, 'utf8')).toBe('keep outside source');
        expect(fs.existsSync(destination)).toBe(false);
      });
    },
  );

  it('checks the readable scope of a PowerShell copy source', async () => {
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('workspace_approval');
    const { tool: bash, wsDir } = await buildScopedTool('bash');
    const source = path.join(tmpDir, 'outside source.txt');
    const destination = path.join(wsDir, 'copied.txt');
    fs.writeFileSync(source, 'private outside source');
    const result = await bash.execute({
      command: `Copy-Item -Destination "${destination}" -LiteralPath "${source}"`,
    }, { workingDir: wsDir, state: {} } as any);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
    expect(fs.readFileSync(source, 'utf8')).toBe('private outside source');
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('asks once for an out-of-workspace rm rather than prompting per path and again per command', async () => {
    await allFilesApproval();
    await withBashPermission('allow_once', async (seen) => {
      const { tool: bash } = await buildScopedTool('bash');
      const outsideDir = path.join(tmpDir, 'outside-rm');
      fs.mkdirSync(outsideDir, { recursive: true });
      const target = path.join(outsideDir, 'stray.ts');
      fs.writeFileSync(target, 'stray\n');

      const r = await bash.execute(
        { command: `rm ${target}` },
        { workingDir: outsideDir, state: {} } as any,
      );

      expect(r.isError).toBeFalsy();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ subject: target, reasons: ['destructive'] });
      expect(fs.existsSync(target)).toBe(false);
    });
  });

  // interactive_cli skips the full path-scope guard on purpose (login flows
  // write outside the workspace), which would have left it as the one shell
  // entry point where a file leaves the disk for free.
  it('closes the same door on interactive_cli', async () => {
    await allFilesApproval();
    await withBashPermission('deny', async (seen) => {
      const { tool: interactive } = await buildScopedTool('interactive_cli');
      const outsideDir = path.join(tmpDir, 'outside-interactive');
      fs.mkdirSync(outsideDir, { recursive: true });
      const src = path.join(outsideDir, 'keep-me.ts');
      fs.writeFileSync(src, 'export const keep = 1;\n');

      const r = await interactive.execute(
        { action: 'start', command: `mv ${src} ${path.join(tmpDir, 'gone.ts')}` },
        { workingDir: outsideDir, state: {} } as any,
      );

      expect(r.isError).toBe(true);
      expect(r.content).toContain('E_BASH_RISK_DENIED');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ subject: src, operation: moveSourceOperation });
      expect(fs.existsSync(src)).toBe(true);
    });
  });

  it('leaves moves inside the writable workspace unprompted', async () => {
    await allFilesApproval();
    await withBashPermission('deny', async (seen) => {
      const { tool: bash, wsDir } = await buildScopedTool('bash');
      const src = path.join(wsDir, 'draft.txt');
      const dest = path.join(wsDir, 'final.txt');
      fs.writeFileSync(src, 'draft\n');

      const r = await bash.execute(
        { command: `mv ${src} ${dest}` },
        { workingDir: wsDir, state: {} } as any,
      );

      expect(seen).toHaveLength(0);
      expect(r.isError).toBeFalsy();
      expect(fs.existsSync(src)).toBe(false);
      expect(fs.readFileSync(dest, 'utf8')).toBe('draft\n');
    });
  });
});

describe('local-tools › editing source encodings', () => {
  describe.each(['apply_patch', 'edit_file'] as const)('%s', name => {
    it.each(['ordinary read', 'GBK read', 'UTF-8 with BOM'] as const)('preserves the original bytes outside the edit (%s)', async mode => {
      await allFilesAuto();
      const written: string[] = [];
      const { wsDir } = await buildPatchTool();
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
      const edit = createLocalTools({ userId: UID, cid: CID, onFileWritten: abs => { written.push(abs); } }).find(t => t.name === name)!;
      const read = createFileTools({ userId: UID, cid: CID }).find(t => t.name === 'read_files')!;
      const source = path.join(wsDir, 'settings.ini');
      const utf8 = mode === 'UTF-8 with BOM';
      const title = utf8 ? Buffer.from('\uFEFFtitle=中文\uFFFD') : Buffer.concat([Buffer.from('title='), Buffer.from('d6d0cec4', 'hex')]);
      const contents = (value: string) => Buffer.concat([title, Buffer.from(`\r\nmode=${value}\r\n`)]);
      fs.writeFileSync(source, contents('old'));
      const ctx = { workingDir: wsDir, state: { readFileState: new Map() } };
      const receipt = await read.execute({ paths: [{ path: source, ...(mode === 'GBK read' ? { encoding: 'gbk' } : {}) }] }, ctx);
      expect(receipt.isError).toBeFalsy();
      const input = name === 'apply_patch' ? { patch: [
        '*** Begin Patch', '*** Update File: settings.ini', '@@', '-mode=old', '+mode=new', '*** End Patch',
      ].join('\n') } : { path: source, old_string: 'mode=old', new_string: 'mode=new' };
      if (utf8) {
        const result = await edit.execute(input, ctx);
        expect(result.isError).toBeFalsy();
        expect(fs.readFileSync(source)).toEqual(contents('new'));
        expect(written).toEqual([source]);
        return;
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await edit.execute(input, ctx);
        expect.soft(result.isError).toBe(true);
        expect.soft(result.content).toContain('E_NOT_EDITABLE');
        expect.soft(result.content).not.toContain('file_hash=');
        expect.soft(result.observations?.fileChanges).toBeUndefined();
        expect.soft(fs.readFileSync(source)).toEqual(contents('old'));
      }
      expect(written).toEqual([]);
    });
  });
});

describe('local-tools › apply_patch › transactional text changes', () => {
  const hash = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

  it('applies update, add, and delete operations without a task-domain declaration', async () => {
    await allFilesAuto();
    const written: string[] = [];
    const { applyPatch, wsDir } = await buildPatchTool({ onFileWritten: (p) => written.push(p) });
    const source = path.join(wsDir, 'src', 'value.ts');
    const notes = path.join(wsDir, 'notes.md');
    const obsolete = path.join(wsDir, 'obsolete.txt');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'export const value = 1;\n');
    fs.writeFileSync(obsolete, 'remove me\n');

    const result = await applyPatch.execute({
      patch: [
        '*** Begin Patch',
        `*** Update File: ${source}`,
        '@@',
        '-export const value = 1;',
        '+export const value = 2;',
        `*** Add File: ${notes}`,
        '+# Notes',
        '+',
        '+General text uses the same patch tool.',
        `*** Delete File: ${obsolete}`,
        '*** End Patch',
      ].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);

    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(source, 'utf8')).toBe('export const value = 2;\n');
    expect(fs.readFileSync(notes, 'utf8')).toBe('# Notes\n\nGeneral text uses the same patch tool.\n');
    expect(fs.existsSync(obsolete)).toBe(false);
    expect(JSON.parse(result.content).files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: source, operation: 'update' }),
      expect.objectContaining({ path: notes, operation: 'add' }),
      expect.objectContaining({ path: obsolete, operation: 'delete' }),
    ]));
    expect(written.sort()).toEqual([notes, source].sort());
    expect(JSON.stringify(applyPatch.inputSchema)).not.toContain('domain');
  });

  it('names the character that is wrong in a near-miss file header', async () => {
    await allFilesAuto();
    const { applyPatch, wsDir } = await buildPatchTool();
    const source = path.join(wsDir, 'index.html');
    fs.writeFileSync(source, 'const a = 1;\n');
    const patchWith = (header: string) => applyPatch.execute({
      patch: ['*** Begin Patch', header, '@@', '-const a = 1;', '+const a = 2;', '*** End Patch'].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);

    // 2026-08-08: a caller wrote this and read back "expected Add File,
    // Delete File, or Update File; received: *** Update File /path" — word for
    // word the same thing it had sent. It could not see the missing colon,
    // abandoned apply_patch, and failed three more times at another tool.
    const missingColon = await patchWith(`*** Update File ${source}`);
    expect(missingColon.isError).toBe(true);
    expect(missingColon.content).toContain('E_PATCH_FORMAT');
    expect(missingColon.content).toContain('the `:` missing');

    const wrongCase = await patchWith(`*** update file: ${source}`);
    expect(wrongCase.content).toContain('case-sensitive');

    const unifiedDiff = await patchWith(`--- a/${source}`);
    expect(unifiedDiff.content).toContain('unified diff');

    // The hint is for near misses only: an unrelated header still gets the
    // plain expectation, not a guess about what the caller meant.
    const unrelated = await patchWith('*** Rename File: x');
    expect(unrelated.content).toContain('E_PATCH_FORMAT');
    expect(unrelated.content).not.toContain('missing');
    expect(fs.readFileSync(source, 'utf8')).toBe('const a = 1;\n');
  });

  it('preflights the whole patch before creating or changing any target', async () => {
    await allFilesAuto();
    const { applyPatch, wsDir } = await buildPatchTool();
    const source = path.join(wsDir, 'source.ts');
    const created = path.join(wsDir, 'created.ts');
    fs.writeFileSync(source, 'const current = true;\n');

    const result = await applyPatch.execute({
      patch: [
        '*** Begin Patch',
        `*** Add File: ${created}`,
        '+export {};',
        `*** Update File: ${source}`,
        '@@',
        '-const missing = true;',
        '+const missing = false;',
        '*** End Patch',
      ].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);

    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_PATCH_NO_MATCH');
    expect(fs.existsSync(created)).toBe(false);
    expect(fs.readFileSync(source, 'utf8')).toBe('const current = true;\n');
  });

  it('enforces the existing read-before-edit and OCC contract', async () => {
    await allFilesAuto();
    const { applyPatch, wsDir } = await buildPatchTool();
    const source = path.join(wsDir, 'source.ts');
    fs.writeFileSync(source, 'const value = 1;\n');
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } } as any;
    const tracker = await import('../../../../src/main/model/core-agent/read-tracker');
    tracker.recordRead(ctx, source, undefined, hash('const value = 1;\n'));
    fs.writeFileSync(source, 'const value = 2;\n');

    const result = await applyPatch.execute({
      patch: [
        '*** Begin Patch',
        `*** Update File: ${source}`,
        '@@',
        '-const value = 2;',
        '+const value = 3;',
        '*** End Patch',
      ].join('\n'),
    }, ctx);

    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_STALE');
    expect(result.observations?.fileFailure).toMatchObject({ reason: 'file_changed', baseline_present: true, baseline_changed: true });
    expect(fs.readFileSync(source, 'utf8')).toBe('const value = 2;\n');
  });

  it('applies one patch after a timestamp-only change to previously read content', async () => {
    await allFilesAuto();
    const written: string[] = [];
    const { applyPatch, wsDir } = await buildPatchTool({ onFileWritten: p => written.push(p) });
    const source = path.join(wsDir, 'source.ts');
    fs.writeFileSync(source, 'const value = 1;\n');
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } } as any;
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const read = createFileTools({ userId: UID, cid: CID }).find(t => t.name === 'read_files')!;
    expect((await read.execute({ paths: [{ path: source }] }, ctx)).isError).toBeFalsy();
    const before = fs.statSync(source);
    fs.utimesSync(source, before.atime, new Date(before.mtimeMs + 5000));
    const result = await applyPatch.execute({ patch: [
      '*** Begin Patch', `*** Update File: ${source}`, '@@',
      '-const value = 1;', '+const value = 2;', '*** End Patch',
    ].join('\n') }, ctx);
    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(source, 'utf8')).toBe('const value = 2;\n');
    expect(written).toEqual([source]);
  });

  it('keeps read and stale-write guards when context-only hunks locate an edit', async () => {
    await allFilesAuto();
    const written: string[] = [];
    const { applyPatch, wsDir } = await buildPatchTool({ onFileWritten: (p) => written.push(p) });
    const source = path.join(wsDir, 'source.ts');
    fs.writeFileSync(source, '// target\nconst value = 1;\n');
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } } as any;
    const patch = [
      '*** Begin Patch', `*** Update File: ${source}`,
      '@@', ' // target', '@@', '-const value = 2;', '+const value = 3;',
      '*** End Patch',
    ].join('\n');

    const unread = await applyPatch.execute({ patch }, ctx);
    expect(unread.content).toContain('E_NOT_READ');
    expect(fs.readFileSync(source, 'utf8')).toBe('// target\nconst value = 1;\n');
    const tracker = await import('../../../../src/main/model/core-agent/read-tracker');
    tracker.recordRead(ctx, source, undefined, hash('// target\nconst value = 1;\n'));
    fs.writeFileSync(source, '// target\nconst value = 2;\n');

    const stale = await applyPatch.execute({ patch }, ctx);
    expect(stale.content).toContain('E_STALE');
    expect(fs.readFileSync(source, 'utf8')).toBe('// target\nconst value = 2;\n');
    expect(written).toEqual([]);

    // The existing stale response supplies current bytes and refreshes the baseline.
    const recovered = await applyPatch.execute({ patch }, ctx);
    expect(recovered.isError).toBeFalsy();
    expect(fs.readFileSync(source, 'utf8')).toBe('// target\nconst value = 3;\n');
    expect(written).toEqual([source]);
  });

  it('moves an updated file while preserving its mode and reporting the destination', async () => {
    await allFilesAuto();
    const { applyPatch, wsDir } = await buildPatchTool();
    const source = path.join(wsDir, 'before.txt');
    const destination = path.join(wsDir, 'nested', 'after.txt');
    fs.writeFileSync(source, 'before\n');
    fs.chmodSync(source, 0o640);
    const sourceMode = fs.statSync(source).mode & 0o777;

    const result = await applyPatch.execute({
      patch: [
        '*** Begin Patch',
        `*** Update File: ${source}`,
        `*** Move to: ${destination}`,
        '@@',
        '-before',
        '+after',
        '*** End Patch',
      ].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);

    expect(result.isError).toBeFalsy();
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(destination, 'utf8')).toBe('after\n');
    expect(fs.statSync(destination).mode & 0o777).toBe(sourceMode);
    if (process.platform !== 'win32') expect(sourceMode).toBe(0o640);
    expect(JSON.parse(result.content).files[0]).toMatchObject({ path: source, moved_to: destination });
  });

  it('keeps the shebang on the first line when patching a zero-byte script', async () => {
    await workspaceOnly();
    const onFileWritten = vi.fn();
    const { applyPatch, wsDir } = await buildPatchTool({ onFileWritten });
    const source = path.join(wsDir, 'example.py');
    fs.writeFileSync(source, '');
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } } as any;
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const read = createFileTools({ userId: UID, cid: CID }).find(tool => tool.name === 'read_files')!;
    expect((await read.execute({ paths: [{ path: source }], raw_text: true }, ctx)).isError).toBeFalsy();

    const result = await applyPatch.execute({ patch: [
      '*** Begin Patch', `*** Update File: ${source}`, '@@',
      '+#!/usr/bin/env python3', '+print("ready")', '*** End of File', '*** End Patch',
    ].join('\n') }, ctx);

    const expected = '#!/usr/bin/env python3\nprint("ready")';
    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(source)).toEqual(Buffer.from(expected));
    expect(JSON.parse(result.content).files).toMatchObject([{ path: source, operation: 'update', file_hash: hash(expected) }]);
    expect(onFileWritten).toHaveBeenCalledExactlyOnceWith(source, { preExisting: true });
  });

  it('preserves CRLF and supports a context-free insertion only at End of File', async () => {
    await allFilesAuto();
    const { applyPatch, wsDir } = await buildPatchTool();
    const source = path.join(wsDir, 'windows.txt');
    fs.writeFileSync(source, 'one\r\ntwo\r\n');

    const result = await applyPatch.execute({
      patch: [
        '*** Begin Patch',
        `*** Update File: ${source}`,
        '@@',
        '+three',
        '*** End of File',
        '*** End Patch',
      ].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);

    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(source, 'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
  });

  it('rejects ambiguous hunks and paths outside the writable workspace', async () => {
    await workspaceOnly();
    const { applyPatch, wsDir } = await buildPatchTool();
    const repeated = path.join(wsDir, 'repeated.txt');
    fs.writeFileSync(repeated, 'same\nsame\n');
    const ambiguous = await applyPatch.execute({
      patch: [
        '*** Begin Patch',
        `*** Update File: ${repeated}`,
        '@@',
        '-same',
        '+changed',
        '*** End Patch',
      ].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content).toContain('E_PATCH_AMBIGUOUS');
    expect(fs.readFileSync(repeated, 'utf8')).toBe('same\nsame\n');

    const outside = path.join(tmpDir, 'outside.txt');
    const denied = await applyPatch.execute({
      patch: ['*** Begin Patch', `*** Add File: ${outside}`, '+blocked', '*** End Patch'].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(fs.existsSync(outside)).toBe(false);
  });
});

describe('local-tools › edit_file › input validation', () => {
  it('rejects missing path / old / new', async () => {
    await allFilesAuto();
    const { edit } = await buildEditTool();
    expect((await run(edit, { old_string: 'a', new_string: 'b' })).isError).toBe(true);
    expect((await run(edit, { path: 'x', new_string: 'b' })).isError).toBe(true);
    expect((await run(edit, { path: 'x', old_string: 'a' })).isError).toBe(true);
  });

  it('rejects empty old_string', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.txt');
    fs.writeFileSync(p, 'x');
    const r = await run(edit, { path: p, old_string: '', new_string: 'b' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_BAD_INPUT');
  });

  it.each([
    ['unique', 'foo', 'foo'],
    ['repeated', 'foo foo', 'foo'],
    ['absent', 'bar', 'foo'],
    ['empty', '', ''],
    ['whitespace', 'foo  \nbar', 'foo\nbar'],
  ])('ignores identical replacement strings without writes or change notifications (%s)', async (_kind, body, text) => {
    await allFilesAuto();
    const onFileWritten = vi.fn();
    const { edit, wsDir } = await buildEditTool({ onFileWritten });
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const read = createFileTools({ userId: UID, cid: CID }).find(tool => tool.name === 'read_files')!;
    const p = path.join(wsDir, 'a.txt');
    fs.writeFileSync(p, body);
    fs.utimesSync(p, new Date('2000-01-01'), new Date('2000-01-01'));
    const before = fs.statSync(p);
    const ctx = { workingDir: wsDir, state: { readFileState: new Map(), runScopedLedger: new Map() } } as any;
    const observed = await read.execute({ paths: [{ path: p }] }, ctx);
    expect(observed.isError).toBeFalsy();
    const revision = /revision="([^"]+)"/.exec(observed.content)![1];
    const hash = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await edit.execute({ path: p, old_string: text, new_string: text }, ctx);
      expect(result.isError, result.content).toBeFalsy();
      expect(result.content).toContain('edited="0"');
      expect(result.content).toContain(`file_hash="${hash}"`);
      expect(result.content).toContain(`revision="${revision}"`);
      expect(result.observations?.fileChanges?.length ?? 0).toBe(0);
    }
    const after = fs.statSync(p);
    expect([after.mtimeMs, after.ctimeMs, after.ino]).toEqual([before.mtimeMs, before.ctimeMs, before.ino]);
    expect(fs.readFileSync(p, 'utf8')).toBe(body);
    expect(fs.readdirSync(wsDir)).toEqual(['a.txt']);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it.each([
    ['outside', 'E_PATH_OUT_OF_SCOPE'],
    ['protected', 'E_PROTECTED_PATH_READ_ONLY'],
    ['missing', 'E_NOT_FOUND'],
    ['unread', 'E_NOT_READ'],
    ['stale', 'E_STALE'],
    ['hash', 'E_STALE'],
    ['pdf', 'E_NOT_EDITABLE'],
  ])('retains target and version guards for identical replacement strings (%s)', async (kind, code) => {
    await workspaceOnly();
    const onFileWritten = vi.fn();
    const protectedDir = path.join(tmpDir, 'protected');
    const { edit, wsDir } = await buildEditTool({ onFileWritten, readOnlyExtraRoots: [protectedDir] });
    const p = path.join(kind === 'outside' ? tmpDir : kind === 'protected' ? protectedDir : wsDir,
      kind === 'pdf' ? 'a.pdf' : 'a.txt');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const body = kind === 'pdf' ? makeMinimalPdf(['foo']) : 'foo';
    if (kind !== 'missing') fs.writeFileSync(p, body);
    const readFileState = new Map();
    const ctx = { workingDir: wsDir, state: { readFileState } } as any;
    if (kind === 'stale') {
      const st = fs.statSync(p);
      readFileState.set(p, { mtimeMs: st.mtimeMs, size: st.size, hash: `sha256:${'0'.repeat(64)}` });
    }
    const result = await edit.execute({ path: p, old_string: 'foo', new_string: 'foo',
      ...(kind === 'hash' ? { expected_hash: `sha256:${'0'.repeat(64)}` } : {}) }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain(code);
    expect(result.observations?.fileChanges?.length ?? 0).toBe(0);
    expect(onFileWritten).not.toHaveBeenCalled();
    if (kind === 'missing') expect(fs.existsSync(p)).toBe(false);
    else expect(fs.readFileSync(p)).toEqual(Buffer.from(body));
  });
});

describe('local-tools › edit_file › file kind / existence', () => {
  it('rejects when file does not exist (no auto-create)', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'missing.txt');
    const r = await run(edit, { path: p, old_string: 'a', new_string: 'b' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NOT_FOUND');
    expect(fs.existsSync(p)).toBe(false);
  });

  it('rejects PDF kind with E_NOT_EDITABLE', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'doc.pdf');
    fs.writeFileSync(p, makeMinimalPdf(['some pdf text']));
    const r = await run(edit, { path: p, old_string: 'a', new_string: 'b' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NOT_EDITABLE');
  });
});

describe('local-tools › edit_file › matching semantics', () => {
  it.each(['exact', 'whitespace_relaxed', 'replace_all'])('writes replacement tokens literally (%s)', async (mode) => {
    await allFilesAuto();
    const written: string[] = [];
    const { edit, wsDir } = await buildEditTool({ onFileWritten: (p) => written.push(p) });
    const p = path.join(wsDir, 'literal.ps1');
    const needle = 'first\nsecond';
    const source = mode === 'whitespace_relaxed' ? 'first  \nsecond' : needle;
    const replacement = "if ($value -match '^ok$') { '$& $$ $` $1 $<name>' }";
    const before = `prefix\r\n${source}\r\nsuffix` + (mode === 'replace_all' ? `\r\n${source}` : '');
    const expected = `prefix\r\n${replacement}\r\nsuffix` + (mode === 'replace_all' ? `\r\n${replacement}` : '');
    fs.writeFileSync(p, before);
    const result = await run(edit, { path: p, old_string: needle, new_string: replacement, replace_all: mode === 'replace_all' });
    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe(expected);
    expect(result.content).toContain(`edited="${mode === 'replace_all' ? 2 : 1}"`);
    expect(result.content).toContain('revision=');
    expect(written).toEqual([p]);
    if (mode === 'whitespace_relaxed') expect(result.content).toContain('match="whitespace_relaxed"');
  });

  it('returns bounded real contexts for long-line matches and supports an exact targeted retry', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'long.txt');
    const original = Array.from({ length: 5 }, (_, i) => `${'"\\'.repeat(2000)}section ${i}: target\r\n`).join('');
    fs.writeFileSync(p, original);
    const ctx = { workingDir: wsDir, state: {} } as any;
    const result = await edit.execute({ path: p, old_string: 'target', new_string: 'changed' }, ctx);
    expect(result.isError).toBe(true);
    const raw = result.content.split('<edit-recovery>\n')[1].split('\n</edit-recovery>')[0];
    expect(raw.length).toBeLessThanOrEqual(1200);
    const recovery = JSON.parse(raw);
    expect(recovery.match_count).toBe(5);
    expect(recovery.omitted_matches).toBe(2);
    expect(recovery.candidates.map((c: any) => [c.line, c.column])).toEqual([[1, 4012], [2, 4012], [3, 4012]]);
    for (const c of recovery.candidates) {
      expect(c.text).toContain('target\r\n');
      expect(c.text).toBe(original.slice(c.char_start, c.char_end));
    }
    expect(fs.readFileSync(p, 'utf8')).toBe(original);
    const chosen = recovery.candidates[1].text;
    const retry = await edit.execute({ path: p, old_string: chosen,
      new_string: chosen.replace('target', 'changed'), expected_hash: recovery.file_hash }, ctx);
    expect(retry.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe(original.replace('section 1: target', 'section 1: changed'));
  });

  it('replaces a unique occurrence and returns char-counted result tag', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, '# Title\n\nhello world\n');
    const r = await run(edit, { path: p, old_string: 'hello world', new_string: 'goodbye world' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('edited="1"');
    expect(fs.readFileSync(p, 'utf8')).toBe('# Title\n\ngoodbye world\n');
  });

  it('rejects when old_string not found', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'abc');
    const r = await run(edit, { path: p, old_string: 'xyz', new_string: '?' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NO_MATCH');
  });

  it('rejects multiple matches when replace_all=false', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'foo bar foo');
    const r = await run(edit, { path: p, old_string: 'foo', new_string: 'baz' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_MULTIPLE_MATCHES');
    const recovery = JSON.parse(r.content.split('<edit-recovery>\n')[1].split('\n</edit-recovery>')[0]);
    expect(recovery.match_count).toBe(2);
    expect(recovery.candidates.map((c: any) => [c.line, c.column])).toEqual([[1, 1], [1, 9]]);
    expect(recovery.candidates.every((c: any) => c.text === 'foo bar foo')).toBe(true);
    expect(JSON.stringify(r.observations)).not.toContain('foo bar foo');
    // file untouched
    expect(fs.readFileSync(p, 'utf8')).toBe('foo bar foo');
  });

  it('replaces all when replace_all=true', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'foo bar foo');
    const r = await run(edit, { path: p, old_string: 'foo', new_string: 'baz', replace_all: true });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('edited="2"');
    expect(fs.readFileSync(p, 'utf8')).toBe('baz bar baz');
  });

  it('preserves CRLF line endings (no normalization)', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'line1\r\nALPHA\r\nline3\r\n');
    const r = await run(edit, { path: p, old_string: 'ALPHA', new_string: 'BETA' });
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('line1\r\nBETA\r\nline3\r\n');
  });
});

describe('local-tools › edit_file › onFileWritten', () => {
  it('fires onFileWritten with the absolute path on success', async () => {
    await allFilesAuto();
    const written: string[] = [];
    const { edit, wsDir } = await buildEditTool({ onFileWritten: (p) => written.push(p) });
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'hello');
    const r = await run(edit, { path: p, old_string: 'hello', new_string: 'hi' });
    expect(r.isError).toBeFalsy();
    expect(written).toEqual([p]);
  });

  it('does NOT fire onFileWritten on error', async () => {
    await allFilesAuto();
    const written: string[] = [];
    const { edit, wsDir } = await buildEditTool({ onFileWritten: (p) => written.push(p) });
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'hello');
    await run(edit, { path: p, old_string: 'NOT-PRESENT', new_string: 'x' });
    expect(written).toEqual([]);
  });
});

// ── read-before-edit + optimistic concurrency control (G6) ────────────────
// Enforcement is gated on a run-scoped `readFileState` map the runner injects
// into ctx.state; the tests above run with `state: {}` (enforcement off), so
// they exercise the pure edit logic. Here we inject the map (mirroring the
// runner) and pin the read-before-edit + OCC behaviour.
describe('local-tools › edit_file › read-before-edit + OCC', () => {
  const READ_KEY = 'readFileState';

  // A ctx carrying the run-scoped read-state map → enforcement ON. The same
  // ctx is reused across calls in a test so the read baseline survives, exactly
  // as it does across LLM rounds in a real run.
  function runCtx(): any {
    return { workingDir: '.', signal: undefined, state: { [READ_KEY]: new Map() } };
  }

  async function buildReadTool() {
    const fileTools = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = fileTools.createFileTools({ userId: UID, cid: CID });
    const read = tools.find((t) => t.name === 'read_files');
    if (!read) throw new Error('read_files tool missing');
    return read;
  }

  it('rejects an edit when the file was never read this run (E_NOT_READ)', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'hello world');
    const r = await edit.execute({ path: p, old_string: 'hello', new_string: 'hi' }, runCtx());
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NOT_READ');
    expect(r.observations?.fileFailure).toMatchObject({ reason: 'not_read', baseline_present: false });
    expect(r.content).toContain('<edit-recovery file_hash="sha256:');
    expect(fs.readFileSync(p, 'utf8')).toBe('hello world'); // untouched
  });

  it('distinguishes unmatched submitted text from a file changed after reading', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const read = await buildReadTool();
    const target = path.join(wsDir, 'private-target.md');
    fs.writeFileSync(target, 'private actual text');
    const ctx = runCtx();
    await read.execute({ paths: [{ path: target }] }, ctx);
    const result = await edit.execute({ path: target, old_string: 'private incorrect text', new_string: 'fixed' }, ctx);
    expect(result.isError).toBe(true);
    expect(result.observations?.fileFailure).toMatchObject({ reason: 'no_match', match_count: 0, baseline_present: true, baseline_changed: false });
    expect(JSON.stringify(result.observations)).not.toContain('private');
    expect(fs.readFileSync(target, 'utf8')).toBe('private actual text');
    const recovery = await edit.execute({ path: target, old_string: 'private actual text', new_string: 'fixed' }, ctx);
    expect(recovery.isError).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toBe('fixed');
  });

  it('allows the edit after read_files stamps the baseline, end to end', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const read = await buildReadTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, '# T\n\nhello world\n');
    const ctx = runCtx();
    const rr = await read.execute({ paths: [{ path: p }] }, ctx);
    expect(rr.isError).toBeFalsy();
    const hash = /file_hash="([^"]+)"/.exec(rr.content)?.[1];
    expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    const r = await edit.execute({ path: p, old_string: 'hello world', new_string: 'goodbye', expected_hash: hash }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toContain('goodbye');
  });

  it('rejects a stale edit when the file changed since the read (E_STALE)', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const read = await buildReadTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'hello world');
    const ctx = runCtx();
    await read.execute({ paths: [{ path: p }] }, ctx); // stamps baseline
    fs.writeFileSync(p, 'hello brave new world'); // another writer changes it (size differs)
    const r = await edit.execute({ path: p, old_string: 'hello', new_string: 'hi' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_STALE');
    expect(r.observations?.fileFailure).toMatchObject({ reason: 'file_changed', baseline_present: true, baseline_changed: true });
    expect(fs.readFileSync(p, 'utf8')).toBe('hello brave new world');
    expect(r.content).toContain('Retry with expected_hash=');
  });

  it('edits unchanged bytes after a timestamp-only update and keeps diagnostics consistent', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const read = await buildReadTool();
    const target = path.join(wsDir, 'touch.md');
    fs.writeFileSync(target, 'alpha beta');
    const ctx = runCtx();
    expect((await read.execute({ paths: [{ path: target }] }, ctx)).isError).toBeFalsy();
    const touch = () => {
      const before = fs.statSync(target);
      fs.utimesSync(target, before.atime, new Date(before.mtimeMs + 5000));
    };
    touch();
    const result = await edit.execute({ path: target, old_string: 'alpha', new_string: 'ALPHA' }, ctx);
    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toBe('ALPHA beta');
    touch();
    const noMatch = await edit.execute({ path: target, old_string: 'missing', new_string: 'wrong' }, ctx);
    expect(noMatch.observations?.fileFailure).toMatchObject({ reason: 'no_match', baseline_present: true, baseline_changed: false });
    expect(fs.readFileSync(target, 'utf8')).toBe('ALPHA beta');
  });

  it('returns a current hash/context after stale expected_hash and accepts the corrected retry', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const read = await buildReadTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'alpha beta gamma');
    const ctx = runCtx();
    const rr = await read.execute({ paths: [{ path: p }] }, ctx);
    const oldHash = /file_hash="([^"]+)"/.exec(rr.content)?.[1];
    fs.writeFileSync(p, 'alpha BETA gamma');

    const stale = await edit.execute({
      path: p,
      old_string: 'beta',
      new_string: 'B',
      expected_hash: oldHash,
    }, ctx);
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('alpha BETA gamma');
    const currentHash = /file_hash="([^"]+)"/.exec(stale.content)?.[1];
    expect(currentHash).not.toBe(oldHash);

    const retry = await edit.execute({
      path: p,
      old_string: 'BETA',
      new_string: 'B',
      expected_hash: currentHash,
    }, ctx);
    expect(retry.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('alpha B gamma');
  });

  it('returns bounded current context and hash on E_NO_MATCH', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const read = await buildReadTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'current line\n' + 'x'.repeat(2_000));
    const ctx = runCtx();
    await read.execute({ paths: [{ path: p }] }, ctx);
    const result = await edit.execute({ path: p, old_string: 'missing line', new_string: 'new' }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_NO_MATCH');
    expect(result.content).toContain('current line');
    expect(result.content.length).toBeLessThan(1_800);
  });

  it('allows a second consecutive edit without re-reading (post-edit stamp refresh)', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const read = await buildReadTool();
    const p = path.join(wsDir, 'a.md');
    fs.writeFileSync(p, 'one two three');
    const ctx = runCtx();
    await read.execute({ paths: [{ path: p }] }, ctx);
    const r1 = await edit.execute({ path: p, old_string: 'one', new_string: 'ONE' }, ctx);
    expect(r1.isError).toBeFalsy();
    const r2 = await edit.execute({ path: p, old_string: 'three', new_string: 'THREE' }, ctx);
    expect(r2.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('ONE two THREE');
  });

  it('write_file stamps, so a follow-up edit needs no intervening read', async () => {
    await allFilesAuto();
    const { write, wsDir } = await buildWriteTool();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const tools = localTools.createLocalTools({ userId: UID, cid: CID });
    const edit = tools.find((t) => t.name === 'edit_file')!;
    const p = path.join(wsDir, 'fresh.md');
    const ctx = runCtx();
    const w = await write.execute({ path: p, content: 'alpha beta' }, ctx);
    expect(w.isError).toBeFalsy();
    const r = await edit.execute({ path: p, old_string: 'alpha', new_string: 'ALPHA' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('ALPHA beta');
  });

  it('serializes concurrent edits to the same file — the loser sees E_STALE, no lost update', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const p = path.join(wsDir, 'shared.md');
    const original = 'AAA and BBB';
    fs.writeFileSync(p, original);

    // Two SEPARATE runs (distinct maps) that both read the original, then race
    // to edit. The per-file lock serializes them; OCC makes the second observe
    // the first's write and bail, instead of clobbering it.
    const seed = () => {
      const ctx = runCtx();
      const st = fs.statSync(p);
      const hash = `sha256:${createHash('sha256').update(original).digest('hex')}`;
      (ctx.state[READ_KEY] as Map<string, any>).set(p, { mtimeMs: st.mtimeMs, size: st.size, hash });
      return ctx;
    };
    const [r1, r2] = await Promise.all([
      edit.execute({ path: p, old_string: 'AAA', new_string: 'aaa' }, seed()),
      edit.execute({ path: p, old_string: 'BBB', new_string: 'bbb' }, seed()),
    ]);

    const results = [r1, r2];
    const errs = results.filter((r) => r.isError);
    expect(errs.length).toBe(1);
    expect(errs[0].content).toContain('E_STALE');
    // Exactly one edit landed; the file is no longer the original and the loser's
    // change was NOT silently lost-updated over the winner's.
    const after = fs.readFileSync(p, 'utf8');
    expect(after).not.toBe(original);
    expect(after === 'aaa and BBB' || after === 'AAA and bbb').toBe(true);
  });
});

// ── create_artifact ──────────────────────────────────────────────────────
// Deep input validation lives in `chat_artifacts.test.ts`; here we pin the
// runner-side wiring: the gate, the cid+sink presence condition, the
// onArtifactCreated callback, and that backend rejections surface as isError.

async function buildCreateArtifactTool(opts: {
  cid?: string | null;
  onArtifactCreated?: (a: { id: string; title: string }) => void;
  agentId?: string;
  artifactInteractionSmoke?: (entryPath: string) => Promise<{
    ok: boolean;
    blockers: string[];
    warnings?: string[];
    controlsExercised?: number;
    observableEffects?: number;
    sdkByViewport?: Array<{ viewport: string; calls: Array<{ method: string; code: string }> }>;
  }>;
} = {}) {
  const localTools = await import('../../../../src/main/model/core-agent/local-tools');
  const tools = localTools.createLocalTools({
    userId: UID,
    ...(opts.cid === undefined ? { cid: CID } : opts.cid ? { cid: opts.cid } : {}),
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
    artifactInteractionSmoke: opts.artifactInteractionSmoke ?? (async () => ({
      ok: true,
      blockers: [],
      controlsExercised: 1,
      observableEffects: 1,
    })),
    ...(opts.onArtifactCreated ? { onArtifactCreated: opts.onArtifactCreated } : {}),
  });
  return tools.find((t) => t.name === 'create_artifact') || null;
}

const MIN_FILES = [{ path: 'index.html', content: '<!doctype html><h1>hi</h1>' }];

it('repairs a preview issue through the same application identity and exposes the committed revision', async () => {
  const events: Array<{ id: string; title: string; revision?: number }> = [];
  const tool = await buildCreateArtifactTool({ agentId: 'builder', onArtifactCreated: a => events.push(a),
    artifactInteractionSmoke: async () => ({ ok: events.length > 0, blockers: events.length ? [] : ['runtime fault'] }) });
  const first = await run(tool, { title: 'Chat', files: MIN_FILES });
  expect(first.content).toContain('preview reported issues');
  expect(first.content).toContain('artifact_id');
  const second = await run(tool, { artifact_id: events[0].id, files: [{ path: 'index.html', content: '<!doctype html><button>Corrected</button>' }] });
  expect(second.isError).toBeFalsy();
  expect(events).toEqual([{ id: events[0].id, title: 'Chat', revision: 1 }, { id: events[0].id, title: 'Chat', revision: 2 }]);
  expect(second.content).toContain('updated');
  expect(fs.readdirSync(path.join(tmpDir, UID, 'cloud/chat_artifacts', CID))).toEqual([events[0].id]);
});

it('reports a failed correction without publishing another app or deleting the previous version', async () => {
  const events: Array<{ id: string }> = [];
  const tool = await buildCreateArtifactTool({ agentId: 'builder', onArtifactCreated: a => events.push(a) });
  await run(tool, { files: MIN_FILES });
  const result = await run(tool, { artifact_id: events[0].id, files: [{ path: 'style.css', content: 'body{}' }] });
  expect(result.isError).toBe(true); expect(events).toHaveLength(1);
  expect(fs.readFileSync(path.join(tmpDir, UID, 'cloud/chat_artifacts', CID, events[0].id, 'index.html'), 'utf8')).toContain('<h1>hi</h1>');
});

describe('local-tools › create_artifact › availability', () => {
  it('is offered only when both cid and onArtifactCreated are present', async () => {
    expect(await buildCreateArtifactTool({ cid: CID, onArtifactCreated: () => {} })).toBeTruthy();
    // no sink → not offered (edit chats / ad-hoc runs)
    expect(await buildCreateArtifactTool({ cid: CID })).toBeNull();
    // no cid → not offered
    expect(await buildCreateArtifactTool({ cid: null, onArtifactCreated: () => {} })).toBeNull();
  });
});

describe('local-tools › create_artifact › permission mode', () => {
  it('allows artifacts in workspace_approval mode', async () => {
    await workspaceOnly();
    const tool = await buildCreateArtifactTool({ onArtifactCreated: () => {} });
    expect(tool).toBeTruthy();
    const r = await run(tool, { title: 'X', files: MIN_FILES });
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/do NOT paste/i);
    expect(r.content).toContain('preview completed');
    expect(r.content).toContain('not a full functional verification');
  });

  it('publishes a valid bundle with honest diagnostics even when preview checks find issues', async () => {
    await allFilesAuto();
    const created: unknown[] = [];
    let candidateDir = '';
    const tool = await buildCreateArtifactTool({
      onArtifactCreated: (a) => created.push(a),
      artifactInteractionSmoke: async (entryPath) => {
        candidateDir = path.dirname(entryPath);
        return {
          ok: false,
          blockers: [
            'interactive artifact smoke found no operable control to exercise',
            'desktop: 1 console/runtime error(s)',
            'download control produced no file',
            'keyboard traversal could not reach the primary action',
          ],
          controlsExercised: 0,
          observableEffects: 0,
        };
      },
    });
    const r = await run(tool, { title: 'Static app', files: MIN_FILES });

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('preview reported issues');
    expect(r.content).toContain('keyboard traversal could not reach the primary action');
    expect(created).toHaveLength(1);
    expect(candidateDir).toBeTruthy();
    expect(fs.existsSync(candidateDir)).toBe(true);
  });

  it.each(['E_PERMISSION', 'E_UNAVAILABLE', 'E_CANCELLED'])('delivers an app with factual %s SDK observations without requiring repair', async code => {
    const created: Array<{ id: string }> = [];
    const tool = await buildCreateArtifactTool({ onArtifactCreated: a => created.push(a),
      artifactInteractionSmoke: async () => ({ ok: true, blockers: [], controlsExercised: 1, observableEffects: 1,
        sdkByViewport: [{ viewport: 'mobile', calls: [{ method: 'data.query', code }, { method: 'data.query', code }] }] }) });
    const result = await run(tool, { title: 'Editable app', files: MIN_FILES });
    expect(result.isError).toBeFalsy();
    expect(created).toHaveLength(1);
    expect(result.content).toContain(`mobile data.query: ${code}`);
    expect(result.content.match(new RegExp(code, 'g'))).toHaveLength(1);
    expect(result.content).not.toContain('checks passed');
    expect(fs.existsSync(path.join(tmpDir, UID, 'cloud/chat_artifacts', CID, created[0].id, 'index.html'))).toBe(true);
  });

  it('retains unavailable remote resource diagnostics without forcing an offline rewrite', async () => {
    await allFilesAuto();
    const tool = await buildCreateArtifactTool({
      onArtifactCreated: () => {},
      artifactInteractionSmoke: async () => ({
        ok: false,
        blockers: [
          '6 images failed to load',
          '30 external or out-of-directory requests were blocked',
        ],
        controlsExercised: 1,
        observableEffects: 0,
      }),
    });
    const r = await run(tool, { title: 'Remote image app', files: MIN_FILES });

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('6 images failed to load');
    expect(r.content).not.toContain('Do not retry the same remote URLs');
  });
});

describe('local-tools › create_artifact › success + callback', () => {
  it('declares and persists an explicit cloud type without granting desktop interfaces', async () => {
    await allFilesAuto();
    const created: Array<{id:string}>=[];
    const tool=await buildCreateArtifactTool({onArtifactCreated:a=>created.push(a)});
    expect(tool.inputSchema.properties.appType.enum).toEqual(['local','web']);
    const result=await run(tool,{appType:'web',files:MIN_FILES});
    expect(result.isError).toBeFalsy();
    const meta=JSON.parse(fs.readFileSync(path.join(tmpDir,UID,'cloud/chat_artifacts',CID,created[0].id,'__orkas-meta.json'),'utf8'));
    expect(meta.appType).toBe('web');
    expect(result.content).not.toContain('orkasArtifact.send');
    expect(result.content).not.toContain('bridge.js');
  });
  it('preserves the application and reports unavailable preview without claiming verification', async () => {
    const created: unknown[]=[];
    const tool=await buildCreateArtifactTool({onArtifactCreated:a=>created.push(a),artifactInteractionSmoke:async()=>{throw new Error('fixture preview unavailable');}});
    const result=await run(tool,{title:'Retained',files:MIN_FILES});
    expect(result.isError).toBeFalsy();expect(created).toHaveLength(1);
    expect(result.content).toContain('Preview unavailable');
    expect(result.content).not.toContain('checks passed');
  });
  it('publishes an artifact with inconclusive effects and preserves the warning', async () => {
    await allFilesAuto();
    const created: unknown[] = [];
    const warning = 'functional behavior remains unverified';
    const tool = await buildCreateArtifactTool({
      onArtifactCreated: artifact => created.push(artifact),
      artifactInteractionSmoke: async () => ({ ok: true, blockers: [], warnings: [warning],
        controlsExercised: 1, observableEffects: 0 }),
    });
    const result = await run(tool, { title: 'Canvas app', files: MIN_FILES });
    expect(result.isError).toBeFalsy();
    expect(created).toHaveLength(1);
    expect(result.content).toContain('0 observable effect(s)');
    expect(result.content).toContain(warning);
  });

  it('writes the bundle, fires onArtifactCreated, and tells the model not to paste HTML', async () => {
    await allFilesAuto();
    const created: Array<{ id: string; title: string }> = [];
    const tool = await buildCreateArtifactTool({ agentId: 'helper', onArtifactCreated: (a) => created.push(a) });
    const r = await run(tool, { title: 'Tip calc', files: MIN_FILES });
    expect(r.isError).toBeFalsy();
    expect(created.length).toBe(1);
    expect(created[0].title).toBe('Tip calc');
    expect(created[0].id).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect(r.content).toMatch(/do NOT paste/i);
    const dir = path.join(tmpDir, UID, 'cloud', 'chat_artifacts', CID, created[0].id);
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf8')).toContain('<h1>hi</h1>');
    expect(JSON.parse(fs.readFileSync(path.join(dir, '__orkas-meta.json'), 'utf8')).agentId).toBe('helper');
  });
});

/**
 * 2026-08-26: the only mention of the frame contract was one optional-sounding
 * clause in the `files` parameter description ("Apps may load
 * `__orkas/bridge.js` for send and resize"). What the model reads back on
 * success described `submit` and nothing else, so three artifacts in a row were
 * authored as full-screen shells and shipped clipped into a 420px card.
 */
describe('local-tools › create_artifact › frame contract in the returned instructions', () => {
  it('states the box the artifact actually lands in', async () => {
    await allFilesAuto();
    const chatArtifacts = await import('../../../../src/main/features/chat_artifacts');
    const tool = await buildCreateArtifactTool({ onArtifactCreated: () => {} });
    const r = await run(tool, { title: 'Tip calc', files: MIN_FILES });

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`${chatArtifacts.ARTIFACT_FRAME.defaultHeight}px`);
    expect(r.content).toContain(`${chatArtifacts.ARTIFACT_FRAME.maxHeight}px`);
    expect(r.content).toContain(chatArtifacts.BRIDGE_RELPATH);
    // Naming the trap is the point; "lay it out at natural height" alone reads
    // as style advice.
    expect(r.content).toContain('100vh');
    expect(r.content).toMatch(/chat-embed/);
  });

  it('passes the non-blocking embed findings back to the author', async () => {
    await allFilesAuto();
    const tool = await buildCreateArtifactTool({
      onArtifactCreated: () => {},
      artifactInteractionSmoke: async () => ({
        ok: true,
        blockers: [],
        warnings: ['embed: content is 900px tall, so the 640px chat frame will scroll'],
        controlsExercised: 1,
        observableEffects: 1,
      }),
    });
    const r = await run(tool, { title: 'Tall', files: MIN_FILES });

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('Review:');
    expect(r.content).toContain('900px tall');
  });

  it('injects the auto-sizing bridge into the stored entry', async () => {
    await allFilesAuto();
    const chatArtifacts = await import('../../../../src/main/features/chat_artifacts');
    const created: Array<{ id: string; title: string }> = [];
    const tool = await buildCreateArtifactTool({ onArtifactCreated: (a) => created.push(a) });
    await run(tool, { title: 'Tip calc', files: MIN_FILES });

    const dir = path.join(tmpDir, UID, 'cloud', 'chat_artifacts', CID, created[0].id);
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'))
      .toContain(chatArtifacts.BRIDGE_RELPATH);
  });
});

describe('local-tools › create_artifact › backend rejection surfaces as isError', () => {
  it('missing index.html → isError, no callback', async () => {
    await allFilesAuto();
    const created: unknown[] = [];
    const tool = await buildCreateArtifactTool({ onArtifactCreated: (a) => created.push(a) });
    const r = await run(tool, { files: [{ path: 'main.html', content: 'x' }] });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/index\.html/);
    expect(created).toEqual([]);
  });
});

describe('local-tools › direct CLI › script progress scanner', () => {
  async function scannerModule() {
    return import('../../../../src/main/model/core-agent/local-tools');
  }

  it('parses progress JSONL lines, including across chunk boundaries', async () => {
    const { createScriptProgressScanner } = await scannerModule();
    const scanner = createScriptProgressScanner();
    const first = scanner.feed('{"type":"progress","source":"video_edit","op":"trim","status":"encoding"}\n{"type":"prog');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ source: 'video_edit', op: 'trim', status: 'encoding' });
    // Second half of the split line arrives in the next chunk.
    const second = scanner.feed('ress","source":"video_analyze","op":"transcribe","status":"heartbeat"}\n');
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ source: 'video_analyze', op: 'transcribe' });
  });

  it('ignores non-progress stderr content and look-alike lines', async () => {
    const { createScriptProgressScanner } = await scannerModule();
    const scanner = createScriptProgressScanner();
    const events = scanner.feed([
      'ffmpeg version 6.0 stderr noise',
      '{"ok":false,"code":"E_EDIT_FAILED","message":"boom"}',
      '{"type":"progressive","source":"look-alike"}',
      '{"type":"progress" broken json',
      '"type":"progress" not an object line',
      '{"type":"progress","source":"video_edit","status":"heartbeat"}',
      '',
    ].join('\n') + '\n');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'progress', source: 'video_edit' });
  });

  it('formats a readable one-liner and prefers an explicit message', async () => {
    const { formatScriptProgress } = await scannerModule();
    expect(formatScriptProgress({ message: 'rendering scene 2/4' })).toBe('rendering scene 2/4');
    const line = formatScriptProgress({ source: 'video_edit', op: 'trim', status: 'encoding', percent: 42.4, out_time_sec: 12.6 });
    expect(line).toContain('video_edit');
    expect(line).toContain('trim');
    expect(line).toContain('42%');
    expect(line).toContain('t=13s');
    expect(formatScriptProgress({})).toBe('script progress');
  });
});

// Two parallel agent turns in one conversation share the workspace cwd, and
// identical instructions make identical basenames likely. The wrapped tool
// must route probe+write through the per-path lock so neither delivery is
// silently clobbered (plain check-then-act loses one — the owning-boundary
// mutation control lives in test/main/util/uniquify-path.test.ts).
describe('local-tools › write_file › concurrent same-target writers', () => {
  it('two agents writing one basename both keep their delivery', async () => {
    await allFilesAuto();
    const { write: writeA, wsDir } = await buildWriteTool();
    const { write: writeB } = await buildWriteTool();
    const p = path.join(wsDir, 'deliverable.md');
    const [ra, rb] = await Promise.all([
      writeA.execute({ path: p, content: 'agent-A content' }, { workingDir: '.', signal: undefined, state: {} } as any),
      writeB.execute({ path: p, content: 'agent-B content' }, { workingDir: '.', signal: undefined, state: {} } as any),
    ]);
    expect(ra.isError).toBeFalsy();
    expect(rb.isError).toBeFalsy();
    const expected = [p, path.join(wsDir, 'deliverable-2.md')];
    for (const f of expected) expect(fs.existsSync(f)).toBe(true);
    expect(expected.map((f) => fs.readFileSync(f, 'utf8')).sort()).toEqual(
      ['agent-A content', 'agent-B content'],
    );
    expect([ra, rb].filter((r) => String(r.content).includes('<file-renamed>'))).toHaveLength(1);
  });
});

// The PDF writers render INSIDE the probe+write lock (the render is what
// materializes the file), and this restructure moved their scope-reject and
// render-failure paths into the locked closure. Wiring evidence with the
// render mocked: success carries the receipt, a failed render surfaces the
// error without a file, and two concurrent same-target renders suffix instead
// of clobbering (the real-render path stays covered by manual smoke — mock
// blind spot recorded).
describe('local-tools › markdown_to_pdf › locked probe+render wiring', () => {
  it('renders to the decided path, maps render failure to isError, and keeps concurrent deliveries apart', async () => {
    await allFilesAuto();
    vi.resetModules();
    vi.doMock('../../../../src/main/util/md-to-pdf', () => ({
      markdownToPdf: vi.fn(async (_md: string, outPath: string) => {
        fs.writeFileSync(outPath, `%PDF-fake:${path.basename(outPath)}`);
      }),
      htmlToPdf: vi.fn(async (html: string, outPath: string) => {
        if (html === '<h1>x</h1>') throw new Error('boom');
        fs.writeFileSync(outPath, '%PDF-html');
      }),
    }));
    try {
      // vi.resetModules dropped the module-level active user + permission
      // mode — re-establish both against the freshly loaded module graph.
      const users = await import('../../../../src/main/features/users');
      users.activateUser(UID);
      await allFilesAuto();
      const localTools = await import('../../../../src/main/model/core-agent/local-tools');
      const ws = await import('../../../../src/main/features/user_workspace');
      const wsDir = path.join(tmpDir, 'ws');
      fs.mkdirSync(wsDir, { recursive: true });
      const r = ws.setWorkspacePath(UID, wsDir);
      if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);
      const mkTools = () => localTools.createLocalTools({ userId: UID, cid: CID });
      const ctx = () => ({ workingDir: '.', signal: undefined, state: {} } as any);
      const pdfA = mkTools().find((t) => t.name === 'create_pdf')!;
      const pdfB = mkTools().find((t) => t.name === 'create_pdf')!;

      const customSize = { widthPt: 660, heightPt: 320 };
      const render = await import('../../../../src/main/util/md-to-pdf');
      for (const source_type of ['html', 'markdown']) {
        const file = path.join(wsDir, source_type + '-custom.pdf');
        const args = { path: file, source_type, content: 'Proof', customSize };
        for (const bad of [{ pageSize: 'A4' }, { landscape: true }, { customSize: { widthPt: 660 } },
          { customSize: { ...customSize, widthPt: 0 } }, { customSize: { ...customSize, heightPt: 14401 } },
          { customSize: { ...customSize, heightPt: NaN } }, { customSize: { ...customSize, width: 30 } }]) {
          const rejected = await pdfA.execute({ ...args, ...bad }, ctx());
          expect(rejected.content).toContain('E_BAD_INPUT');
          expect(fs.existsSync(file)).toBe(false);
        }
        expect((await pdfA.execute(args, ctx())).isError).toBeFalsy();
        expect(source_type === 'html' ? render.htmlToPdf : render.markdownToPdf)
          .toHaveBeenCalledWith('Proof', file, expect.objectContaining({ customSize }));
      }

      const target = path.join(wsDir, 'summary.pdf');
      const [ra, rb] = await Promise.all([
        pdfA.execute({ source_type: 'markdown', path: target, content: '# A' }, ctx()),
        pdfB.execute({ source_type: 'markdown', path: target, content: '# B' }, ctx()),
      ]);
      expect(ra.isError).toBeFalsy();
      expect(rb.isError).toBeFalsy();
      expect(fs.existsSync(target)).toBe(true);
      expect(fs.existsSync(path.join(wsDir, 'summary-2.pdf'))).toBe(true);
      expect([ra, rb].filter((res) => String(res.content).includes('<file-renamed>'))).toHaveLength(1);
      for (const [res, output] of [[ra, target], [rb, path.join(wsDir, 'summary-2.pdf')]] as const) {
        expect(res.observations?.fileChanges).toEqual([{ operation: 'create', sourcePath: output, beforeExists: false, afterExists: true, afterBytes: fs.statSync(output).size, binary: true, coverage: 'partial' }]);
      }
      const html = await pdfA.execute({ source_type: 'html', path: path.join(wsDir, 'html.pdf'), content: '<h1>ok</h1>' }, ctx());
      expect(html.observations?.fileChanges).toMatchObject([{ operation: 'create', sourcePath: path.join(wsDir, 'html.pdf'), afterBytes: 9 }]);

      // Failed render: the html branch's mock throws — the user gets an
      // actionable error result, not a crash, and no file appears.
      const failed = await pdfA.execute(
        { source_type: 'html', path: path.join(wsDir, 'broken.pdf'), content: '<h1>x</h1>' }, ctx(),
      );
      expect(failed.isError).toBe(true);
      expect(String(failed.content)).toContain('Error generating PDF');
      expect(fs.existsSync(path.join(wsDir, 'broken.pdf'))).toBe(false);
      expect(failed.observations?.fileChanges).toBeUndefined();
    } finally {
      vi.doUnmock('../../../../src/main/util/md-to-pdf');
      vi.resetModules();
    }
  });
});

describe('local-tools › JSON validity notice on native writes', () => {
  const notice = /<json-validity path="[^"]+" valid="false">The file as written is not valid JSON: [^<]+<\/json-validity>/;

  it('write_file states a broken .json file, keeps the write a success and leaves valid receipts unchanged', async () => {
    await allFilesAuto();
    const { write, wsDir } = await buildWriteTool();
    const ctx = { workingDir: wsDir, state: {} } as any;
    const broken = '{"customers":["Aster","Cedar"],"total":1800}}\n';
    const bad = await write.execute({ path: 'risk.json', content: broken }, ctx);
    expect(bad.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(wsDir, 'risk.json'), 'utf8')).toBe(broken);
    expect(bad.content).toMatch(notice);
    expect(bad.content).toContain('position 44'); // the 45th character, right after the 44-character object

    // A valid file, a BOM-prefixed one and other extensions carry no notice.
    for (const [file, content] of [['ok.json', '{"a":1}\n'], ['bom.json', '﻿{"a":1}'], ['rows.jsonl', '{"a":1}\n{"b":'],
      ['loose.json5', '{a:1,}'], ['notes.txt', '{"a":1}}']]) {
      const result = await write.execute({ path: file, content }, ctx);
      expect(result.isError, file).toBeFalsy();
      expect(result.content, file).not.toContain('json-validity');
    }
    // Extension case does not matter; an empty .json is not valid JSON either.
    expect((await write.execute({ path: 'UPPER.JSON', content: '{' }, ctx)).content).toMatch(notice);
    expect((await write.execute({ path: 'empty.json', content: '' }, ctx)).content).toMatch(notice);
    // Over the bound the file is not parsed.
    const large = `[${'1,'.repeat(1_100_000)}1]]`;
    expect((await write.execute({ path: 'large.json', content: large }, ctx)).content).not.toContain('json-validity');
  });

  it('write_file over its own earlier output reports a break, but not a file that already was not strict JSON', async () => {
    await allFilesAuto();
    // Files under an extra root count as this run's own, so they are overwritten in place.
    const ownRoot = path.join(tmpDir, 'ws');
    const { write, wsDir } = await buildWriteTool({ extraRoots: [ownRoot] });
    const ctx = { workingDir: wsDir, state: {} } as any;
    await write.execute({ path: 'own.json', content: '{"a":1}' }, ctx);
    expect((await write.execute({ path: 'own.json', content: '{"a":1}}' }, ctx)).content).toMatch(notice);
    await write.execute({ path: 'tsconfig.json', content: '{\n  // comments are JSONC\n  "strict": true\n}\n' }, ctx);
    const again = await write.execute({ path: 'tsconfig.json', content: '{\n  // still JSONC\n  "strict": false\n}\n' }, ctx);
    expect(again.isError).toBeFalsy();
    expect(again.content).not.toContain('json-validity');
  });

  it('edit_file reports an edit that breaks a valid .json file and stays silent for JSONC or valid results', async () => {
    await allFilesAuto();
    const { edit, wsDir } = await buildEditTool();
    const data = path.join(wsDir, 'risk.json');
    fs.writeFileSync(data, '{"customers":["Aster"],"total":1200}\n');
    const broke = await run(edit, { path: data, old_string: '1200}', new_string: '1200}}' });
    expect(broke.isError).toBeFalsy();
    expect(broke.content).toContain('edited="1"');
    expect(broke.content).toMatch(notice);

    fs.writeFileSync(data, '{"customers":["Aster"],"total":1200}\n');
    const fine = await run(edit, { path: data, old_string: '1200', new_string: '1500' });
    expect(fine.content).not.toContain('json-validity');

    const jsonc = path.join(wsDir, 'settings.json');
    fs.writeFileSync(jsonc, '{\n  // editor\n  "tabSize": 2,\n}\n');
    const unchangedKind = await run(edit, { path: jsonc, old_string: '"tabSize": 2', new_string: '"tabSize": 4' });
    expect(unchangedKind.isError).toBeFalsy();
    expect(unchangedKind.content).not.toContain('json-validity');
  });

  it('apply_patch marks only the .json files it leaves invalid', async () => {
    await allFilesAuto();
    const { applyPatch, wsDir } = await buildPatchTool();
    const good = path.join(wsDir, 'summary.json');
    const bad = path.join(wsDir, 'risk.json');
    const result = await applyPatch.execute({
      patch: ['*** Begin Patch', `*** Add File: ${good}`, '+{"customer_count":2}', `*** Add File: ${bad}`, '+{"total":1800}}', '*** End Patch'].join('\n'),
    }, { workingDir: wsDir, state: {} } as any);
    expect(result.isError).toBeFalsy();
    const files = JSON.parse(result.content).files;
    expect(files.find((file: any) => file.path === good).json_invalid).toBeUndefined();
    expect(files.find((file: any) => file.path === bad).json_invalid).toMatch(/^The file as written is not valid JSON: /);
  });

  it('append_file builds a file in chunks, so an unfinished .json carries no notice', async () => {
    await allFilesAuto();
    const { write, wsDir } = await buildWriteTool();
    const localTools = await import('../../../../src/main/model/core-agent/local-tools');
    const append = localTools.createLocalTools({ userId: UID, cid: CID }).find((t) => t.name === 'append_file')!;
    const ctx = { workingDir: wsDir, state: {} } as any;
    const first = await write.execute({ path: 'chunks.json', content: '{"rows":[' }, ctx);
    expect(first.content).toMatch(notice);
    const revision = /revision="([^"]+)"/.exec(first.content)![1];
    const next = await append.execute({ path: 'chunks.json', content: '1,2', base_revision: revision }, ctx);
    expect(next.isError, next.content).toBeFalsy();
    expect(next.content).not.toContain('json-validity');
  });
});
