import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import { pathToFileURL } from 'node:url';
import type { BackendRunOptions, LocalEvent } from '../../../../src/main/features/local_agents/backends/base';

// Mocks must be declared at top-level for vi to hoist them. The
// registry mock keeps real exports but swaps dispatch resolution; the claude
// backend is fully replaced by a controllable stub.
const mockDetect = vi.fn<[string], Promise<any>>();
const mockCliFallback = vi.fn<[any], any>();
const mockCliFailure = vi.fn();
const mockCliSuccess = vi.fn();
const suspensionClock = vi.hoisted(() => ({ suspended: 0, unavailable: false }));
vi.mock('../../../../src/main/util/system-activity', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/util/system-activity')>(),
  getAgentIdleClock: async () => () => Date.now() - (suspensionClock.unavailable ? 0 : suspensionClock.suspended),
}));
vi.mock('../../../../src/main/features/local_agents/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/local_agents/registry')>();
  return {
    ...actual,
    resolveCliForDispatch: (type: string) => mockDetect(type),
    cachedCliFallbackCandidate: (entry: any) => mockCliFallback(entry),
    noteCliCandidateFailure: (entry: any) => mockCliFailure(entry),
    noteCliCandidateSuccess: (entry: any) => mockCliSuccess(entry),
  };
});

const runnerConnectorMock = vi.hoisted(() => ({
  resolveVisibleConnectors: vi.fn(async () => [] as any[]),
}));
vi.mock('../../../../src/main/features/connectors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/connectors')>();
  return {
    ...actual,
    resolveVisibleConnectors: runnerConnectorMock.resolveVisibleConnectors,
  };
});

const remoteMediaDownloadMock = vi.hoisted(() => ({
  download: vi.fn(),
}));
vi.mock('../../../../src/main/util/proxy-dispatcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/util/proxy-dispatcher')>();
  return {
    ...actual,
    downloadBinaryWithProxyPolicy: (...args: any[]) => remoteMediaDownloadMock.download(...args),
  };
});

let mockBackendImpl: ((opts: any) => Promise<void>) | null = null;
vi.mock('../../../../src/main/features/local_agents/backends/claude', () => ({
  claudeBackend: {
    run: (opts: any) => (mockBackendImpl ? mockBackendImpl(opts) : Promise.resolve()),
  },
}));

let mockOpenclawBackendImpl: ((opts: any) => Promise<void>) | null = null;
vi.mock('../../../../src/main/features/local_agents/backends/openclaw', () => ({
  openclawBackend: {
    run: (opts: any) => (mockOpenclawBackendImpl ? mockOpenclawBackendImpl(opts) : Promise.resolve()),
  },
}));

let mockCodexBackendImpl: ((opts: any) => Promise<void>) | null = null;
vi.mock('../../../../src/main/features/local_agents/backends/codex', () => ({
  codexBackend: {
    run: (opts: any) => (mockCodexBackendImpl ? mockCodexBackendImpl(opts) : Promise.resolve()),
  },
}));

let mockOpencodeBackendImpl: ((opts: any) => Promise<void>) | null = null;
vi.mock('../../../../src/main/features/local_agents/backends/opencode', () => ({
  opencodeBackend: {
    run: (opts: any) => (mockOpencodeBackendImpl ? mockOpencodeBackendImpl(opts) : Promise.resolve()),
  },
}));

let mockHermesBackendImpl: ((opts: any) => Promise<void>) | null = null;
vi.mock('../../../../src/main/features/local_agents/backends/hermes', () => ({
  hermesBackend: {
    run: (opts: any) => (mockHermesBackendImpl ? mockHermesBackendImpl(opts) : Promise.resolve()),
  },
}));

let tmpDir: string;
let prevWs: string | undefined;
let restoreCapabilities: (() => void) | undefined;
const TEST_UID = 'u1';
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6nKsAAAAASUVORK5CYII=';
const MP4_FTYP = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

beforeEach(async () => {
  suspensionClock.suspended = 0;
  suspensionClock.unavailable = false;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-runner-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
  // These backend tests use synthetic executable paths. Supply a successful
  // OpenCode help probe unless the scenario explicitly injects its failure.
  const capabilities = await import('../../../../src/main/features/local_agents/runtime_options');
  const originalFlags = capabilities.getLocalCliSupportedFlags;
  const capabilitySpy = vi.spyOn(capabilities, 'getLocalCliSupportedFlags').mockImplementation((entry, cwd, args) => (
    entry.type === 'opencode' ? Promise.resolve(['--dir', '--model', '--variant']) : originalFlags(entry, cwd, args)
  ));
  restoreCapabilities = () => capabilitySpy.mockRestore();
  mockDetect.mockReset();
  mockCliFallback.mockReset();
  mockCliFallback.mockReturnValue(null);
  mockCliFailure.mockReset();
  mockCliSuccess.mockReset();
  runnerConnectorMock.resolveVisibleConnectors.mockReset();
  runnerConnectorMock.resolveVisibleConnectors.mockResolvedValue([]);
  remoteMediaDownloadMock.download.mockReset();
  remoteMediaDownloadMock.download.mockRejectedValue(new Error('remote media unavailable in this test'));
  mockBackendImpl = null;
  mockOpenclawBackendImpl = null;
  mockCodexBackendImpl = null;
  mockOpencodeBackendImpl = null;
  mockHermesBackendImpl = null;
});

afterEach(async () => {
  restoreCapabilities?.();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadRunner() {
  return import('../../../../src/main/features/local_agents/runner');
}

async function callRunnerBridge(
  bridge: { server: { env: Record<string, string> } },
  method: string,
  params: Record<string, unknown>,
): Promise<any> {
  const envFile = bridge.server.env.ORKAS_BRIDGE_ENV_FILE;
  const secret = JSON.parse(fs.readFileSync(envFile, 'utf8'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(secret.ORKAS_BRIDGE_SOCKET);
    socket.setEncoding('utf8');
    let buf = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('bridge test RPC timed out'));
    }, 4000);
    socket.on('connect', () => socket.write(`${JSON.stringify({
      id: 1,
      token: secret.ORKAS_BRIDGE_TOKEN,
      method,
      params,
    })}\n`));
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(JSON.parse(buf.slice(0, idx)));
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('local_agents/runner', () => {
  it('rejects Gemini CLI argument overrides before probing or starting a session', async () => {
    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID, cid: 'gemini-override', agentId: 'agent-x', currentMessageId: 'turn', cli: 'gemini',
      customArgs: ['--yolo'], prompt: 'Inspect the project', cwd: tmpDir,
      signal: new AbortController().signal, onEvent: () => {},
    });
    expect(result).toMatchObject({ status: 'failed', cliError: 'parameter_unsupported', executionNotStarted: true });
    expect(result.error).toContain('Gemini CLI');
    expect(mockDetect).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'] as const)('runs %s without an Orkas-owned canvas companion', async cli => {
      mockDetect.mockResolvedValue({ type: cli, available: true, path: '/fake/' + cli, version: '2.1.296' });
      const backend = async (opts: any) => {
        expect(opts).not.toHaveProperty('canvasClientPath');
        opts.onEvent({ type: 'done', status: 'completed', output: 'Ready' });
      };
      mockBackendImpl = mockCodexBackendImpl = backend;
      const runner = await loadRunner();
      const result = await runner.run({ uid: TEST_UID, cid: 'canvas-original', agentId: 'canvas-agent', cli,
        prompt: 'Make a video', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
      expect(result.status).toBe('completed');
    });

  it.each(['claude', 'codex'] as const)('saves a native %s reply through the conversation owner before returning it to the CLI', async cli => {
    mockDetect.mockResolvedValue({ type: cli, available: true, path: '/fake/' + cli, version: cli === 'claude' ? '2.1.296' : '0.156.1' });
    const inputs = await import('../../../../src/main/features/local_agents/cli_user_input');
    const saveUserInput = vi.fn(async (_text: string, _id: string) => {});
    let reply!: Promise<any>;
    inputs._setBroadcastForTest((channel, payload: any) => {
      if (channel === 'local-agent:user-input') reply = inputs.respond(payload.request_id, TEST_UID, { scope: ['Current'] });
    });
    const backend = async (opts: any) => {
      const answer = await opts.requestUserInput({ questions: [{ id: 'scope', question: 'Which scope?' }] });
      expect(saveUserInput).toHaveBeenCalledExactlyOnceWith('Which scope?\nCurrent', expect.any(String));
      expect(answer).toEqual({ cancelled: false, answers: { scope: ['Current'] } });
      opts.onEvent({ type: 'done', status: 'completed', output: 'Continued.' });
    };
    if (cli === 'claude') mockBackendImpl = backend;
    else mockCodexBackendImpl = backend;
    try {
      const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'question-chat', agentId: 'a',
        currentMessageId: 'request', cli, prompt: 'Inspect.', cwd: tmpDir,
        signal: new AbortController().signal, onEvent: () => {}, saveUserInput });
      expect(result.status).toBe('completed');
      expect(await reply).toEqual({ handled: true, cancelled: false });
    } finally { inputs._resetForTest(); }
  });

  it.each([false, true])('wires OS-aware idle time into the CLI, retaining wall time if monitoring is unavailable: %s', async unavailable => {
    suspensionClock.unavailable = unavailable;
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    let now = Date.now();
    const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let backendCalls = 0;
    mockBackendImpl = async opts => {
      backendCalls++;
      opts.onActivity();
      now += 20 * 60_000;
      expect(now - opts.lastEventAt()).toBe(1_200_000);
      now += 60 * 60_000;
      suspensionClock.suspended += 60 * 60_000;
      expect(now - opts.lastEventAt()).toBe(unavailable ? 4_800_000 : 1_200_000);
      opts.onActivity();
      expect(now - opts.lastEventAt()).toBe(0);
      opts.onEvent({ type: 'done', status: 'completed', output: 'done' });
    };
    try {
      const result = await (await loadRunner()).run({
        uid: TEST_UID, cid: 'c-suspend', agentId: 'a', cli: 'claude', prompt: 'work', cwd: tmpDir,
        signal: new AbortController().signal, onEvent: () => {},
      });
      expect(result.status).toBe('completed');
      expect(backendCalls).toBe(1);
    } finally { date.mockRestore(); }
  });

  it('advertises only granted bridge categories and directs Commander-only work to handoff', async () => {
    const runner = await loadRunner();
    const restricted = runner.buildBridgeSystemPrompt([
      'skills.read', 'skills.run', 'kb.read', 'chat.read', 'memory.agent', 'commander.handoff',
    ]);
    expect(restricted).toContain('cross_session_memory');
    expect(restricted).toContain('writable scopes are bound by the host');
    expect(restricted).toContain('user/shared global memory is read-only');
    // The MCP tool description owns the write rule; the prompt keeps the pointer only.
    expect(restricted).not.toContain('Decide from meaning');
    expect(restricted).not.toContain('stable, reusable information');
    expect(restricted).not.toContain('save only compact facts');
    // A CLI also loads its own native memory: project memory takes only
    // project decisions, judgments and stable facts, the CLI's working lessons
    // stay native, and Orkas wins conflicts without disabling the native store.
    const precedence = 'Project memory is shared by everyone in the project: save there only decisions, judgments and stable facts about the project; '
      + "keep your own working lessons (debugging and troubleshooting steps, environment quirks, task progress, commit status) in this CLI's native memory. "
      + 'When native memory conflicts with Orkas memory or project context, follow Orkas.';
    expect(restricted).toContain(precedence);
    expect(restricted.indexOf(precedence)).toBeGreaterThan(restricted.indexOf('user/shared global memory is read-only'));
    expect(runner.buildBridgeSystemPrompt(['skills.read', 'chat.read', 'commander.handoff'])).not.toContain('native memory');
    expect(restricted).toContain('orkas_handoff_to_commander');
    expect(restricted).toContain('Authorized workspace edits, including Agent/Skill source files and documentation, remain your work.');
    expect(restricted).toContain('complete the supported workspace work before handing off the remaining app operations');
    expect(restricted).toContain('Agent or Skill changes through Orkas app resource management');
    expect(restricted).not.toContain('Orkas Agent or Skill mutation');
    expect(restricted).toContain('Do not emit Commander-only <agent>');
    expect(restricted).not.toContain('Orkas automation CRUD');
    expect(restricted).not.toContain('orkas_list_connector_tools');

    const connectorGranted = runner.buildBridgeSystemPrompt(['connectors', 'commander.handoff']);
    expect(connectorGranted).toContain('ordinary Orkas group-chat Agent');
    expect(connectorGranted).toContain('orkas_call_connector_tool');

    const openOnly = runner.buildBridgeSystemPrompt(['skills.read', 'skills.run']);
    expect(openOnly).toContain('orkas_run_skill');
    expect(openOnly).not.toContain('cross_session_memory');
    expect(openOnly).not.toContain('orkas_handoff_to_commander');
    expect(openOnly).not.toContain('For mixed requests');
    expect(openOnly).not.toContain('<auto-task>');
  });

  it('builds local agent log context without raw prompts, args, resume ids, or paths', async () => {
    const runner = await loadRunner();
    const ctx = runner.localAgentRunContextForLog({
      uid: 'user-secret-123456789',
      cid: 'conversation-private-abcdef',
      agentId: 'agent-private-abcdef',
      projectId: 'project-private-abcdef',
      cli: 'claude',
      customArgs: ['--token', 'super-secret-token'],
      resumeSessionId: 'resume-private-session-id',
      prompt: 'private prompt body',
      systemPrompt: 'private durable instructions',
      resumeFallbackPrompt: 'private recovered transcript',
      reuseSessionInstructions: true,
      cwd: '/Users/test/Secret Workspace',
      runId: 'abcdef123456',
      cliAvailable: true,
      cliVersion: '2.0.0',
      bridgeSupported: true,
      timeoutMs: 1000,
      idleKillMs: 500,
      idleMs: 100,
    });

    expect(ctx.prompt_chars).toBe('private prompt body'.length);
    expect(ctx.system_prompt_chars).toBe('private durable instructions'.length);
    expect(ctx.resume_fallback_chars).toBe('private recovered transcript'.length);
    expect(ctx.reuse_session_instructions).toBe(true);
    expect(ctx.custom_arg_count).toBe(2);
    expect(ctx.has_resume_session).toBe(true);
    expect(ctx.has_cwd).toBe(true);
    const serialized = JSON.stringify(ctx);
    expect(serialized).not.toContain('private prompt body');
    expect(serialized).not.toContain('private durable instructions');
    expect(serialized).not.toContain('private recovered transcript');
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).not.toContain('resume-private-session-id');
    expect(serialized).not.toContain('/Users/test');
    expect(serialized).not.toContain('Secret Workspace');
    expect(serialized).not.toContain('conversation-private');
    expect(serialized).not.toContain('agent-private');
  });

  it('summarizes local agent events without raw stdout, stderr, tool output, or file paths', async () => {
    const runner = await loadRunner();
    const stats = runner.createLocalAgentRunLogDiagnostics(1000);

    runner.recordLocalAgentEventForLog(stats, {
      type: 'process-info',
      pid: 42,
      cwd: '/Users/test/Secret Workspace',
      cmd: 'claude',
      args: ['--api-key', 'super-secret-token'],
    }, 1010);
    runner.recordLocalAgentEventForLog(stats, { type: 'text-delta', text: 'private answer text' }, 1100);
    runner.recordLocalAgentEventForLog(stats, { type: 'thinking', text: 'private chain text' }, 1110);
    runner.recordLocalAgentEventForLog(stats, { type: 'stderr-line', line: 'stderr with private path /Users/test/x' }, 1120);
    runner.recordLocalAgentEventForLog(stats, { type: 'raw-line', line: 'raw private protocol body' }, 1130);
    runner.recordLocalAgentEventForLog(stats, {
      type: 'tool-event',
      tool: 'bash',
      callId: 'local-secret-123456',
      phase: 'use',
      input: { command: 'cat /Users/test/private.txt' },
    }, 1140);
    runner.recordLocalAgentEventForLog(stats, {
      type: 'tool-event',
      tool: 'bash',
      callId: 'local-secret-123456',
      phase: 'result',
      isError: true,
      output: 'private tool output',
      outputPath: '/Users/test/private-output.txt',
    }, 1150);
    runner.recordLocalAgentEventForLog(stats, {
      type: 'tool-event',
      tool: 'read_file',
      callId: 'local-secret-abcdef',
      phase: 'use',
      input: { path: '/Users/test/other.txt' },
    }, 1155);
    runner.recordLocalAgentEventForLog(stats, {
      type: 'tool-event',
      tool: 'read_file',
      callId: 'local-secret-abcdef',
      phase: 'result',
      output: 'second private tool output',
    }, 1158);
    runner.recordLocalAgentEventForLog(stats, {
      type: 'permission-request',
      tool: 'bash',
      input: { command: 'rm private.txt' },
      autoDecided: 'deny',
    }, 1160);
    runner.recordLocalAgentEventForLog(stats, {
      type: 'file-change',
      paths: ['/Users/test/private.txt', '/Users/test/other.txt'],
    }, 1170);
    runner.recordLocalAgentEventForLog(stats, { type: 'status', status: 'usage', usage: { input: 5, output: 7, secretText: 'nope' } }, 1180);
    runner.recordLocalAgentEventForLog(stats, { type: 'done', status: 'completed', output: 'private final', usage: { input: 5, output: 8 }, exitCode: 0, protocolRecordCount: 2, protocolErrorSeen: false }, 1200);

    const summary = runner.summarizeLocalAgentRunForLog(stats, 1300);
    expect(summary.eventCount).toBe(13);
    expect(summary.textDeltaChars).toBe('private answer text'.length);
    expect(summary.stderrLines).toBe(1);
    expect(summary.rawLines).toBe(1);
    expect(summary.toolEvents).toBe(4);
    expect(summary.toolResultEvents).toBe(2);
    expect(summary.spilledToolResults).toBe(1);
    expect(summary.fileChangePathCount).toBe(2);
    expect(summary.permissionAutoDeny).toBe(1);
    expect(summary.usage).toMatchObject({ input: 5, output: 8 });
    expect(summary).toMatchObject({ exitCode: 0, protocolRecordCount: 2, protocolErrorSeen: false });
    expect(summary.toolTimeline).toEqual([
      '#1 +140ms bash use call=loca...3456',
      `#2 +150ms bash result call=loca...3456 error=true output_chars=${'private tool output'.length} spilled=true`,
      '#3 +155ms read_file use call=loca...cdef',
      `#4 +158ms read_file result call=loca...cdef output_chars=${'second private tool output'.length} spilled=false`,
    ]);
    expect(summary.toolTimelineTruncated).toBe(0);
    expect(summary.eventTimeline).toEqual([
      '#1 +10ms process_info pid=42',
      `#2 +100ms text_delta chars=${'private answer text'.length}`,
      `#3 +110ms thinking chars=${'private chain text'.length}`,
      `#4 +120ms stderr_line chars=${'stderr with private path /Users/test/x'.length}`,
      `#5 +130ms raw_line chars=${'raw private protocol body'.length}`,
      '#6 +140ms tool_event tool=bash phase=use',
      '#7 +150ms tool_event tool=bash phase=result',
      '#8 +155ms tool_event tool=read_file phase=use',
      '#9 +158ms tool_event tool=read_file phase=result',
      '#10 +160ms permission_request tool=bash auto=deny',
      '#11 +170ms file_change paths=2',
      '#12 +180ms status status=usage',
      '#13 +200ms done status=completed error=false',
    ]);
    expect(summary.eventTimelineTruncated).toBe(0);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('private answer text');
    expect(serialized).not.toContain('private chain text');
    expect(serialized).not.toContain('stderr with private path');
    expect(serialized).not.toContain('raw private protocol body');
    expect(serialized).not.toContain('cat /Users');
    expect(serialized).not.toContain('private tool output');
    expect(serialized).not.toContain('second private tool output');
    expect(serialized).not.toContain('private final');
    expect(serialized).not.toContain('/Users/test');
    expect(serialized).not.toContain('secretText');
    expect(serialized).not.toContain('local-secret-123456');
    expect(serialized).not.toContain('local-secret-abcdef');
  });

  it('redacts Hermes tool-title paths in diagnostic dictionary keys as well as timeline values', async () => {
    const runner = await loadRunner();
    const stats = runner.createLocalAgentRunLogDiagnostics();
    for (const phase of ['use', 'result']) runner.recordLocalAgentEventForLog(stats, {
      type: 'tool-event', tool: 'read: /Users/test/private-project/secret.txt', phase,
    });
    const summary = runner.summarizeLocalAgentRunForLog(stats);
    expect(JSON.stringify(summary)).not.toContain('/Users/test');
    expect(JSON.stringify(summary)).not.toContain('private-project');
    expect(summary.toolEvents).toBe(2);
    expect(Object.values(summary.toolCounts as object)).toEqual([{ use: 1, result: 1, other: 0 }]);
  });

  it('emits missing_cli when registry reports unavailable', async () => {
    mockDetect.mockResolvedValue({
      type: 'claude', available: false, path: null, version: null,
      error: 'not_found', errorDetail: 'no claude on PATH',
    });
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'hi', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    expect(result.status).toBe('missing_cli');
    const done = events.find(e => e.type === 'done');
    expect(done?.status).toBe('missing_cli');
    expect(done?.error).toMatch(/no claude on PATH/);
    expect(done?.cliError).toBe('not_found');
    expect(result.cliError).toBe('not_found');
    expect(result.runId).toBe(''); // no persistence for missing
  });

  it('preserves recognition details when the CLI exists but its version cannot be read', async () => {
    mockDetect.mockResolvedValue({
      type: 'claude', available: false, path: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd', version: null,
      error: 'version_unknown', errorDetail: 'version output could not be parsed',
    });
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'hi', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    expect(result).toMatchObject({
      status: 'missing_cli',
      cliError: 'version_unknown',
      cliPath: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd',
    });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      cliError: 'version_unknown',
      cliPath: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd',
    });
  });

  it('preserves a distinct version timeout when the installed CLI probe exceeds its deadline', async () => {
    mockDetect.mockResolvedValue({
      type: 'claude', available: false, path: '/usr/local/bin/claude', version: null,
      error: 'version_timeout', errorDetail: 'version probe timed out',
    });
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'hi', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    expect(result).toMatchObject({
      status: 'missing_cli',
      cliError: 'version_timeout',
      cliPath: '/usr/local/bin/claude',
    });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      cliError: 'version_timeout',
      cliPath: '/usr/local/bin/claude',
    });
  });

  it('persists prompt + events.jsonl + meta.json on a completed run', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'process-info', pid: 42, cwd: '/x', cmd: 'claude', args: [] });
      onEvent({ type: 'text-delta', text: 'hello ' });
      onEvent({ type: 'text-delta', text: 'world' });
      onEvent({ type: 'done', status: 'completed', output: 'hello world', durationMs: 12 });
    };
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'agent-x', currentMessageId: 'persisted-user-trigger',
      cli: 'claude', prompt: 'do work', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    expect(result.status).toBe('completed');
    expect(result.output).toBe('hello world');
    expect(result.runId).toMatch(/^[0-9a-f]{12}$/);

    const dir = path.join(tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId);
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8')).toBe('do work');
    const eventLines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
    expect(eventLines.length).toBe(4);
    expect(JSON.parse(eventLines[0]).type).toBe('process-info');
    expect(JSON.parse(eventLines[3]).type).toBe('done');
    expect(fs.readFileSync(path.join(dir, 'output.txt'), 'utf8')).toBe('hello world');
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    expect(meta.status).toBe('completed');
    expect(meta.currentMessageId).toBe('persisted-user-trigger');
    expect(meta.cli).toBe('claude');
    expect(meta.cliPath).toBe('/fake/claude');
    expect(meta).not.toHaveProperty('model');
    expect(meta.endedAt).toBeTruthy();
  });

  it.each([
    [false, 'completed'], [true, 'completed'], [false, 'failed'], [true, 'failed'],
  ] as const)('recovers a Codex bootstrap timeout once with the same binary (resumed=%s, recovery=%s)', async (resumed, recoveryStatus) => {
    const bin = path.join(tmpDir, 'codex');
    fs.writeFileSync(bin, 'fixture');
    const entry = { type: 'codex', available: true, path: bin, version: '0.160.0' };
    mockDetect.mockResolvedValue(entry);
    // A recovery failure must end this task even when another binary exists.
    mockCliFallback.mockImplementation(current => current.path === bin
      ? { ...entry, path: path.join(tmpDir, 'other-codex') } : null);
    const attempts: any[] = [];
    const deadlineAt = Date.now() + 10_000;
    mockCodexBackendImpl = async opts => {
      attempts.push(opts);
      if (attempts.length === 1 || recoveryStatus === 'failed') {
        opts.onEvent({ type: 'done', status: 'failed', failureKind: 'cli_protocol',
          bootstrapTimeout: true, timeoutKind: 'session_start', retrySafe: true, error: 'fixture bootstrap timeout' });
      } else {
        opts.onEvent({ type: 'done', status: 'completed', output: 'task delivered', sessionId: 'replacement-thread' });
      }
    };
    const previous = process.env.ORKAS_BRIDGE_DISABLED;
    process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const events: any[] = [];
      const result = await (await loadRunner()).run({
        uid: TEST_UID, cid: 'bootstrap', agentId: 'codex', cli: 'codex', cwd: tmpDir,
        prompt: resumed ? 'current delta' : 'context and task',
        ...(resumed ? { resumeSessionId: 'old-thread', resumeFallbackPrompt: 'bounded history and task', reuseSessionInstructions: true } : {}),
        systemPrompt: 'durable instructions', permissionPolicy: 'ask', modelOverride: 'chosen-model', thinkingLevel: 'high',
        deadlineAt, signal: new AbortController().signal, onEvent: event => events.push(event),
      });
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toMatchObject({ binPath: bin, deadlineAt, systemPrompt: 'durable instructions',
        permissionPolicy: 'ask', modelOverride: 'chosen-model', thinkingLevel: 'high',
        prompt: resumed ? 'current delta' : 'context and task' });
      expect(attempts[1].reuseSessionInstructions === true).toBe(resumed);
      expect(attempts[1].resumeSessionId).toBe(resumed ? 'old-thread' : undefined);
      expect(mockCliFallback).not.toHaveBeenCalled();
      expect(mockCliFailure).not.toHaveBeenCalled();
      expect(events.filter(event => event.type === 'done')).toEqual([
        expect.objectContaining({ status: recoveryStatus }),
      ]);
      expect(events).toContainEqual(expect.objectContaining({ type: 'status', status: 'retrying', reason: 'cli-bootstrap-timeout', attempt: 1, maxRetries: 1 }));
      const meta = JSON.parse(fs.readFileSync(path.join(tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'meta.json'), 'utf8'));
      expect(meta.status).toBe(recoveryStatus);
      if (recoveryStatus === 'completed') {
        expect(result).toMatchObject({ output: 'task delivered' });
        expect(events.find(event => event.type === 'done').sessionId).toBe('replacement-thread');
        expect(meta.sessionId).toBe('replacement-thread');
      }
    } finally {
      if (previous === undefined) delete process.env.ORKAS_BRIDGE_DISABLED;
      else process.env.ORKAS_BRIDGE_DISABLED = previous;
    }
  });

  it.each(['submitted', 'missing-context', 'cancelled', 'deadline', 'non-timeout', 'non-codex', 'tool-completed',
    'checkpoint-timeout', 'checkpoint-protocol-error'])('does not restart Codex on %s without a safe recovery boundary', async boundary => {
    const bin = path.join(tmpDir, 'codex'); fs.writeFileSync(bin, 'fixture');
    const cli = boundary === 'non-codex' ? 'claude' : 'codex';
    const requireResumeSession = boundary.startsWith('checkpoint-');
    mockDetect.mockResolvedValue({ type: cli, available: true, path: bin, version: cli === 'codex' ? '0.160.0' : '2.1.0' });
    if (boundary === 'missing-context' || boundary === 'tool-completed' || requireResumeSession) {
      mockCliFallback.mockImplementation(current => current.path === bin
        ? { type: cli, available: true, path: path.join(tmpDir, 'other-codex'), version: '0.159.3' } : null);
    }
    const controller = new AbortController();
    let now = Date.now();
    const deadlineAt = now + 10_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const backend = vi.fn(async opts => {
      if (boundary === 'tool-completed') {
        opts.onEvent({ type: 'tool-event', phase: 'use', callId: 'effect', tool: 'exec_command' });
        opts.onEvent({ type: 'tool-event', phase: 'result', callId: 'effect', tool: 'exec_command', output: 'done' });
      }
      if (boundary === 'cancelled') controller.abort();
      if (boundary === 'deadline') now = deadlineAt;
      opts.onEvent({ type: 'done', status: 'failed', failureKind: 'cli_protocol',
        bootstrapTimeout: !['non-timeout', 'checkpoint-protocol-error'].includes(boundary), retrySafe: boundary !== 'submitted',
        ...(boundary === 'submitted' ? { timeoutKind: 'request_ack' } : {}) });
    });
    mockCodexBackendImpl = backend;
    mockBackendImpl = backend;
    const previous = process.env.ORKAS_BRIDGE_DISABLED; process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'bootstrap-boundary', agentId: 'a',
        cli, cwd: tmpDir, prompt: 'current delta', resumeSessionId: 'old-thread', requireResumeSession,
        ...(boundary === 'missing-context' ? {} : { resumeFallbackPrompt: 'bounded history and task' }),
        deadlineAt, signal: controller.signal, onEvent: () => {} });
      expect(backend).toHaveBeenCalledOnce();
      if (requireResumeSession) expect(backend).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: 'old-thread', requireResumeSession: true }));
      expect(result.status).toBe('failed');
      if (boundary === 'submitted') {
        expect(result.timeoutKind).toBe('request_ack');
        expect(result.executionNotStarted).toBeUndefined();
        expect(mockCliFailure).not.toHaveBeenCalled();
      }
    } finally {
      clock.mockRestore();
      if (previous === undefined) delete process.env.ORKAS_BRIDGE_DISABLED;
      else process.env.ORKAS_BRIDGE_DISABLED = previous;
    }
  });

  it('retries a pre-turn CLI protocol failure with the cached fallback only once', async () => {
    const firstBin = path.join(tmpDir, 'codex-alpha');
    const fallbackBin = path.join(tmpDir, 'codex-stable');
    fs.writeFileSync(firstBin, 'first');
    fs.writeFileSync(fallbackBin, 'fallback');
    const firstEntry = {
      type: 'codex', available: true, path: firstBin, version: '0.151.0',
      fullVersion: '0.151.0-alpha.7.2', prerelease: true,
    };
    const fallbackEntry = {
      type: 'codex', available: true, path: fallbackBin, version: '0.146.0',
    };
    mockDetect.mockResolvedValue(firstEntry);
    mockCliFallback.mockReturnValue(fallbackEntry);
    const attemptedPaths: string[] = [];
    const attemptedVersions: string[] = [];
    const deadlines: number[] = [];
    const originalDeadline = Date.now() + 60_000;
    mockCodexBackendImpl = async ({ binPath, cliVersion, onEvent, deadlineAt }) => {
      attemptedPaths.push(binPath);
      attemptedVersions.push(cliVersion);
      deadlines.push(deadlineAt);
      if (binPath === firstBin) {
        onEvent({
          type: 'done', status: 'failed', error: 'unsupported initialize',
          failureKind: 'cli_protocol', retrySafe: true,
        });
        return;
      }
      onEvent({ type: 'text-delta', text: 'fallback worked' });
      onEvent({ type: 'done', status: 'completed', output: 'fallback worked' });
    };
    const previousBridgeDisabled = process.env.ORKAS_BRIDGE_DISABLED;
    process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const runner = await loadRunner();
      const events: any[] = [];
      const result = await runner.run({
        uid: TEST_UID, cid: 'c-fallback', agentId: 'agent-x',
        deadlineAt: originalDeadline,
        cli: 'codex', prompt: 'do work', cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
      });

      expect(attemptedPaths).toEqual([firstBin, fallbackBin]);
      expect(attemptedVersions).toEqual(['0.151.0-alpha.7.2', '0.146.0']);
      expect(deadlines).toEqual([originalDeadline, originalDeadline]);
      expect(result).toMatchObject({
        status: 'completed',
        output: 'fallback worked',
        cliPath: fallbackBin,
        cliVersion: '0.146.0',
      });
      expect(events.filter(event => event.type === 'done')).toEqual([
        expect.objectContaining({ type: 'done', status: 'completed' }),
      ]);
      expect(events).toContainEqual(expect.objectContaining({
        type: 'status', status: 'retrying', reason: 'cli-fallback',
      }));
      expect(mockCliFailure).toHaveBeenCalledWith(firstEntry);
      expect(mockCliSuccess).toHaveBeenCalledWith(fallbackEntry);

      const meta = JSON.parse(fs.readFileSync(path.join(
        tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'meta.json',
      ), 'utf8'));
      expect(meta.cliPath).toBe(fallbackBin);
    } finally {
      if (previousBridgeDisabled === undefined) delete process.env.ORKAS_BRIDGE_DISABLED;
      else process.env.ORKAS_BRIDGE_DISABLED = previousBridgeDisabled;
    }
  });

  it('applies the same retry-safe fallback to a non-Codex CLI', async () => {
    const firstBin = path.join(tmpDir, 'claude-new');
    const fallbackBin = path.join(tmpDir, 'claude-known-good');
    fs.writeFileSync(firstBin, 'first');
    fs.writeFileSync(fallbackBin, 'fallback');
    const firstEntry = { type: 'claude', available: true, path: firstBin, version: '2.2.0' };
    const fallbackEntry = { type: 'claude', available: true, path: fallbackBin, version: '2.1.0' };
    mockDetect.mockResolvedValue(firstEntry);
    mockCliFallback.mockReturnValue(fallbackEntry);
    const attemptedPaths: string[] = [];
    const attemptedCapabilities: any[] = [];
    const capabilities = vi.spyOn(await import('../../../../src/main/features/local_agents/runtime_options'), 'getLocalCliSupportedFlags')
      .mockImplementation(async entry => entry.path === firstBin ? ['--effort', '--include-hook-events'] : []);
    mockBackendImpl = async ({ binPath, cliVersion, cliFlags, onEvent }) => {
      attemptedPaths.push(binPath);
      attemptedCapabilities.push({ cliVersion, cliFlags });
      if (binPath === firstBin) {
        onEvent({
          type: 'done', status: 'failed', error: 'spawn contract rejected',
          failureKind: 'cli_spawn', retrySafe: true,
        });
        return;
      }
      onEvent({ type: 'done', status: 'completed', output: 'known good' });
    };

    const previousBridgeDisabled = process.env.ORKAS_BRIDGE_DISABLED;
    process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const runner = await loadRunner();
      const result = await runner.run({
        uid: TEST_UID, cid: 'c-claude-fallback', agentId: 'agent-x',
        cli: 'claude', prompt: 'do work', cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: () => {},
      });

      expect(attemptedPaths).toEqual([firstBin, fallbackBin]);
      expect(attemptedCapabilities).toEqual([
        { cliVersion: '2.2.0', cliFlags: ['--effort', '--include-hook-events'] },
        { cliVersion: '2.1.0', cliFlags: [] },
      ]);
      expect(result).toMatchObject({
        status: 'completed', output: 'known good', cliPath: fallbackBin, cliVersion: '2.1.0',
      });
      expect(mockCliFailure).toHaveBeenCalledWith(firstEntry);
      expect(mockCliSuccess).toHaveBeenCalledWith(fallbackEntry);
    } finally {
      capabilities.mockRestore();
      if (previousBridgeDisabled === undefined) delete process.env.ORKAS_BRIDGE_DISABLED;
      else process.env.ORKAS_BRIDGE_DISABLED = previousBridgeDisabled;
    }
  });

  it.each(['cancelled', 'timeout'] as const)('does not start a task when capability discovery ends after %s', async status => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const controller = new AbortController();
    let now = Date.now();
    const deadlineAt = now + 60_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const capabilities = vi.spyOn(await import('../../../../src/main/features/local_agents/runtime_options'), 'getLocalCliSupportedFlags')
      .mockImplementation(async () => {
        if (status === 'cancelled') controller.abort();
        else now = deadlineAt + 1;
        return ['--effort'];
      });
    const backend = vi.fn(async ({ onEvent }: any) => onEvent({ type: 'done', status: 'completed', output: 'unexpected task' }));
    mockBackendImpl = backend;
    const previousBridgeDisabled = process.env.ORKAS_BRIDGE_DISABLED;
    process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const result = await (await loadRunner()).run({
        uid: TEST_UID, cid: 'c-capability-deadline', agentId: 'agent-x',
        cli: 'claude', prompt: 'do work', cwd: tmpDir, deadlineAt,
        signal: controller.signal, onEvent: () => {},
      });
      expect(capabilities).toHaveBeenCalledOnce();
      expect(backend).not.toHaveBeenCalled();
      expect(result.status).toBe(status);
    } finally {
      capabilities.mockRestore();
      clock.mockRestore();
      if (previousBridgeDisabled === undefined) delete process.env.ORKAS_BRIDGE_DISABLED;
      else process.env.ORKAS_BRIDGE_DISABLED = previousBridgeDisabled;
    }
  });


  it('runs an older fallback with its native default when optional effort is unavailable', async () => {
    const firstBin = path.join(tmpDir, 'claude-capable'); const fallbackBin = path.join(tmpDir, 'claude-old');
    fs.writeFileSync(firstBin, 'first'); fs.writeFileSync(fallbackBin, 'fallback');
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: firstBin, version: '2.2.0' });
    mockCliFallback.mockReturnValue({ type: 'claude', available: true, path: fallbackBin, version: '2.0.0' });
    const capabilities = vi.spyOn(await import('../../../../src/main/features/local_agents/runtime_options'), 'getLocalCliSupportedFlags')
      .mockImplementation(async entry => entry.path === firstBin ? ['--effort'] : []);
    const attempted: { binPath: string; thinkingLevel?: string }[] = [];
    mockBackendImpl = async ({ binPath, thinkingLevel, onEvent }) => {
      attempted.push({ binPath, thinkingLevel });
      onEvent(binPath === firstBin ? { type: 'done', status: 'failed', failureKind: 'cli_spawn', retrySafe: true }
        : { type: 'done', status: 'completed', output: 'compatible fallback completed' });
    };
    const previous = process.env.ORKAS_BRIDGE_DISABLED; process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'c-selected-fallback-effort', agentId: 'agent-x',
        cli: 'claude', prompt: 'fixture', thinkingLevel: 'high', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
      expect(attempted).toEqual([{ binPath: firstBin, thinkingLevel: 'high' }, { binPath: fallbackBin, thinkingLevel: undefined }]);
      expect(capabilities).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ status: 'completed', output: 'compatible fallback completed' });
    } finally { capabilities.mockRestore(); if (previous === undefined) delete process.env.ORKAS_BRIDGE_DISABLED; else process.env.ORKAS_BRIDGE_DISABLED = previous; }
  });

  it.each([undefined, 'provider/model'])('stops OpenCode before dispatch on failed help and permits a later retry (model=%s)', async modelOverride => {
    mockDetect.mockResolvedValue({ type: 'opencode', available: true, path: '/fake/opencode', version: '2.2.6' });
    const capabilities = vi.spyOn(await import('../../../../src/main/features/local_agents/runtime_options'), 'getLocalCliSupportedFlags')
      .mockRejectedValueOnce(new Error('PRIVATE_PROBE_OUTPUT'))
      .mockResolvedValue(['--model', '--standalone']);
    const backend = vi.fn(async ({ onEvent }: any) => onEvent({ type: 'done', status: 'completed', output: 'recovered' }));
    mockOpencodeBackendImpl = backend;
    const previous = process.env.ORKAS_BRIDGE_DISABLED;
    process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const runner = await loadRunner();
      const events: any[] = [];
      const options = { uid: TEST_UID, cid: 'c-opencode-probe-retry', agentId: 'agent-x', cli: 'opencode' as const,
        prompt: 'fixture', cwd: tmpDir, modelOverride, signal: new AbortController().signal,
        resumeSessionId: 'existing-session', resumeFallbackPrompt: 'retained history', onEvent: (e: any) => events.push(e) };
      const failed = await runner.run(options);
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('OpenCode');
      expect(failed.error).not.toContain('PRIVATE_PROBE_OUTPUT');
      expect(backend).not.toHaveBeenCalled();
      expect(mockCliFallback).not.toHaveBeenCalled();
      expect(events.filter(e => e.type === 'done')).toEqual([
        expect.objectContaining({ status: 'failed', failureKind: 'cli_compatibility', retrySafe: false }),
      ]);
      const recovered = await runner.run(options);
      expect(recovered).toMatchObject({ status: 'completed', output: 'recovered' });
      expect(backend).toHaveBeenCalledTimes(1);
    } finally {
      capabilities.mockRestore();
      if (previous === undefined) delete process.env.ORKAS_BRIDGE_DISABLED;
      else process.env.ORKAS_BRIDGE_DISABLED = previous;
    }
  });

  it('cancels promptly while shared capability discovery is still pending', async () => {
    const bin = path.join(tmpDir, 'claude-pending-help'); fs.writeFileSync(bin, 'fixture');
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: bin, version: '2.0.0' });
    const controller = new AbortController(); let started!: () => void;
    const discoveryStarted = new Promise<void>(resolve => { started = resolve; });
    const capabilities = vi.spyOn(await import('../../../../src/main/features/local_agents/runtime_options'), 'getLocalCliSupportedFlags')
      .mockImplementation(() => { started(); return new Promise(() => {}); });
    const backend = vi.fn(); mockBackendImpl = backend;
    const previous = process.env.ORKAS_BRIDGE_DISABLED; process.env.ORKAS_BRIDGE_DISABLED = '1';
    try {
      const run = (await loadRunner()).run({ uid: TEST_UID, cid: 'c-cancel-pending-help', agentId: 'agent-x',
        cli: 'claude', prompt: 'fixture', cwd: tmpDir, signal: controller.signal, onEvent: () => {} });
      await discoveryStarted; controller.abort();
      expect((await run).status).toBe('cancelled'); expect(backend).not.toHaveBeenCalled();
    } finally { capabilities.mockRestore(); if (previous === undefined) delete process.env.ORKAS_BRIDGE_DISABLED; else process.env.ORKAS_BRIDGE_DISABLED = previous; }
  });
  it('keeps what each browser batch step does and drops what it enters', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'tool-event', tool: 'mcp__orkas__inner_browser', callId: 'batch-1', phase: 'use', input: { operation: 'act', steps: [
        { element_ref: 'e1', page_action: 'fill', text: 'private-phone-138' }, { element_ref: 'e2', page_action: 'select', values: ['private-option'] },
        { page_action: 'press', keys: 'private-keys' }, { page_action: 'Not an action: private-text' }, 'private-string', null,
      ] } });
      onEvent({ type: 'tool-event', tool: 'other_tool', callId: 'other-1', phase: 'use', input: { steps: ['private-plan'] } });
      onEvent({ type: 'done', status: 'completed', output: 'done', durationMs: 1 });
    };
    const events: any[] = [];
    const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'c-batch-steps', agentId: 'agent-x', cli: 'claude',
      prompt: 'order', cwd: tmpDir, signal: new AbortController().signal, onEvent: e => events.push(e) });
    expect(events.find(event => event.callId === 'batch-1').input).toEqual({ operation: 'act',
      steps: [{ page_action: 'fill' }, { page_action: 'select' }, { page_action: 'press' }] });
    expect(events.find(event => event.callId === 'other-1').input).not.toHaveProperty('steps');
    const persisted = fs.readFileSync(path.join(tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl'), 'utf8');
    expect(JSON.stringify(events) + persisted).not.toContain('private-');
  });

  it('adds and persists a duration for each correlated CLI tool result', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'tool-event', tool: 'web_fetch', callId: 'web-1', phase: 'use',
        input: { url: 'https://example.com/docs' },
      });
      onEvent({
        type: 'tool-event', tool: 'tool_result', callId: 'web-1', phase: 'result',
        output: 'ok',
      });
      onEvent({
        type: 'tool-event', tool: 'read_file', callId: 'read-1', phase: 'use',
        input: { path: 'README.md' },
      });
      onEvent({
        type: 'tool-event', tool: 'tool_result', callId: 'read-1', phase: 'result',
        durationMs: 41, output: 'read',
      });
      onEvent({ type: 'done', status: 'completed', output: 'done', durationMs: 1 });
    };
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-tool-duration', agentId: 'agent-x',
      cli: 'claude', prompt: 'read docs', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    const resultEvent = events.find((event) => event.type === 'tool-event' && event.phase === 'result');
    expect(resultEvent.durationMs).toBeGreaterThanOrEqual(0);
    expect(events.find((event) => event.type === 'tool-event'
      && event.callId === 'web-1' && event.phase === 'use'))
      .toMatchObject({ input: { url: 'https://example.com/docs' } });
    expect(events.find((event) => event.type === 'tool-event'
      && event.callId === 'read-1' && event.phase === 'result'))
      .toMatchObject({ phase: 'result', durationMs: 41 });

    const eventPath = path.join(
      tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl',
    );
    const persisted = fs.readFileSync(eventPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(persisted.find((event) => event.type === 'tool-event' && event.phase === 'result'))
      .toMatchObject({ callId: 'web-1', durationMs: resultEvent.durationMs });
    expect(persisted.find((event) => event.type === 'tool-event'
      && event.callId === 'read-1' && event.phase === 'result'))
      .toMatchObject({ phase: 'result', durationMs: 41 });
  });

  it.each([
    {
      label: 'after a fresh-run Skill listing',
      resumeSessionId: '',
      listFirst: true,
      tool: 'mcp__orkas__orkas_read_skill',
      input: { id: 'efb0fe5d9664' },
    },
    {
      label: 'on the first call of a resumed CLI session',
      resumeSessionId: 'prior-cli-session',
      listFirst: false,
      tool: 'orkas.orkas_read_skill',
      input: { id: 'efb0fe5d9664' },
    },
    {
      label: 'while running one of its scripts',
      resumeSessionId: '',
      listFirst: true,
      tool: 'mcp__orkas__orkas_run_skill',
      input: { skill: 'efb0fe5d9664', script: 'scripts/check-release.js' },
    },
  ])('persists a Bridge Skill display name $label', async ({
    resumeSessionId, listFirst, tool, input,
  }) => {
    const skillId = 'efb0fe5d9664';
    const skillDir = path.join(tmpDir, TEST_UID, 'cloud', 'skills', skillId);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
      '---',
      'name: Release Decision',
      'description: Decide whether a release is ready.',
      '---',
      'Review the release evidence.',
    ].join('\n'));
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ bridge, onEvent }) => {
      if (listFirst) {
        const listed = await callRunnerBridge(bridge, 'skills.list', {});
        expect(listed).toMatchObject({ ok: true });
      }
      onEvent({
        type: 'tool-event',
        tool,
        callId: 'read-skill-1',
        phase: 'use',
        input,
      });
      onEvent({
        type: 'tool-event',
        tool: 'tool_result',
        callId: 'read-skill-1',
        phase: 'result',
        output: 'skill body',
      });
      onEvent({ type: 'done', status: 'completed', output: 'done' });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-skill-display-name',
      agentId: 'agent-x',
      currentMessageId: 'message-x',
      cli: 'claude',
      ...(resumeSessionId ? { resumeSessionId } : {}),
      prompt: 'review the release',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });

    expect(events.find(event => event.type === 'tool-event' && event.phase === 'use'))
      .toMatchObject({ skill_name: 'Release Decision', input });
    const eventPath = path.join(
      tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl',
    );
    const persisted = fs.readFileSync(eventPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(persisted.find(event => event.type === 'tool-event' && event.phase === 'use'))
      .toMatchObject({ skill_name: 'Release Decision', input });
  });

  it('persists a Bridge Connector display name instead of its internal id', async () => {
    runnerConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'connector-instance-91f0', display_name: 'Notion Workspace' },
      tools: [{ name: 'search', description: 'Search pages', input_schema: {} }],
    }] as any);
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'tool-event',
        tool: 'mcp__orkas__orkas_call_connector_tool',
        callId: 'connector-call-1',
        phase: 'use',
        input: {
          connector_id: 'connector-instance-91f0',
          tool_name: 'search',
          args: { query: 'release plan' },
        },
      });
      onEvent({ type: 'done', status: 'completed', output: 'done' });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    await runner.run({
      uid: TEST_UID,
      cid: 'c-connector-display-name',
      agentId: 'agent-x',
      currentMessageId: 'message-x',
      cli: 'claude',
      prompt: 'search the release plan',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });

    expect(events.find(event => event.type === 'tool-event'))
      .toMatchObject({ connector_name: 'Notion Workspace' });
  });

  it('keeps OpenClaw permission handling self-managed', async () => {
    mockDetect.mockResolvedValue({
      type: 'openclaw', available: true, path: '/fake/openclaw', version: '1.0.0',
    });
    let backendOptions: any;
    mockOpenclawBackendImpl = async (opts) => {
      backendOptions = opts;
      opts.onEvent({ type: 'done', status: 'completed', output: 'ok', durationMs: 1 });
    };

    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-openclaw-permission',
      agentId: 'agent-x',
      cli: 'openclaw',
      prompt: 'do work',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(result.status).toBe('completed');
    expect(backendOptions.permissionPolicy).toBe('inherit');
    expect(backendOptions.requestPermission).toEqual(expect.any(Function));
  });

  it('clamps a stale unsupported per-Agent policy to the CLI-native default', async () => {
    mockDetect.mockResolvedValue({
      type: 'openclaw', available: true, path: '/fake/openclaw', version: '1.0.0',
    });
    let backendOptions: any;
    mockOpenclawBackendImpl = async (opts) => {
      backendOptions = opts;
      opts.onEvent({ type: 'done', status: 'completed', output: 'ok', durationMs: 1 });
    };

    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-openclaw-stale-permission',
      agentId: 'agent-x',
      cli: 'openclaw',
      permissionPolicy: 'full_access',
      prompt: 'do work',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(result.status).toBe('completed');
    expect(backendOptions.permissionPolicy).toBe('inherit');
  });

  it.each([
    'workspace_approval',
    'all_files_approval',
    'all_files_auto',
  ] as const)('keeps Claude on its CLI default independently of local-operation mode $mode', async (mode) => {
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode(mode);
    mockDetect.mockResolvedValue({
      type: 'claude', available: true, path: '/fake/claude', version: '2.0.0',
    });
    let backendOptions: any;
    mockBackendImpl = async (opts) => {
      backendOptions = opts;
      opts.onEvent({ type: 'done', status: 'completed', output: 'ok', durationMs: 1 });
    };

    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID,
      cid: `c-unified-permission-${mode}`,
      agentId: 'agent-x',
      cli: 'claude',
      prompt: 'do work',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(result.status).toBe('completed');
    expect(backendOptions.permissionPolicy).toBe('inherit');
  });

  it.each([
    { requested: 'ask', expected: 'ask' },
    { requested: 'full_access', expected: 'full_access' },
  ] as const)('forwards an explicit Claude permission policy $requested', async ({ requested, expected }) => {
    mockDetect.mockResolvedValue({
      type: 'claude', available: true, path: '/fake/claude', version: '2.0.0',
    });
    let backendOptions: any;
    mockBackendImpl = async (opts) => {
      backendOptions = opts;
      opts.onEvent({ type: 'done', status: 'completed', output: 'ok', durationMs: 1 });
    };
    const runner = await loadRunner();
    await runner.run({
      uid: TEST_UID,
      cid: `c-explicit-permission-${requested}`,
      agentId: 'agent-x',
      cli: 'claude',
      permissionPolicy: requested,
      prompt: 'do work',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    expect(backendOptions.permissionPolicy).toBe(expected);
  });

  it.each([undefined, 'ask'] as const)(
    'runs OpenCode with fixed full access when the Agent permission is %s',
    async (requestedPermission) => {
      mockDetect.mockResolvedValue({
        type: 'opencode', available: true, path: '/fake/opencode', version: '1.2.0',
      });
      let backendOptions: any;
      mockOpencodeBackendImpl = async (opts) => {
        backendOptions = opts;
        opts.onEvent({ type: 'done', status: 'completed', output: 'ok', durationMs: 1 });
      };

      const runner = await loadRunner();
      const result = await runner.run({
        uid: TEST_UID,
        cid: 'c-opencode-fixed-full-access',
        agentId: 'agent-x',
        cli: 'opencode',
        permissionPolicy: requestedPermission,
        prompt: 'do work',
        cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: () => {},
      });

      expect(result.status).toBe('completed');
      expect(backendOptions.permissionPolicy).toBe('full_access');
    },
  );

  it.each(['claude', 'codex', 'hermes'] as const)(
    'round-trips a %s native approval through the Orkas permission bridge',
    async (cli) => {
      mockDetect.mockResolvedValue({
        type: cli, available: true, path: `/fake/${cli}`, version: '2.0.0',
      });
      const nativeDecisions: string[] = [];
      const backendImpl = async (opts: any) => {
        nativeDecisions.push(await opts.requestPermission({
          id: `${cli}-native-approval`,
          tool: 'command',
          description: 'Run the focused test suite',
          command: 'npm test',
          subject: path.join(tmpDir, 'selected-project'),
        }));
        opts.onEvent({ type: 'done', status: 'completed', output: 'approved', durationMs: 1 });
      };
      if (cli === 'claude') mockBackendImpl = backendImpl;
      if (cli === 'codex') mockCodexBackendImpl = backendImpl;
      if (cli === 'hermes') mockHermesBackendImpl = backendImpl;

      const permissions = await import('../../../../src/main/features/local_agents/cli_permissions');
      let delivered: any;
      permissions._setBroadcastForTest((channel, payload) => {
        if (channel !== 'local-agent:permission') return;
        delivered = payload;
        queueMicrotask(() => permissions.respond((payload as any).request_id, 'allow_once'));
      });
      const events: any[] = [];
      try {
        const runner = await loadRunner();
        const result = await runner.run({
          uid: TEST_UID,
          cid: `c-${cli}-orkas-approval-roundtrip`,
          agentId: 'agent-x',
          agentName: 'Reviewer',
          conversationTitle: 'Review the release',
          cli,
          permissionPolicy: 'ask',
          prompt: 'run tests',
          cwd: tmpDir,
          signal: new AbortController().signal,
          onEvent: event => events.push(event),
        });

        expect(result.status).toBe('completed');
        expect(nativeDecisions).toEqual(['allow_once']);
        expect(delivered).toMatchObject({
          agent_name: 'Reviewer',
          conversation_title: 'Review the release',
          cli,
          tool: 'command',
          description: 'Run the focused test suite',
          command: 'npm test',
          subject: path.join(tmpDir, 'selected-project'),
          permission_policy: 'ask',
          permission_policies: ['inherit', 'ask', 'full_access'],
        });
        // The approval-wait pulse keeps the rail alive but is not CLI
        // activity: the prompt's host deadline bounds the wait, so the hang
        // watchdog must keep its real-activity clock (synthetic).
        expect(events).toContainEqual(expect.objectContaining({
          type: 'status',
          status: 'waiting-approval',
          heartbeat: true,
          synthetic: true,
        }));
      } finally {
        permissions._resetForTest();
      }
    },
  );

  it('uses a saved full-access upgrade for a later request in an already-running task', async () => {
    mockDetect.mockResolvedValue({
      type: 'codex', available: true, path: '/fake/codex', version: '2.0.0',
    });
    const permissions = await import('../../../../src/main/features/local_agents/cli_permissions');
    const broadcast = vi.fn();
    permissions._setBroadcastForTest(broadcast);
    const nativeDecisions: string[] = [];
    mockCodexBackendImpl = async (opts) => {
      permissions.updateActiveAgentPermissionPolicy({
        uid: TEST_UID,
        agentId: 'agent-x',
        cli: 'codex',
        permissionPolicy: 'full_access',
      });
      nativeDecisions.push(await opts.requestPermission({
        tool: 'command',
        command: 'git fetch --all --prune',
      }));
      opts.onEvent({ type: 'done', status: 'completed', output: 'approved', durationMs: 1 });
    };

    try {
      const runner = await loadRunner();
      const result = await runner.run({
        uid: TEST_UID,
        cid: 'c-live-policy-upgrade',
        agentId: 'agent-x',
        agentName: 'Reviewer',
        currentMessageId: 'message-x',
        cli: 'codex',
        permissionPolicy: 'ask',
        prompt: 'sync branches',
        cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: () => {},
      });

      expect(result.status).toBe('completed');
      expect(nativeDecisions).toEqual(['allow_once']);
      expect(broadcast).not.toHaveBeenCalled();
    } finally {
      permissions._resetForTest();
    }
  });

  it('provides host-only Bridge observations for an opaque CLI without adding public tool events', async () => {
    mockDetect.mockResolvedValue({type:'openclaw',available:true,path:'/fake/openclaw',version:'2026.4.11'});
    mockOpenclawBackendImpl=async ({bridge,onEvent})=>{
      expect((await callRunnerBridge(bridge,'skills.list',{})).ok).toBe(true);
      onEvent({type:'done',status:'completed',output:'Ready'});
    };
    const runner=await loadRunner();const observed:any[]=[];const events:any[]=[];
    const result=await runner.run({uid:TEST_UID,cid:'c-observe',agentId:'agent-observe',currentMessageId:'observe-trigger',cli:'openclaw',
      prompt:'List available Skills',cwd:tmpDir,signal:new AbortController().signal,onEvent:event=>events.push(event),
      onBridgeCallObserved:observation=>observed.push(observation)});
    expect(result.status).toBe('completed');expect(observed).toEqual([{method:'skills.list',params:{},ok:true}]);
    expect(events.some(event=>event.type==='tool-event')).toBe(false);
  });

  it('forwards file publication through the live runner bridge without changing file bytes', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const output = path.join(tmpDir, 'report.txt');
    fs.writeFileSync(output, 'Exact output');
    const selected: string[][] = [];
    mockBackendImpl = async ({ bridge, onEvent }) => {
      expect((await callRunnerBridge(bridge, 'publish_outputs', { paths: ['report.txt'] })).result).toMatchObject({ requested: 1, published: 1, outputs: [{ path: output }] });
      expect((await callRunnerBridge(bridge, 'publish_outputs', { paths: [] })).result).toMatchObject({
        evidence_scope: 'turn_output_selection', selection_complete: true, requested: 0, published: 0, outputs: [],
      });
      onEvent({ type: 'done', status: 'completed', output: 'Ready' });
    };
    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-publish', agentId: 'agent-x', currentMessageId: 'message-x', cli: 'claude',
      prompt: 'Prepare output', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {},
      onOutputsPublished: (paths) => { selected.push(paths); return paths; },
    });
    expect(result.status).toBe('completed');
    expect(selected).toEqual([[output], []]);
    expect(fs.readFileSync(output, 'utf8')).toBe('Exact output');
  });

  it('offers saved tasks through the live CLI bridge, excluding reads and rejected edits', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const saved: unknown[] = [];
    let todoId = '';
    let autoId = '';
    mockBackendImpl = async ({ bridge, onEvent }) => {
      const todo = await callRunnerBridge(bridge, 'todo_tasks', { action: 'create', content: 'Review launch' });
      expect(todo.ok).toBe(true);
      todoId = todo.result.task.id;
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'update', task_id: todoId, content: 'Review release' })).ok).toBe(true);
      const auto = await callRunnerBridge(bridge, 'auto_tasks', {
        action: 'create', title: 'Daily review', content: 'Review changes', enabled: false,
        schedule: { type: 'daily', hour: 0, minute: 0 },
      });
      expect(auto.ok).toBe(true);
      autoId = auto.result.taskId;
      const count = saved.length;
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'get', task_id: todoId })).ok).toBe(true);
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'update', task_id: todoId, content: '' })).ok).toBe(false);
      expect((await callRunnerBridge(bridge, 'auto_tasks', { action: 'delete', task_id: autoId })).ok).toBe(true);
      expect(saved).toHaveLength(count);
      // A duplicate created by a retried call and then removed is withdrawn.
      const duplicate = await callRunnerBridge(bridge, 'todo_tasks', { action: 'create', content: 'Review launch again' });
      expect(duplicate.ok).toBe(true);
      duplicateId = duplicate.result.task.id;
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'delete', task_id: duplicateId })).ok).toBe(true);
      onEvent({ type: 'done', status: 'completed', output: 'Saved' });
    };
    let duplicateId = '';
    const deleted: unknown[] = [];
    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-saved-tasks', agentId: 'agent-x', currentMessageId: 'message-x', cli: 'claude',
      prompt: 'Save tasks', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {},
      onAutoTaskSaved: (id, title) => saved.push(['automation', id, title]),
      onTodoTaskSaved: (id, pid, content) => saved.push(['todo', id, pid, content]),
      onAutoTaskDeleted: (id) => deleted.push(['automation', id]),
      onTodoTaskDeleted: (id, pid) => deleted.push(['todo', id, pid]),
    });
    expect(result.status).toBe('completed');
    expect(saved).toEqual([
      ['todo', todoId, '', 'Review launch'], ['todo', todoId, '', 'Review release'],
      ['automation', autoId, 'Daily review'],
      ['todo', duplicateId, '', 'Review launch again'],
    ]);
    expect(deleted).toEqual([['automation', autoId], ['todo', duplicateId, '']]);
  });

  it('forwards the backend active-run ingress and always clears it after the attempt', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const ingress = {
      submit: vi.fn(async (input: any) => ({ mode: 'steered', acceptedId: input.id })),
    };
    mockBackendImpl = async ({ onActiveRunIngress, onEvent }) => {
      onActiveRunIngress?.(ingress);
      onEvent({ type: 'done', status: 'completed', output: 'ok' });
      // Deliberately omit the backend-side null callback: runner must fail
      // closed even for an adapter that throws or forgets terminal cleanup.
    };
    const runner = await loadRunner();
    const states: any[] = [];

    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-ingress',
      agentId: 'agent-x',
      currentMessageId: 'message-x',
      cli: 'claude',
      prompt: 'do work',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
      onActiveRunIngress: value => states.push(value),
    });

    expect(result.status).toBe('completed');
    expect(states).toEqual([ingress, null]);
  });

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('gives %s runs uniform bridge tools with scoped writes', async (cli) => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const project = await projects.createProject(TEST_UID, 'On-demand OpenCode');
    if (!project.ok) throw new Error('project fixture failed');
    const projectId = project.project.project_id;
    mockDetect.mockResolvedValue({ type: cli, available: true, path: `/fake/${cli}`, version: '1.0.0' });
    let envFile: string | undefined;
    mockBackendImpl = mockCodexBackendImpl = mockOpencodeBackendImpl = mockHermesBackendImpl = mockOpenclawBackendImpl = async ({ bridge, onEvent }) => {
      expect(bridge).toBeDefined();
      envFile = bridge.server.env.ORKAS_BRIDGE_ENV_FILE;
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'list' })).result.tasks).toEqual([]);
      const created = await tasks.createTask(TEST_UID, projectId, { title: 'Latest backlog state' });
      if (!created.ok) throw new Error('task fixture failed');
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'list' })).result.tasks)
        .toContainEqual(expect.objectContaining({ id: created.task.id, content: 'Latest backlog state' }));
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'update', task_id: created.task.id, status: 'review' })).ok).toBe(true);
      expect((await tasks.getTask(TEST_UID, projectId, created.task.id))?.status).toBe('review');
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'complete', task_id: created.task.id })).ok).toBe(true);
      for (const [method, params] of [
        ['todo_tasks', { action: 'list', project: 'another-project' }],
        ['memory.agent', { action: 'add', target: 'user', content: 'denied' }], ['connectors.list', {}],
      ] as const) expect((await callRunnerBridge(bridge, method, params)).ok).toBe(false);
      expect((await callRunnerBridge(bridge, 'skills.list', {})).ok).toBe(true);
      expect((await callRunnerBridge(bridge, 'memory.agent', { action: 'list' })).ok).toBe(true);
      expect((await callRunnerBridge(bridge, 'memory.agent', { action: 'list', target: 'user' })).ok).toBe(true);
      expect(await tasks.getTask(TEST_UID, projectId, created.task.id)).toMatchObject({ status: 'done' });
      expect(await tasks.getTask(TEST_UID, projectId, created.task.id)).not.toHaveProperty('origin_cid');
      onEvent({ type: 'done', status: 'completed', output: 'Read on demand.' });
    };
    const runner = await loadRunner();
    const opts = {
      uid: TEST_UID, cid: 'c-opencode-backlog', agentId: 'agent-x', currentMessageId: 'message-x',
      cli, prompt: 'Inspect the backlog', cwd: tmpDir,
      signal: new AbortController().signal, onEvent: () => {},
    };
    expect((await runner.run({ ...opts, projectId })).status).toBe('completed');
    expect(envFile).toBeDefined();
    expect(fs.existsSync(envFile!)).toBe(false);
    mockBackendImpl = mockCodexBackendImpl = mockOpencodeBackendImpl = mockHermesBackendImpl = mockOpenclawBackendImpl = async ({ bridge, onEvent }) => {
      expect(bridge).toBeDefined();
      const created = await callRunnerBridge(bridge, 'todo_tasks', { action: 'create', content: 'Global CLI work' });
      expect(created.ok).toBe(true);
      expect(await tasks.getTask(TEST_UID, '', created.result.task.id)).toMatchObject({ content: 'Global CLI work' });
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'list', project: projectId })).ok).toBe(false);
      onEvent({ type: 'done', status: 'completed', output: 'Global scope.' });
    };
    expect((await runner.run(opts)).status).toBe('completed');
  });

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('gives a projectless %s task browser access that expires with its conversation turn', async (cli) => {
    const life = await import('../../../../src/main/features/web_assist_lifecycle');
    const cid = 'c-projectless-browser';
    life.beginBrowserTaskRun(TEST_UID, cid, 'browser-turn');
    mockDetect.mockResolvedValue({ type: cli, available: true, path: `/fake/${cli}`, version: '1.0.0' });
    let envFile: string | undefined;
    const backend = async ({ bridge, onEvent }: any) => {
      expect(bridge).toBeDefined();
      envFile = bridge.server.env.ORKAS_BRIDGE_ENV_FILE;
      life.finishBrowserTaskRun(TEST_UID, cid, 'browser-turn');
      const reply = await callRunnerBridge(bridge, 'browser', { operation: 'tabs' });
      expect(reply).toMatchObject({ ok: true, result: { isError: true } });
      expect(JSON.parse(reply.result.content)).toMatchObject({ ok: false, code: 'task_run_ended' });
      expect((await callRunnerBridge(bridge, 'todo_tasks', { action: 'list' })).ok).toBe(true);
      if (cli === 'opencode') {
        expect((await callRunnerBridge(bridge, 'skills.list', {})).ok).toBe(true);
        expect((await callRunnerBridge(bridge, 'connectors.list', {})).ok).toBe(false);
      }
      onEvent({ type: 'done', status: 'completed', output: 'Browser authority expired.' });
    };
    mockBackendImpl = mockCodexBackendImpl = mockOpencodeBackendImpl = mockHermesBackendImpl = mockOpenclawBackendImpl = backend;
    try {
      const runner = await loadRunner();
      const result = await runner.run({
        uid: TEST_UID, cid, agentId: 'agent-x', currentMessageId: 'message-x',
        cli, prompt: 'Use this conversation browser', cwd: tmpDir,
        signal: new AbortController().signal, onEvent: () => {},
      });
      expect(result.status).toBe('completed');
      expect(envFile).toBeDefined();
      expect(fs.existsSync(envFile!)).toBe(false);
    } finally {
      life.finishBrowserTaskRun(TEST_UID, cid, 'browser-turn');
    }
  });

  it.each([true, false])('forwards only this execution’s submission capability to its CLI bridge (%s)', async enabled => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const input = { summary: 'Report ready', files: ['report.csv'] };
    const submit = vi.fn(async () => 'Staged');
    mockBackendImpl = async ({ bridge, onEvent }) => {
      const reply = await callRunnerBridge(bridge, 'submit_handoff', input);
      expect(reply).toMatchObject(enabled ? { ok: true, result: 'Staged' } : { ok: false });
      onEvent({ type: 'done', status: 'completed', output: 'Done.' });
    };
    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-submission', agentId: 'agent-x', currentMessageId: 'message-x',
      cli: 'claude', prompt: 'Prepare a report', cwd: tmpDir,
      signal: new AbortController().signal, onEvent: () => {},
      ...(enabled ? { onSubmitHandoff: submit } : {}),
    });
    expect(result.status).toBe('completed');
    expect(submit.mock.calls).toEqual(enabled ? [[input]] : []);
  });

  it('returns a structured Commander handoff recorded through the live run bridge', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ bridge, onEvent }) => {
      const reply = await callRunnerBridge(bridge, 'commander.handoff', {
        reason: 'Automation creation belongs to Commander.',
        context: 'Create a daily task at 08:00.',
      });
      expect(reply).toMatchObject({ ok: true, result: { accepted: true } });
      onEvent({ type: 'done', status: 'completed', output: 'Transferred with requirements intact.' });
    };

    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-commander-handoff',
      agentId: 'agent-x',
      agentName: 'CLI Agent',
      currentMessageId: 'message-x',
      cli: 'claude',
      prompt: 'create an automation',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(result).toMatchObject({
      status: 'completed',
      commanderHandoff: {
        reason: 'Automation creation belongs to Commander.',
        context: 'Create a daily task at 08:00.',
      },
    });
  });

  it('keeps a bounded reasoning summary while removing raw thinking text', async () => {
    const privateThought = 'PRIVATE_THOUGHT_SENTINEL: recall the user profile';
    const publicSummary = 'Reviewing the relevant project files';
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'thinking',
        text: privateThought,
        summary: publicSummary,
        itemId: 'reasoning-1',
        heartbeat: true,
      });
      onEvent({ type: 'done', status: 'completed', output: 'Public answer' });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-private-thinking', agentId: 'agent-x',
      cli: 'claude', prompt: 'answer publicly', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    expect(events[0]).toEqual({
      type: 'thinking',
      chars: privateThought.length,
      summary: publicSummary,
      itemId: 'reasoning-1',
      heartbeat: true,
    });
    expect(JSON.stringify(events)).not.toContain('PRIVATE_THOUGHT_SENTINEL');

    const eventsPath = path.join(
      tmpDir,
      TEST_UID,
      'local',
      'file_cache',
      'local-agent-runs',
      result.runId,
      'events.jsonl',
    );
    const persisted = fs.readFileSync(eventsPath, 'utf8');
    expect(persisted).not.toContain('PRIVATE_THOUGHT_SENTINEL');
    expect(JSON.parse(persisted.trim().split('\n')[0])).toEqual({
      type: 'thinking',
      chars: privateThought.length,
      summary: publicSummary,
      itemId: 'reasoning-1',
      heartbeat: true,
    });
  });

  it('redacts and bounds public reasoning summaries', async () => {
    const runner = await loadRunner();
    const raw = [
      // The semicolon is a realistic prose boundary and ensures this one case
      // independently exercises path hashing, secret masking, and truncation.
      'Reviewing /Users/test/private/customer-plan.md;',
      'token=sk-proj-local-agent-secret-123456789',
      'x'.repeat(3_000),
    ].join(' ');
    const summary = runner.sanitizePublicThinkingSummary(raw);

    expect(summary).not.toContain('/Users/test');
    expect(summary).not.toContain('sk-proj-local-agent-secret-123456789');
    expect(summary).toMatch(/^Reviewing <abs-path:[a-f0-9]{12}>; token=\*\*\*/);
    expect(summary.length).toBeLessThanOrEqual(2_049);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('redacts private CLI diagnostics before forwarding or persistence', async () => {
    const privatePath = '/Users/test/private/customer-plan.md';
    const privateToken = 'sk-proj-local-agent-secret-123456789';
    mockDetect.mockResolvedValue({
      type: 'claude',
      available: true,
      path: '/fake/claude',
      version: '2.0.0',
    });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'process-info',
        pid: 42,
        cwd: privatePath,
        cmd: '/Users/test/bin/claude',
        args: ['--api-key', privateToken],
      });
      onEvent({ type: 'stderr-line', line: `failed ${privatePath} api_key=${privateToken}` });
      onEvent({ type: 'raw-line', line: `Authorization: Bearer ${privateToken}` });
      onEvent({
        type: 'log',
        level: 'warn',
        message: `owner=alice@example.com file=${privatePath}`,
      });
      onEvent({
        type: 'done',
        status: 'failed',
        error: `CLI failed at ${privatePath}`,
        stderrTail: `api_key=${privateToken}`,
      });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-private-diagnostics',
      agentId: 'agent-x',
      cli: 'claude',
      prompt: 'run',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });

    expect(events[0]).toMatchObject({
      type: 'process-info',
      pid: 42,
      cmd: 'claude',
      argCount: 2,
    });
    expect(events[0]).not.toHaveProperty('cwd');
    expect(events[0]).not.toHaveProperty('args');
    expect(result.error).toContain('<abs-path:');
    expect(JSON.stringify(events)).toContain('***');

    const eventsPath = path.join(
      tmpDir,
      TEST_UID,
      'local',
      'file_cache',
      'local-agent-runs',
      result.runId,
      'events.jsonl',
    );
    const publicDiagnostics = `${JSON.stringify(events)}\n${fs.readFileSync(eventsPath, 'utf8')}`;
    for (const privateValue of [privatePath, privateToken, 'alice@example.com']) {
      expect(publicDiagnostics).not.toContain(privateValue);
    }
  });

  // A CLI that exits on its own explains why on stderr (sign-in, config,
  // provider). The user needs that text to act; analytics only needs the stage.
  it.each([
    {
      label: 'before any output',
      events: [] as any[],
      done: { type: 'done', status: 'failed', error: 'claude exited with code 1' },
      category: 'cli_failed_before_output',
    },
    {
      label: 'after output started',
      events: [{ type: 'text-delta', text: 'Starting the task.' }],
      done: { type: 'done', status: 'failed', error: 'claude exited with code 1' },
      category: 'cli_failed_after_output',
    },
    {
      label: 'when the process cannot start',
      events: [] as any[],
      done: { type: 'done', status: 'failed', error: 'spawn EACCES', failureKind: 'cli_spawn', retrySafe: true },
      category: 'cli_spawn_failed',
    },
  ])('returns the redacted stderr excerpt and failure stage $label', async ({ events, done, category }) => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockCliFallback.mockReturnValue(null);
    const privateToken = 'sk-proj-local-agent-secret-123456789';
    mockBackendImpl = async ({ onEvent }) => {
      for (const event of events) onEvent(event);
      onEvent({
        ...done,
        // Only the last three lines are kept; the first is older context.
        stderrTail: [
          'older context line',
          '\u001b[31mError: no provider credentials\u001b[0m',
          `config /Users/test/.claude/settings.json api_key=${privateToken}`,
          'Run `claude /login` and try again.',
          '',
        ].join('\n'),
      });
    };

    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID, cid: `c-stderr-${category}`, agentId: 'agent-x',
      cli: 'claude', prompt: 'run', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(result.status).toBe('failed');
    expect(result.failureCategory).toBe(category);
    expect(result.stderrExcerpt).toContain('Error: no provider credentials');
    expect(result.stderrExcerpt).toContain('Run `claude /login` and try again.');
    expect(result.stderrExcerpt).not.toContain('older context line');
    expect(result.stderrExcerpt).not.toContain('\u001b[');
    expect(result.stderrExcerpt).not.toContain('/Users/test');
    expect(result.stderrExcerpt).not.toContain(privateToken);
  });

  it('bounds the stderr excerpt to its end, keeps a lone reason, and omits empty stderr', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    // A long tail is bounded to its end, where the reason is; its first
    // retained line is partial and must not appear.
    const privateToken = 'sk-proj-local-agent-secret-123456789';
    let tail = `api_key=${privateToken} ${'w'.repeat(8_000)}\n${'x'.repeat(2_000)}\nfinal reason`;
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'done', status: 'failed', error: 'claude exited with code 1', stderrTail: tail });
    };
    const runner = await loadRunner();
    const run = () => runner.run({
      uid: TEST_UID, cid: 'c-stderr-bounds', agentId: 'agent-x',
      cli: 'claude', prompt: 'run', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    const long = await run();
    expect(long.stderrExcerpt!.length).toBeLessThanOrEqual(401);
    expect(long.stderrExcerpt!.startsWith('…')).toBe(true);
    expect(long.stderrExcerpt!.endsWith('final reason')).toBe(true);
    expect(long.stderrExcerpt).not.toContain('w');
    expect(long.stderrExcerpt).not.toContain(privateToken);

    // A CLI that prints one short reason and exits (the common startup case).
    tail = 'Error: no inference provider configured. Run setup, then try again.\n';
    const lone = await run();
    expect(lone.stderrExcerpt).toBe('Error: no inference provider configured. Run setup, then try again.');

    tail = ' \n\n ';
    const empty = await run();
    expect(empty).not.toHaveProperty('stderrExcerpt');
    expect(empty.failureCategory).toBe('cli_failed_before_output');
  });

  it('classifies a failure after a completed tool as after-output work', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'tool-event', tool: 'read_files', phase: 'use', callId: 'read-completed', input: {} });
      onEvent({ type: 'tool-event', tool: 'read_files', phase: 'result', callId: 'read-completed', text: 'Done.' });
      onEvent({ type: 'done', status: 'failed', error: 'test interruption' });
    };
    const runner = await loadRunner();
    const result = await runner.run({ uid: TEST_UID, cid: 'c-completed-tool-failure', agentId: 'agent-x',
      cli: 'claude', prompt: 'run', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
    expect(result.failureCategory).toBe('cli_failed_after_output');
  });

  it.each([
    { error: 'Service unavailable', upstreamStatus: 503, stderrTail: 'credit balance is too low',
      expected: 'upstream_unavailable' },
    { error: 'API Error: 503 Service unavailable', stderrTail: 'safeguards flagged this message',
      expected: 'upstream_unavailable' },
    { error: 'Request failed', upstreamErrorKind: 'rate_limit', stderrTail: 'HTTP 401',
      expected: 'rate_limited' },
    { error: 'claude exited with code 1', stderrTail: 'safeguards flagged this message',
      expected: 'content_refused' },
  ])('classifies the terminal error $error before the stderr fallback $stderrTail', async ({ expected, ...failure }) => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.1.340' });
    mockBackendImpl = async ({ onEvent }) => onEvent({ type: 'done', status: 'failed', ...failure });
    const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'terminal-facts', agentId: 'agent-x',
      cli: 'claude', prompt: 'run', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
    expect(result.error).toBe(failure.error);
    expect(result.upstreamError).toBe(expected);
    expect(result.resetSessionAfterRefusal).toBeFalsy();
  });

  it.each([0, 180])('classifies the OpenCode stderr error after %i ordinary lines', async lines => {
    mockDetect.mockResolvedValue({ type: 'opencode', available: true, path: '/fake/opencode', version: '1.0.0' });
    const noise = Array.from({ length: lines }, (_, index) => `debug: step ${index} finished\n`).join('');
    mockOpencodeBackendImpl = async ({ onEvent }) => onEvent({
      type: 'done',
      status: 'failed',
      error: 'opencode exited with code 1',
      stderrTail: noise + 'ProviderError: upstream server is overloaded, please retry (status 503)',
    });
    const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'opencode-stderr', agentId: 'agent-x',
      cli: 'opencode', prompt: 'task', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
    expect(result).toMatchObject({ status: 'failed', upstreamError: 'upstream_unavailable' });
  });

  it.each(['content_refused', 'auth_failed', 'quota_exhausted', 'rate_limited', 'upstream_unavailable', 'request_rejected'])('keeps Codex %s diagnostic-only', async kind => {
    mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '0.177.3' });
    mockCodexBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'done', status: 'failed', error: 'Native detail.', upstreamErrorKind: kind,
        stderrTail: 'HTTP 503 safeguards flagged this message' });
    };
    const runner = await loadRunner();
    const result = await runner.run({ uid: TEST_UID, cid: 'codex-failure', agentId: 'agent-x',
      cli: 'codex', prompt: 'run', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
    expect(result).toMatchObject({ status: 'failed', error: 'Native detail.', failureCategory: 'cli_failed_before_output',
      upstreamError: kind });
  });

  it('marks only an explicit terminal provider refusal for native session disposal', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.1.340' });
    const error = "API Error: Opus 5.5's safeguards flagged this message.";
    const run = async (status: 'failed' | 'timeout') => {
      mockBackendImpl = async ({ onEvent }) => {
        onEvent({ type: 'done', status, error, upstreamRefused: true, upstreamErrorKind: 'invalid_request' });
      };
      return (await loadRunner()).run({ uid: TEST_UID, cid: 'cli-refusal-terminal', agentId: 'agent-x',
        cli: 'claude', prompt: 'run', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
    };
    expect(await run('failed')).toMatchObject({ upstreamError: 'content_refused', resetSessionAfterRefusal: true });
    expect(await run('timeout')).not.toHaveProperty('resetSessionAfterRefusal');
  });

  it('keeps unknown upstream fields out of both forwarded and saved terminal events', async () => {
    const { redactPrivateLocalAgentEvent } = await loadRunner();
    const canary = 'raw-provider-kind ABC123';
    expect(redactPrivateLocalAgentEvent({
      type: 'done', status: 'failed', upstreamErrorKind: canary, upstreamStatus: 999, upstreamRefused: canary,
    })).toEqual({ type: 'done', status: 'failed' });
    expect(redactPrivateLocalAgentEvent({
      type: 'done', status: 'failed', upstreamErrorKind: 'server_error', upstreamStatus: 503,
    })).toMatchObject({ upstreamErrorKind: 'server_error', upstreamStatus: 503 });
  });

  it('does not reclassify a host timeout as an upstream failure', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'done', status: 'timeout', error: 'API Error: 503 service unavailable', upstreamStatus: 503 });
    };
    const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'terminal-timeout', agentId: 'agent-x',
      cli: 'claude', prompt: 'run', cwd: tmpDir, signal: new AbortController().signal, onEvent: () => {} });
    expect(result.status).toBe('timeout');
    expect(result).not.toHaveProperty('upstreamError');
  });

  it('reports no failure stage or stderr for a completed run', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'done', status: 'completed', output: 'done', stderrTail: 'warning: slow network' });
    };
    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-stderr-completed', agentId: 'agent-x',
      cli: 'claude', prompt: 'run', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    expect(result.status).toBe('completed');
    expect(result).not.toHaveProperty('failureCategory');
    expect(result).not.toHaveProperty('stderrExcerpt');
  });

  it('keeps useful tool metadata while stripping private command, path, and body data before forwarding and persistence', async () => {
    const privateToken = 'sk-proj-local-agent-secret-123456789';
    const opaqueToken = 'opaque-secret-value';
    const opaqueSession = 'opaque-session-value';
    const opaqueShortPassword = 'opaque-short-password';
    const opaqueHeader = 'opaque-header-value';
    const opaqueAuth = 'opaque-auth-value';
    const outsidePath = '/Users/test/private/customer-plan.md';
    const ownedAbsolutePath = path.join(tmpDir, 'project', 'nested', 'result.ts');
    const unchangedOutput = 'unchanged tool output\nsecond line';
    mockDetect.mockResolvedValue({
      type: 'claude',
      available: true,
      path: '/fake/claude',
      version: '2.0.0',
    });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'tool-event',
        tool: 'write',
        callId: 'private-tool-input',
        phase: 'result',
        input: {
          command: `run ${outsidePath} --token=${privateToken} --token ${opaqueToken} --session-id ${opaqueSession} -ualice:${opaqueShortPassword} -H"X-Api-Key: ${opaqueHeader}" --auth ${opaqueAuth}\nPRIVATE_COMMAND_BODY`,
          filePath: ownedAbsolutePath,
          path: outsidePath,
          content: 'PRIVATE_WRITE_BODY',
          description: 'PRIVATE_DESCRIPTION',
          token: privateToken,
          files: [
            { path: outsidePath, content: 'PRIVATE_NESTED_BODY' },
            { path: 'nested/../../outside/traversal.ts' },
            { file: ownedAbsolutePath, token: privateToken },
            { file_path: 'relative/nested/file-path.ts' },
            { filePath: 'relative/nested/filePath.ts' },
            { filename: 'notes.txt' },
          ],
        },
        error: `failed ${outsidePath} token=${privateToken}`,
        isError: true,
        output: unchangedOutput,
      });
      onEvent({ type: 'done', status: 'completed', output: 'done' });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-private-tool-input',
      agentId: 'agent-x',
      cli: 'claude',
      prompt: 'run',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });

    const liveToolEvent = events.find(event => event.type === 'tool-event');
    expect(liveToolEvent.input).toEqual({
      command: expect.stringMatching(/^run\s+\S+/),
      filePath: 'project/nested/result.ts',
      displayPath: 'customer-plan.md',
      files: [
        { displayPath: 'customer-plan.md' },
        { displayPath: 'traversal.ts' },
        { file: 'project/nested/result.ts' },
        { file_path: 'relative/nested/file-path.ts' },
        { filePath: 'relative/nested/filePath.ts' },
        { filename: 'notes.txt' },
      ],
    });
    expect(liveToolEvent.input.command).not.toContain('\n');
    expect(liveToolEvent.input.command).not.toContain(privateToken);
    expect(liveToolEvent.input.command).not.toContain(opaqueToken);
    expect(liveToolEvent.input.command).not.toContain(opaqueSession);
    expect(liveToolEvent.input.command).not.toContain(opaqueShortPassword);
    expect(liveToolEvent.input.command).not.toContain(opaqueHeader);
    expect(liveToolEvent.input.command).not.toContain(opaqueAuth);
    expect(liveToolEvent.input.command).toContain('customer-plan.md');
    expect(liveToolEvent.input.command).not.toContain('<path>');
    expect(liveToolEvent.error).toMatch(/^failed <(?:abs-)?path:/);
    expect(liveToolEvent.output).toBe(unchangedOutput);

    const eventsPath = path.join(
      tmpDir,
      TEST_UID,
      'local',
      'file_cache',
      'local-agent-runs',
      result.runId,
      'events.jsonl',
    );
    const persistedEvents = fs.readFileSync(eventsPath, 'utf8').trim()
      .split('\n').map(line => JSON.parse(line));
    const persistedToolEvent = persistedEvents.find(event => event.type === 'tool-event');
    expect(persistedToolEvent).toEqual(liveToolEvent);
    expect(persistedToolEvent.output).toBe(unchangedOutput);

    const publicMetadata = JSON.stringify({
      input: liveToolEvent.input,
      error: liveToolEvent.error,
      persistedInput: persistedToolEvent.input,
      persistedError: persistedToolEvent.error,
    });
    for (const privateValue of [
      privateToken,
      opaqueToken,
      opaqueSession,
      opaqueShortPassword,
      opaqueHeader,
      opaqueAuth,
      outsidePath,
      ownedAbsolutePath,
      'PRIVATE_COMMAND_BODY',
      'PRIVATE_WRITE_BODY',
      'PRIVATE_DESCRIPTION',
      'PRIVATE_NESTED_BODY',
    ]) {
      expect(publicMetadata).not.toContain(privateValue);
    }
  });

  it.each([['codex', 'WARN'], ['codex', 'ERROR'], ['openclaw', 'WARN'], ['openclaw', 'ERROR']] as const)('retains authoritative native %s/%s severity when private diagnostic text is capped', async (format, level) => {
    const runner = await loadRunner();
    const { createModelEvalLogCollector } = await import('../../../../scripts/model-eval-log-policy.mjs');
    const { ingestLocalAgentLogEvent } = await import('../../../../scripts/local-agent-live-support.mjs');
    const source = format === 'codex' ? 'fixture::transport' : 'agent/embedded';
    const fields = { path: '/Users/test/private', token: 'PRIVATE_SECRET', message: 'Synthetic diagnostic sentence. '.repeat(300) };
    const line = JSON.stringify(format === 'codex'
      ? { timestamp: '2031-04-17T01:02:03Z', level, target: source, fields }
      : { time: '2031-04-17T01:02:03Z', level, subsystem: source, message: fields.message, path: fields.path, token: fields.token });
    const event = runner.redactPrivateLocalAgentEvent({ type: 'stderr-line', line });
    expect(String(event.line)).toHaveLength(4097);
    expect(JSON.stringify(event)).not.toContain('/Users/test');
    expect(JSON.stringify(event)).not.toContain('PRIVATE_SECRET');
    const logs = createModelEvalLogCollector('public-diagnostic');
    ingestLocalAgentLogEvent(logs, event);
    const analysis = logs.finish();
    expect(analysis).toMatchObject({ coveragePassed: true, passed: level === 'WARN',
      levelCounts: { warn: level === 'WARN' ? 1 : 0, error: level === 'ERROR' ? 1 : 0 } });
    expect(analysis.findings.some(finding => finding.code === 'unclassified-stderr')).toBe(false);
    expect(event.nativeLog).toEqual({ level: level.toLowerCase(), source, timestamp: '2031-04-17T01:02:03.000Z' });
    const untrusted = runner.redactPrivateLocalAgentEvent({ type: 'stderr-line', line: 'Unclassified diagnostic',
      nativeLog: { level: 'info', source: 'forged', timestamp: '2031-04-17T01:02:03Z' } });
    expect(untrusted.nativeLog).toBeUndefined();
  });

  it('keeps exact project paths and never promotes a shortened display label to a write target', async () => {
    const runner = await loadRunner();
    const event = runner.redactPrivateLocalAgentEvent({
      type: 'tool-event', tool: 'edit', phase: 'use',
      input: { files: ['notes  v2.txt', { filePath: 'C:\\project\\a  b.md' },
        'other.md\nprivate', 'x'.repeat(513), 'token=privatevalue123456'] },
    }, 'C:\\project');
    expect(event.input).toEqual({ files: [
      'notes  v2.txt', { filePath: 'a  b.md' }, { displayPath: 'other.md' },
      { displayPath: 'x'.repeat(512) }, { displayPath: expect.any(String) },
    ] });
    expect(JSON.stringify(event)).not.toContain('private');
    const posix = runner.redactPrivateLocalAgentEvent({
      type: 'tool-event', tool: 'write', phase: 'use', input: { path: 'folder\\name.txt' },
    }, '/project');
    expect(posix.input).toEqual({ displayPath: 'folder/name.txt' });
  });

  it('marks nested Windows traversal as display-only metadata', async () => {
    const runner = await loadRunner();
    const event = runner.redactPrivateLocalAgentEvent({
      type: 'tool-event',
      tool: 'write',
      callId: 'windows-traversal',
      phase: 'result',
      input: { filePath: 'nested\\..\\..\\outside\\secret.ts' },
      output: 'created',
    }, 'C:\\project');

    expect((event as any).input).toEqual({ displayPath: 'secret.ts' });
  });

  it('strips private tool bodies and paths from native permission-request events', async () => {
    const runner = await loadRunner();
    const event = runner.redactPrivateLocalAgentEvent({
      type: 'permission-request',
      id: 'req-1',
      tool: 'Write',
      input: { file_path: '/Users/test/project/notes.md', content: 'PRIVATE_WRITE_BODY' },
      autoDecided: 'allow',
      reason: 'full_access',
    } as any, '/Users/test/project');

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('PRIVATE_WRITE_BODY');
    expect(serialized).not.toContain('/Users/test');
    expect(event).toMatchObject({
      type: 'permission-request', id: 'req-1', tool: 'Write', autoDecided: 'allow', reason: 'full_access',
    });
  });

  it('redacts paths from background-task status messages and the idle labels built from them', async () => {
    const runner = await loadRunner();

    const status = runner.redactPrivateLocalAgentEvent({
      type: 'status',
      status: 'background-started',
      taskId: 'bz0apow42',
      taskType: 'local_bash',
      message: 'Run npm test in /Users/test/project/web',
    });
    expect(status).toMatchObject({ type: 'status', status: 'background-started', taskId: 'bz0apow42' });
    expect((status as any).message).toContain('Run npm test');
    expect((status as any).message).not.toContain('/Users/test');

    const idle = runner.redactPrivateLocalAgentEvent({
      type: 'idle',
      stalledMs: 95_000,
      waitingOn: [{ taskId: 'bz0apow42', label: 'Run npm test in /Users/test/project/web' }],
    });
    expect((idle as any).stalledMs).toBe(95_000);
    expect((idle as any).waitingOn[0].taskId).toBe('bz0apow42');
    expect((idle as any).waitingOn[0].label).toContain('Run npm test');
    expect((idle as any).waitingOn[0].label).not.toContain('/Users/test');

    // Negative controls: events without free text keep their exact shape.
    const anonymousIdle = { type: 'idle', stalledMs: 95_000 };
    expect(runner.redactPrivateLocalAgentEvent(anonymousIdle)).toEqual(anonymousIdle);
    const usage = { type: 'status', status: 'usage', usage: { input_tokens: 3 } };
    expect(runner.redactPrivateLocalAgentEvent(usage)).toEqual(usage);
  });

  it('keeps the CLI terminal error wording while removing private details', async () => {
    const runner = await loadRunner();
    const error = runner.sanitizePublicCliError(
      'Selected model is at capacity; token=secret-value; cwd=/Users/test/private/project',
    );

    expect(error).toContain('Selected model is at capacity');
    expect(error).not.toContain('secret-value');
    expect(error).not.toContain('/Users/test');
    expect(runner.sanitizePublicCliError('   ')).toBe('');
  });

  it('reports backend exception as a failed done event', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async () => { throw new Error('spawn went sideways'); };
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    expect(result.status).toBe('failed');
    const done = events.find(e => e.type === 'done');
    expect(done?.error).toMatch(/spawn went sideways/);
  });

  it('does not switch CLI installations after a backend throws before output', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async () => {
      throw Object.assign(new Error('Unsupported launch request'), { syscall: 'spawn', code: 'EINVAL' });
    };
    const runner = await loadRunner();
    const result = await runner.run({
      uid: TEST_UID, cid: 'sync-spawn', agentId: 'a', cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal, onEvent: () => {},
    });
    expect(result).toMatchObject({ status: 'failed', failureCategory: 'cli_failed_before_output' });
    expect(mockCliFallback).not.toHaveBeenCalled();
  });

  it('redacts a credential even when a command quote did not close', async () => {
    const runner = await loadRunner();
    const secret = 'opaque-incomplete-header-secret';
    const safe = runner.redactPrivateLocalAgentEvent({
      type: 'tool-event', tool: 'bash', callId: 'incomplete-quote', phase: 'start',
      input: { command: `curl -H "Authorization: Bearer ${secret}` },
    } as any, tmpDir);
    expect(JSON.stringify(safe)).not.toContain(secret);
  });

  it('forwards a native terminal error safely without treating its text as a resume rejection', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const attempts = vi.fn(async (opts: BackendRunOptions) => {
      opts.onEvent({
        type: 'done', status: 'failed', error: 'CLI request failed',
        nativeError: 'Workspace dependency reported session not found; token=fixture-secret; cwd=/Users/test/private',
      });
    });
    mockBackendImpl = attempts;
    const runner = await loadRunner();
    const events: LocalEvent[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-native-error', agentId: 'agent-x', cli: 'claude', prompt: 'Continue', cwd: tmpDir,
      resumeSessionId: 'old-session', resumeFallbackPrompt: 'Bounded history',
      signal: new AbortController().signal, onEvent: e => events.push(e),
    });
    expect(attempts).toHaveBeenCalledTimes(1);
    const terminal = events.filter(event => event.type === 'done');
    expect(terminal).toHaveLength(1);
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('Workspace dependency reported session not found') });
    expect(terminal[0].error).toBe(result.error);
    expect(terminal[0]).not.toHaveProperty('nativeError');
    expect(terminal[0]).not.toHaveProperty('resumeRejected');
    expect(JSON.stringify([terminal, result])).not.toMatch(/fixture-secret|\/Users\/test/);
    const logPath = path.join(tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl');
    const persisted = fs.readFileSync(logPath, 'utf8');
    expect(persisted).toContain('Workspace dependency reported session not found');
    expect(persisted).not.toMatch(/nativeError|fixture-secret|\/Users\/test/);
  });

  it('retries a pre-execution stale resume once with bounded recovery', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const attempts: any[] = [];
    mockBackendImpl = async (opts) => {
      attempts.push(opts);
      if (attempts.length === 1) {
        opts.onEvent({ type: 'stderr-line', line: 'No conversation found with session ID old-session' });
        opts.onEvent({ type: 'done', status: 'failed', error: 'claude exited with code 1' });
        return;
      }
      opts.onEvent({
        type: 'done',
        status: 'completed',
        output: 'Recovered answer',
        sessionId: 'new-session',
      });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-stale-resume',
      agentId: 'agent-x',
      cli: 'claude',
      prompt: '继续',
      systemPrompt: 'durable instructions',
      resumeFallbackPrompt: 'bounded history\n\n继续',
      reuseSessionInstructions: true,
      resumeSessionId: 'old-session',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      prompt: '继续',
      resumeSessionId: 'old-session',
      reuseSessionInstructions: true,
    });
    expect(attempts[1]).toMatchObject({
      prompt: 'bounded history\n\n继续',
      reuseSessionInstructions: false,
    });
    expect(attempts[1].resumeSessionId).toBeUndefined();
    expect(events.filter((event) => event.type === 'done')).toEqual([
      expect.objectContaining({ status: 'completed', sessionId: 'new-session' }),
    ]);
    expect(result).toMatchObject({
      status: 'completed',
      output: 'Recovered answer',
    });
  });

  it.each([
    { type: 'status', status: 'running' },
    { type: 'async-message', itemId: 'ask-1', text: 'Choose a scope.', questions: [{ title: 'Which scope?' }] },
  ])('does not fresh-retry after a resumed session has emitted $type', async activity => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    let attempts = 0;
    mockBackendImpl = async (opts) => {
      attempts += 1;
      opts.onEvent(activity as any);
      opts.onEvent({ type: 'stderr-line', line: 'session expired after execution began' });
      opts.onEvent({ type: 'done', status: 'failed', error: 'failed after execution' });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID,
      cid: 'c-executed-resume',
      agentId: 'agent-x',
      cli: 'claude',
      prompt: '继续',
      resumeFallbackPrompt: 'bounded history\n\n继续',
      resumeSessionId: 'old-session',
      cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    expect(attempts).toBe(1);
    expect(result.status).toBe('failed');
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
  });

  it('falls back to a synthetic failed done when backend exits without one', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async () => { /* no events at all */ };
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    expect(result.status).toBe('failed');
    expect(events.some(e => e.type === 'done')).toBe(true);
  });

  it('forwards AbortSignal — backend reports cancelled, runner relays', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ signal, onEvent }) => {
      onEvent({ type: 'process-info', pid: 1, cwd: '/x', cmd: 'claude', args: [] });
      // Simulate abort midway: when the signal fires, emit done(cancelled).
      await new Promise<void>(resolve => {
        if (signal.aborted) { resolve(); return; }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      onEvent({ type: 'done', status: 'cancelled', durationMs: 5 });
    };
    const ac = new AbortController();
    const events: any[] = [];
    const promise = (await import('../../../../src/main/features/local_agents/runner')).run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: ac.signal,
      onEvent: e => events.push(e),
    });
    setTimeout(() => ac.abort(), 10);
    const result = await promise;
    expect(result.status).toBe('cancelled');
    const meta = JSON.parse(fs.readFileSync(path.join(
      tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'meta.json',
    ), 'utf8'));
    expect(meta.status).toBe('cancelled');
  });

  it('preserves the background timeout phase for localized caller recovery', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent, timeoutMs }) => {
      // Backend honors timeoutMs internally; here we simulate it firing.
      expect(timeoutMs).toBeGreaterThan(0);
      onEvent({
        type: 'done',
        status: 'timeout',
        timeoutPhase: 'background',
        error: 'cli exceeded timeout',
        durationMs: timeoutMs,
      });
    };
    const events: any[] = [];
    const result = await (await import('../../../../src/main/features/local_agents/runner')).run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    expect(result.status).toBe('timeout');
    expect(result.timeoutPhase).toBe('background');
    expect(result.error).toMatch(/timeout/);
  });

  it('registers a background process for bounded app-shutdown cleanup', async () => {
    mockDetect.mockResolvedValue({
      type: 'claude', available: true, path: '/fake/claude', version: '2.0.0',
    });
    let resolveProcessExit!: () => void;
    const untilProcessExit = new Promise<void>(resolve => { resolveProcessExit = resolve; });
    const stop = vi.fn(() => resolveProcessExit());
    mockBackendImpl = async ({ onBackgroundRun, onEvent }) => {
      onBackgroundRun({ untilProcessExit, liveTasks: () => 1, stop });
      onEvent({ type: 'done', status: 'completed', output: 'queued cleanup' });
    };

    const runner = await import('../../../../src/main/features/local_agents/runner');
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    expect(result.status).toBe('completed');

    await expect(runner.stopBackgroundRuns('the app is quitting', 1_000)).resolves.toBe(1);
    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith('the app is quitting');
    await Promise.resolve();
    await expect(runner.stopBackgroundRuns('already drained', 10)).resolves.toBe(0);
  });

  // openclaw is deliberately absent from the idle half: it has no mid-run
  // output, so the clock would kill a healthy long turn and discard its reply
  // (2026-09-12, review P3-1; see the `progressEvents` capability and
  // `openclaw_e2e.test.ts`). Its own case below pins the wall-cap-only shape.
  it.each(['claude', 'codex', 'opencode', 'hermes'] as const)('applies the shared 24-hour total and 30-minute idle limits to %s', async (cli) => {
    mockDetect.mockResolvedValue({ type: cli, available: true, path: `/fake/${cli}`, version: '2026.4.11' });
    let captured: any = null;
    const backendImpl = async (opts: any) => {
      captured = opts;
      opts.onEvent({ type: 'done', status: 'completed', output: '', durationMs: 0 });
    };
    mockBackendImpl = mockCodexBackendImpl = mockOpenclawBackendImpl = mockOpencodeBackendImpl = mockHermesBackendImpl = backendImpl;

    const events: any[] = [];
    const result = await (await import('../../../../src/main/features/local_agents/runner')).run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli, prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    expect(result.status).toBe('completed');
    expect(captured?.timeoutMs).toBe(24 * 60 * 60 * 1000);
    expect(captured?.idleKillMs).toBe(30 * 60 * 1000);
  });

  it('gives openclaw the shared wall cap and no idle clock at all', async () => {
    mockDetect.mockResolvedValue({ type: 'openclaw', available: true, path: '/fake/openclaw', version: '2026.4.11' });
    let captured: any = null;
    mockOpenclawBackendImpl = async (opts: any) => {
      captured = opts;
      opts.onEvent({ type: 'done', status: 'completed', output: '', durationMs: 0 });
    };

    const result = await (await import('../../../../src/main/features/local_agents/runner')).run({
      uid: TEST_UID, cid: 'c-openclaw-caps', agentId: 'a',
      cli: 'openclaw', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });

    expect(result.status).toBe('completed');
    expect(captured?.timeoutMs).toBe(24 * 60 * 60 * 1000);
    expect(captured?.idleKillMs).toBeUndefined();
  });

  it('keeps Codex diagnostics visible without extending the idle deadline', async () => {
    mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '0.177.3' });
    const events: LocalEvent[] = [];
    const ages: number[] = [];
    mockCodexBackendImpl = async opts => {
      const now = vi.spyOn(Date, 'now');
      try {
        const start = 10_000;
        now.mockReturnValue(start);
        opts.onEvent({ type: 'status', status: 'running' });
        for (const type of ['stderr-line', 'raw-line', 'log']) {
          now.mockReturnValue(start + (ages.length + 1) * 600_000);
          opts.onEvent(type === 'log' ? { type, level: 'warn', message: 'diagnostic' } : { type, line: 'diagnostic' });
          ages.push(Date.now() - opts.lastEventAt());
        }
        opts.onEvent({ type: 'status', status: 'retrying', attempt: 1 });
        ages.push(Date.now() - opts.lastEventAt());
      } finally { now.mockRestore(); }
      opts.onEvent({ type: 'done', status: 'completed', output: 'done' });
    };
    await (await loadRunner()).run({
      uid: TEST_UID, cid: 'c-diagnostics', agentId: 'a', cli: 'codex', prompt: 'work', cwd: tmpDir,
      signal: new AbortController().signal, onEvent: e => events.push(e),
    });
    expect(events.map(e => e.type)).toEqual(expect.arrayContaining(['stderr-line', 'raw-line', 'log', 'done']));
    expect(ages).toEqual([600_000, 1_200_000, 1_800_000, 0]);
  });

  it('counts throttled protocol activity but not synthetic UI pulses as real progress', async () => {
    mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '2026.4.11' });
    mockCodexBackendImpl = async (opts) => {
      const now = vi.spyOn(Date, 'now');
      try {
        now.mockReturnValue(1_000);
        opts.onEvent({ type: 'text-delta', text: 'partial' });
        now.mockReturnValue(2_000);
        opts.onEvent({ type: 'thinking', chars: 0, heartbeat: true, synthetic: true });
        expect(opts.lastEventAt()).toBe(1_000);
        opts.onActivity();
        expect(opts.lastEventAt()).toBe(2_000);
      } finally { now.mockRestore(); }
      opts.onEvent({ type: 'done', status: 'completed', output: 'done' });
    };
    const result = await (await loadRunner()).run({
      uid: TEST_UID, cid: 'c-activity', agentId: 'a', cli: 'codex', prompt: 'work', cwd: tmpDir,
      signal: new AbortController().signal, onEvent: () => {},
    });
    expect(result.status).toBe('completed');
  });

  it('does not start a CLI or repeat its side effects after the inherited deadline expires', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2026.4.11' });
    const backend = vi.fn(async () => {});
    mockBackendImpl = backend;
    const events: any[] = [];
    const result = await (await loadRunner()).run({
      uid: TEST_UID, cid: 'c-expired', agentId: 'a', cli: 'claude', prompt: 'work', cwd: tmpDir,
      deadlineAt: Date.now() - 1,
      signal: new AbortController().signal, onEvent: event => events.push(event),
    });
    expect(result).toMatchObject({ status: 'timeout', timeoutKind: 'wall' });
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(backend).not.toHaveBeenCalled();
  });

  it('emits idle events when the backend goes quiet beyond the threshold', async () => {
    // Use real timers but shrink the threshold via env vars. The
    // ORKAS_LOCAL_AGENT_IDLE_MIN_MS escape hatch exists exactly so
    // unit tests can exercise the heartbeat at ~100ms rather than
    // the 30s production floor.
    const prevIdleMs = process.env.ORKAS_LOCAL_AGENT_IDLE_MS;
    const prevIdleMin = process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS;
    process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS = '50';
    process.env.ORKAS_LOCAL_AGENT_IDLE_MS = '120';   // threshold 120ms
    vi.useFakeTimers();
    try {
      mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
      let onEventCb: ((e: any) => void) | null = null;
      let backendLastEventAt: (() => number) | null = null;
      let resolveBackend!: () => void;
      let markBackendReady!: () => void;
      const backendReady = new Promise<void>((resolve) => { markBackendReady = resolve; });
      mockBackendImpl = async ({ onEvent, lastEventAt }) => {
        onEventCb = onEvent;
        backendLastEventAt = lastEventAt;
        onEvent({ type: 'process-info', pid: 42, cwd: '/x', cmd: 'claude', args: [] });
        markBackendReady();
        await new Promise<void>(resolve => { resolveBackend = resolve; });
        onEvent({ type: 'done', status: 'completed', output: '', durationMs: 0 });
      };

      const runner = await loadRunner();
      const events: any[] = [];
      const promise = runner.run({
        uid: TEST_UID, cid: 'c', agentId: 'a',
        cli: 'claude', prompt: 'p', cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: e => events.push(e),
      });

      await backendReady;
      expect(onEventCb).not.toBeNull();
      expect(backendLastEventAt).not.toBeNull();

      // Threshold=120ms, tick = max(50, 120/3=40) → 50ms. Wait ~250ms:
      // at least 2 idle pulses should fire after the 120ms quiet period.
      await vi.advanceTimersByTimeAsync(250);
      const idleCount1 = events.filter(e => e.type === 'idle').length;
      expect(idleCount1).toBeGreaterThanOrEqual(1);

      // Continue waiting → steady drumbeat (more idle events).
      await vi.advanceTimersByTimeAsync(150);
      const idleCount2 = events.filter(e => e.type === 'idle').length;
      expect(idleCount2).toBeGreaterThan(idleCount1);

      // A content-free Codex reasoning heartbeat is UI liveness. While those
      // pulses continue, the user must not be told that the active reasoning
      // item is unresponsive.
      const watchdogClock = backendLastEventAt!;
      const realActivityBeforeHeartbeat = watchdogClock();
      onEventCb!({ type: 'thinking', chars: 0, itemId: 'reasoning-1', heartbeat: true, synthetic: true });
      const beforeHeartbeat = events.filter(e => e.type === 'idle').length;
      await vi.advanceTimersByTimeAsync(80);  // less than 120ms threshold
      expect(events.filter(e => e.type === 'idle')).toHaveLength(beforeHeartbeat);
      // UI liveness must remain separate from the backend kill watchdog.
      expect(watchdogClock()).toBe(realActivityBeforeHeartbeat);
      expect(events).toContainEqual({
        type: 'thinking',
        chars: 0,
        itemId: 'reasoning-1',
        heartbeat: true,
        synthetic: true,
      });

      // If heartbeats stop, the ordinary visible-idle state still recovers.
      await vi.advanceTimersByTimeAsync(80);
      expect(events.filter(e => e.type === 'idle').length).toBeGreaterThan(beforeHeartbeat);

      // A real protocol event resets both visible-idle reporting and the
      // backend watchdog activity clock.
      onEventCb!({ type: 'status', status: 'running' });
      expect(watchdogClock()).toBeGreaterThan(realActivityBeforeHeartbeat);
      const beforeRealReset = events.filter(e => e.type === 'idle').length;
      await vi.advanceTimersByTimeAsync(80);
      expect(events.filter(e => e.type === 'idle')).toHaveLength(beforeRealReset);

      resolveBackend();
      await vi.advanceTimersByTimeAsync(0);
      await promise;
    } finally {
      vi.useRealTimers();
      if (prevIdleMs === undefined) delete process.env.ORKAS_LOCAL_AGENT_IDLE_MS;
      else process.env.ORKAS_LOCAL_AGENT_IDLE_MS = prevIdleMs;
      if (prevIdleMin === undefined) delete process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS;
      else process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS = prevIdleMin;
    }
  });

  it('names the open background task on idle so a held run is not a bare spinner', async () => {
    // A background task that never exits (a dev server, a watcher) keeps the
    // CLI alive without a result frame: the run has no terminal boundary and
    // the only thing the user sees is an unexplained wait until the 30-minute
    // idle-kill. Observed on run e79c7d5a1a72, cancelled by hand after 11
    // minutes with the reply text already complete.
    const prevIdleMs = process.env.ORKAS_LOCAL_AGENT_IDLE_MS;
    const prevIdleMin = process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS;
    process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS = '50';
    process.env.ORKAS_LOCAL_AGENT_IDLE_MS = '120';
    vi.useFakeTimers();
    try {
      mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
      let onEventCb: ((e: any) => void) | null = null;
      let resolveBackend!: () => void;
      let markBackendReady!: () => void;
      const backendReady = new Promise<void>((resolve) => { markBackendReady = resolve; });
      mockBackendImpl = async ({ onEvent }) => {
        onEventCb = onEvent;
        onEvent({ type: 'process-info', pid: 7, cwd: '/x', cmd: 'claude', args: [] });
        markBackendReady();
        await new Promise<void>(resolve => { resolveBackend = resolve; });
        onEvent({ type: 'done', status: 'completed', output: '', durationMs: 0 });
      };

      const runner = await loadRunner();
      const events: any[] = [];
      const promise = runner.run({
        uid: TEST_UID, cid: 'c', agentId: 'a',
        cli: 'claude', prompt: 'p', cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: e => events.push(e),
      });
      await backendReady;

      // Quiet with nothing outstanding — the heartbeat stays anonymous.
      await vi.advanceTimersByTimeAsync(250);
      const anonymous = events.filter(e => e.type === 'idle');
      expect(anonymous.length).toBeGreaterThanOrEqual(1);
      expect(anonymous.every(e => e.waitingOn === undefined)).toBe(true);

      // The task description is CLI-authored free text; it may quote the
      // absolute project path, which must not reach persisted history through
      // the wait label any more than through the status row itself.
      onEventCb!({
        type: 'status', status: 'background-running',
        taskId: 'bz0apow42', taskType: 'local_bash',
        message: 'Start Web dev server on :9000 in /Users/test/project/web',
      });
      const afterStart = events.filter(e => e.type === 'idle').length;
      await vi.advanceTimersByTimeAsync(250);
      const named = events.filter(e => e.type === 'idle').slice(afterStart);
      expect(named.length).toBeGreaterThanOrEqual(1);
      for (const e of named) {
        expect(e.waitingOn).toHaveLength(1);
        expect(e.waitingOn[0].taskId).toBe('bz0apow42');
        expect(e.waitingOn[0].label).toContain('Start Web dev server on :9000');
        expect(e.waitingOn[0].label).not.toContain('/Users/test');
      }
      const statusRow = events.find(e => e.type === 'status' && e.status === 'background-running');
      expect(statusRow?.message).toContain('Start Web dev server on :9000');
      expect(statusRow?.message).not.toContain('/Users/test');

      // Once the task closes, the wait goes back to being anonymous rather
      // than naming a task that is no longer holding anything.
      onEventCb!({ type: 'status', status: 'background-stopped', taskId: 'bz0apow42' });
      const afterStop = events.filter(e => e.type === 'idle').length;
      await vi.advanceTimersByTimeAsync(250);
      const cleared = events.filter(e => e.type === 'idle').slice(afterStop);
      expect(cleared.length).toBeGreaterThanOrEqual(1);
      expect(cleared.every(e => e.waitingOn === undefined)).toBe(true);

      resolveBackend();
      await vi.advanceTimersByTimeAsync(0);
      await promise;
    } finally {
      vi.useRealTimers();
      if (prevIdleMs === undefined) delete process.env.ORKAS_LOCAL_AGENT_IDLE_MS;
      else process.env.ORKAS_LOCAL_AGENT_IDLE_MS = prevIdleMs;
      if (prevIdleMin === undefined) delete process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS;
      else process.env.ORKAS_LOCAL_AGENT_IDLE_MIN_MS = prevIdleMin;
    }
  });

  it('spills oversized tool-event results and exposes only an opaque output ref', async () => {
    const { DEFAULT_INLINE_RESULT_TOKENS } = await import('../../../../src/main/util/tool-result-cap');
    // ASCII length past the token-aware spill budget (~4 chars per token).
    const big = 'X'.repeat(DEFAULT_INLINE_RESULT_TOKENS * 4 + 200);
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'process-info', pid: 1, cwd: '/x', cmd: 'claude', args: [] });
      // Tool-event with massive output — the runner must intercept and
      // spill this before it lands in events.jsonl or reaches the caller.
      onEvent({
        type: 'tool-event', tool: 'bash', callId: 'c1', phase: 'result', output: big,
      });
      onEvent({ type: 'done', status: 'completed', output: '', durationMs: 0 });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    expect(result.status).toBe('completed');

    const toolEvent = events.find(e => e.type === 'tool-event' && e.phase === 'result');
    expect(toolEvent).toBeDefined();
    expect(toolEvent.outputRef).toMatch(/^bash\.[0-9a-f]+$/);
    expect(toolEvent.outputPath).toBeUndefined();
    expect(typeof toolEvent.output).toBe('string');
    // Output is now the preview marker, not the full payload.
    expect(toolEvent.output.length).toBeLessThan(big.length);
    expect(toolEvent.output).toMatch(/<persisted-output/);
    // The full content remains machine-local; the cloud-safe event exposes no
    // absolute path and resolves through the content-addressed ref.
    const spillPath = path.join(
      tmpDir,
      TEST_UID,
      'local',
      'tool-results',
      `cli-claude-${result.runId}`,
      `${toolEvent.outputRef}.txt`,
    );
    expect(fs.existsSync(spillPath)).toBe(true);
    expect(fs.readFileSync(spillPath, 'utf8')).toBe(big);
    // Spill landed under the expected per-session directory shape:
    // <uid>/local/tool-results/cli-claude-<runId>/bash.<id>.txt (CLAUDE.md §5 — session_id
    // dropped uid prefix; user scoping comes from path root, not the filename)
    expect(JSON.stringify(toolEvent)).not.toContain(`cli-claude-${result.runId}`);
    expect(JSON.stringify(toolEvent)).not.toContain(tmpDir);
  });

  it('spills oversized structured Codex tool results before persisting the run log', async () => {
    const { DEFAULT_INLINE_RESULT_TOKENS } = await import('../../../../src/main/util/tool-result-cap');
    const structured = {
      rows: [
        { section: 'head', value: 'H'.repeat(DEFAULT_INLINE_RESULT_TOKENS * 4) },
        { section: 'middle', value: 'STRUCTURED_RESULT_MIDDLE_SENTINEL' },
        { section: 'tail', value: 'T'.repeat(DEFAULT_INLINE_RESULT_TOKENS * 4) },
      ],
    };
    const serialized = JSON.stringify(structured);
    mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '1.0.0' });
    mockCodexBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'tool-event', tool: 'mcp_read', callId: 'structured-1', phase: 'result', output: structured,
      });
      onEvent({ type: 'done', status: 'completed', output: '', durationMs: 0 });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-structured-codex', agentId: 'a',
      cli: 'codex', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    const toolEvent = events.find(e => e.type === 'tool-event' && e.phase === 'result');
    expect(typeof toolEvent.output).toBe('string');
    expect(toolEvent.output).toContain('<persisted-output');
    expect(toolEvent.outputRef).toMatch(/^mcp_read\.[0-9a-f]+$/);
    const spillPath = path.join(
      tmpDir,
      TEST_UID,
      'local',
      'tool-results',
      `cli-codex-${result.runId}`,
      `${toolEvent.outputRef}.txt`,
    );
    expect(fs.readFileSync(spillPath, 'utf8')).toBe(serialized);

    const eventPath = path.join(
      tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl',
    );
    const persistedText = fs.readFileSync(eventPath, 'utf8');
    expect(persistedText.length).toBeLessThan(serialized.length / 2);
    expect(persistedText).not.toContain('STRUCTURED_RESULT_MIDDLE_SENTINEL');
  });

  it('does not spill small tool-event outputs', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'tool-event', tool: 'bash', callId: 'c1', phase: 'result', output: 'small output' });
      onEvent({ type: 'done', status: 'completed', output: '', durationMs: 0 });
    };
    const runner = await loadRunner();
    const events: any[] = [];
    await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'claude', prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    const toolEvent = events.find(e => e.type === 'tool-event' && e.phase === 'result');
    expect(toolEvent.output).toBe('small output');
    expect(toolEvent.outputPath).toBeUndefined();
    expect(toolEvent.outputRef).toBeUndefined();
  });

  it('does not publish or persist inline PNG bytes from failed Codex generation', async () => {
    mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '1.2.3' });
    mockCodexBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'tool-event', tool: 'image_generation', callId: 'failed', phase: 'result',
        isError: true, output: PNG_1X1_BASE64 });
      onEvent({ type: 'done', status: 'completed', output: 'done' });
    };
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-image-error', agentId: 'a', cli: 'codex', prompt: 'image', cwd: tmpDir,
      signal: new AbortController().signal, onEvent: e => events.push(e),
    });
    expect(events.find(e => e.type === 'tool-event')).toMatchObject({ isError: true, phase: 'result' });
    expect(events.some(e => e.type === 'file-change')).toBe(false);
    const log = path.join(tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl');
    expect(fs.readFileSync(log, 'utf8')).not.toContain(PNG_1X1_BASE64);
  });

  it('materializes a real Codex Base64 image result before generic tool-result spill', async () => {
    mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '1.2.3' });
    mockCodexBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'tool-event', tool: 'image_generation', callId: 'image-1', phase: 'use', input: {},
      });
      onEvent({
        type: 'tool-event', tool: 'image_generation', callId: 'image-1', phase: 'result', output: PNG_1X1_BASE64,
      });
      onEvent({ type: 'done', status: 'completed', output: 'Image generated.', durationMs: 1 });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-codex-image', agentId: 'a',
      cli: 'codex', prompt: 'generate an image', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });

    expect(result.status).toBe('completed');
    const toolResultIndex = events.findIndex((event) => (
      event.type === 'tool-event' && event.tool === 'image_generation' && event.phase === 'result'
    ));
    const fileEventIndex = events.findIndex((event) => event.type === 'file-change');
    const doneIndex = events.findIndex((event) => event.type === 'done');
    expect(toolResultIndex).toBeGreaterThanOrEqual(0);
    expect(fileEventIndex).toBeGreaterThan(toolResultIndex);
    expect(doneIndex).toBeGreaterThan(fileEventIndex);
    expect(events[toolResultIndex]).toMatchObject({
      output: 'Generated PNG image (1×1, 68 bytes).',
    });
    expect(events[toolResultIndex].outputRef).toBeUndefined();
    expect(events[fileEventIndex]).toMatchObject({
      scope: 'conversation-media',
      source: 'image_generation',
      synthetic: true,
    });

    const generatedPath = events[fileEventIndex].paths[0];
    const layout = await import('../../../../src/main/util/project-layout');
    expect(path.dirname(generatedPath)).toBe(layout.chatAttachmentDirForConversation(TEST_UID, 'c-codex-image'));
    expect(path.basename(generatedPath)).toMatch(/^codex-generated-image(?:-.+)?\.png$/);
    expect(fs.readFileSync(generatedPath)).toEqual(Buffer.from(PNG_1X1_BASE64, 'base64'));

    const eventPath = path.join(
      tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl',
    );
    const persistedText = fs.readFileSync(eventPath, 'utf8');
    const persisted = persistedText.trim().split('\n').map(line => JSON.parse(line));
    expect(persisted.find((event) => event.type === 'file-change')).toMatchObject({
      paths: [generatedPath],
      scope: 'conversation-media',
      source: 'image_generation',
    });
    expect(persistedText).not.toContain(PNG_1X1_BASE64);
    expect(fs.existsSync(path.join(
      tmpDir, TEST_UID, 'local', 'tool-results', `cli-codex-${result.runId}`,
    ))).toBe(false);
  });

  it('reports a generated-image save failure without publishing an unowned file event', async () => {
    mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '1.2.3' });
    mockCodexBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'tool-event', tool: 'image_generation', callId: 'image-failed', phase: 'result', output: PNG_1X1_BASE64 });
      onEvent({ type: 'done', status: 'completed', output: 'Image generated.', durationMs: 1 });
    };
    const runner = await loadRunner();
    const nativeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const originalWrite = nativeFs.writeFileSync;
    const fault = vi.spyOn(nativeFs, 'writeFileSync').mockImplementation(((file: any, data: any, ...args: any[]) => {
      if (typeof file === 'string' && path.basename(file).startsWith('.generated-attachments.json.')) {
        originalWrite(file, '[');
        throw Object.assign(new Error('Controlled generated ownership failure'), { code: 'ENOSPC' });
      }
      return (originalWrite as any)(file, data, ...args);
    }) as any);
    syncBuiltinESMExports();
    const events: any[] = [];
    const cid = 'c-failed-generated-ownership';
    try {
      await runner.run({ uid: TEST_UID, cid, agentId: 'a', cli: 'codex', prompt: 'generate an image', cwd: tmpDir,
        signal: new AbortController().signal, onEvent: event => events.push(event) });
    } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    expect(events.find(event => event.type === 'tool-event' && event.callId === 'image-failed'))
      .toMatchObject({ error: 'generated_image_save_failed', output: 'Generated image could not be saved by Orkas.' });
    expect(events.filter(event => event.type === 'file-change')).toEqual([]);
    const attachments = await import('../../../../src/main/features/chat_attachments');
    expect(attachments.listAttachments(TEST_UID, cid)).toEqual([]);
    expect(attachments.listPendingAttachments(TEST_UID, cid)).toEqual([]);
  });

  it('keeps distinct same-size PNGs with matching headers and suppresses only exact replays', async () => {
    // Two 2x2 PNGs (red and green), identical header and encoded length.
    const red = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAHUlEQVR4AQESAO3/Af8AAP8AAAAAAgAAAAAAAAAAHxcCApxjUPQAAAAASUVORK5CYII=';
    const green = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAHUlEQVR4AQESAO3/AQD/AP8AAAAAAgAAAAAAAAAAHhgCAqFEc9EAAAAASUVORK5CYII=';
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      for (const batch of [[red, green], [red]]) {
        onEvent({ type: 'media-output', source: 'claude', callId: 'batch',
          items: batch.map(data => ({ data, mediaType: 'image/png', name: 'result.png' })) });
      }
      onEvent({ type: 'done', status: 'completed', output: 'done' });
    };
    const runner = await loadRunner();
    const files: string[] = [];
    await runner.run({
      uid: TEST_UID, cid: 'c-images', agentId: 'a', cli: 'claude', prompt: 'images', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => { if (e.type === 'file-change' && Array.isArray(e.paths)) files.push(...e.paths); },
    });
    expect(files.map(file => fs.readFileSync(file, 'base64'))).toEqual([red, green]);
  });

  it('distinguishes Windows drive-rooted media from unsupported URI schemes', async () => {
    const { resolveLocalMediaPath } = await import('../../../../src/main/features/local_agents/media');
    const cwd = 'C:\\work';
    for (const file of ['C:\\work\\result.png', 'c:/work/result.png']) {
      expect(resolveLocalMediaPath(file, cwd, path.win32)).toBe(file);
      expect(resolveLocalMediaPath(file, '/work', path.posix)).toBeUndefined();
    }
    for (const uri of ['C:relative.png', 'custom:result.png', 'javascript:alert(1)']) {
      expect(resolveLocalMediaPath(uri, cwd, path.win32)).toBeUndefined();
    }
  });

  it('delivers one workspace image across ACP path forms and rejects an existing outside file', async () => {
    const cwd = path.join(tmpDir, 'work');
    fs.mkdirSync(cwd);
    const file = path.join(cwd, 'image 1.png');
    const outside = path.join(tmpDir, 'outside.png');
    for (const target of [file, outside]) fs.writeFileSync(target, Buffer.from(PNG_1X1_BASE64, 'base64'));
    mockDetect.mockResolvedValue({ type: 'hermes', available: true, path: '/fake/hermes', version: '2026.4.11' });
    mockHermesBackendImpl = async ({ onEvent }) => {
      const paths = [file, file.replaceAll('\\', '/'), path.basename(file), pathToFileURL(file).href, outside];
      onEvent({ type: 'media-output', source: 'acp', callId: 'image', items: paths.map(uri => ({ uri })) });
      onEvent({ type: 'done', status: 'completed', output: 'done' });
    };
    const events: LocalEvent[] = [];
    await (await loadRunner()).run({
      uid: TEST_UID, cid: 'c-acp-image', agentId: 'a', cli: 'hermes', prompt: 'image', cwd,
      signal: new AbortController().signal, onEvent: e => events.push(e),
    });
    expect(events.find(e => e.type === 'media-output')).toMatchObject({ materializedCount: 1, rejectedCount: 1 });
    const files = events.filter(e => e.type === 'file-change').flatMap(e => e.paths as string[]);
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(file);
    expect(fs.readFileSync(files[0], 'base64')).toBe(PNG_1X1_BASE64);
    expect(remoteMediaDownloadMock.download).not.toHaveBeenCalled();
  });

  it('materializes CLI media privately, keeps safe remote images, and rejects paths outside cwd', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const outsidePath = path.join(path.dirname(tmpDir), `orkas-outside-${path.basename(tmpDir)}.png`);
    fs.writeFileSync(outsidePath, Buffer.from(PNG_1X1_BASE64, 'base64'));
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'media-output',
        source: 'claude',
        callId: 'image-2',
        items: [
          { data: PNG_1X1_BASE64, mediaType: 'image/png', name: '../result.png' },
          { uri: 'https://cdn.example/generated.webp?token=signed', mediaType: 'image/webp' },
          { uri: outsidePath, mediaType: 'image/png' },
          { uri: 'javascript:alert(1)' },
        ],
      });
      onEvent({ type: 'done', status: 'completed', output: '', durationMs: 1 });
    };

    try {
      const runner = await loadRunner();
      const events: any[] = [];
      const result = await runner.run({
        uid: TEST_UID, cid: 'c-claude-image', agentId: 'a',
        cli: 'claude', prompt: 'generate an image', cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: e => events.push(e),
      });

      expect(result.status).toBe('completed');
      expect(events.find(event => event.type === 'media-output')).toEqual({
        type: 'media-output',
        source: 'claude',
        callId: 'image-2',
        items: [{
          uri: 'https://cdn.example/generated.webp?token=signed',
          mediaType: 'image/webp',
          localName: 'cli-remote-06c6a1b1220c68fd1dc1c9a1.webp',
        }],
        materializedCount: 1,
        scheduledCount: 1,
        rejectedCount: 2,
      });
      const fileEvent = events.find(event => event.type === 'file-change');
      expect(fileEvent).toMatchObject({
        scope: 'conversation-media', source: 'cli_media_output', synthetic: true,
      });
      expect(path.basename(fileEvent.paths[0])).toMatch(/^result(?:-.+)?\.png$/);
      expect(fs.readFileSync(fileEvent.paths[0])).toEqual(Buffer.from(PNG_1X1_BASE64, 'base64'));

      const eventPath = path.join(
        tmpDir, TEST_UID, 'local', 'file_cache', 'local-agent-runs', result.runId, 'events.jsonl',
      );
      const persistedText = fs.readFileSync(eventPath, 'utf8');
      expect(persistedText).not.toContain(PNG_1X1_BASE64);
      expect(persistedText).not.toContain(outsidePath);
      expect(persistedText).not.toContain('javascript:');
      expect(persistedText).toContain('https://cdn.example/generated.webp?token=signed');
    } finally {
      fs.rmSync(outsidePath, { force: true });
    }
  });

  it('finishes the turn before serial background image/video downloads materialize stable conversation media', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const imageBytes = Buffer.from(PNG_1X1_BASE64, 'base64');
    const releases = new Map<string, () => void>();
    remoteMediaDownloadMock.download.mockImplementation(async (url: string, options: any) => {
      await new Promise<void>((resolve) => { releases.set(url, resolve); });
      const body = url.includes('/clip.mp4') ? MP4_FTYP : imageBytes;
      options.validate?.(body);
      return { status: 200, body };
    });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'media-output',
        source: 'claude',
        callId: 'media-remote',
        items: [
          { uri: 'https://8.8.8.8/generated.png?token=signed', mediaType: 'image/png' },
          { uri: 'https://8.8.4.4/clip.mp4?token=signed', mediaType: 'video/mp4' },
          { uri: 'http://127.0.0.1/private.png', mediaType: 'image/png' },
        ],
      });
      onEvent({ type: 'done', status: 'completed', output: '', durationMs: 1 });
    };

    const runner = await loadRunner();
    const layout = await import('../../../../src/main/util/project-layout');
    const messageFile = layout.conversationMessageReadFile(TEST_UID, 'c-remote-media');
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    fs.writeFileSync(messageFile, '{}\n');
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c-remote-media', agentId: 'a',
      cli: 'claude', prompt: 'generate media', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });

    expect(result.status).toBe('completed');
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });
    await vi.waitFor(() => expect(remoteMediaDownloadMock.download).toHaveBeenCalledTimes(1));
    const firstDownloadOptions = remoteMediaDownloadMock.download.mock.calls[0][1];
    expect(firstDownloadOptions.isAllowedDirectAddress('8.8.8.8')).toBe(true);
    expect(firstDownloadOptions.isAllowedDirectAddress('127.0.0.1')).toBe(false);
    const mediaEvent = events.find(event => event.type === 'media-output');
    expect(mediaEvent).toMatchObject({
      source: 'claude',
      callId: 'media-remote',
      materializedCount: 0,
      scheduledCount: 2,
      rejectedCount: 0,
      backgroundSkippedCount: 1,
    });
    expect(mediaEvent.items).toEqual([
      expect.objectContaining({
        uri: 'https://8.8.8.8/generated.png?token=signed',
        mediaType: 'image/png',
        localName: expect.stringMatching(/^cli-remote-[a-f0-9]{24}\.png$/),
      }),
      expect.objectContaining({
        uri: 'https://8.8.4.4/clip.mp4?token=signed',
        mediaType: 'video/mp4',
        localName: expect.stringMatching(/^cli-remote-[a-f0-9]{24}\.mp4$/),
      }),
      { uri: 'http://127.0.0.1/private.png', mediaType: 'image/png' },
    ]);
    expect(events.filter(event => event.type === 'file-change')).toHaveLength(0);

    releases.get('https://8.8.8.8/generated.png?token=signed')?.();
    await vi.waitFor(() => expect(remoteMediaDownloadMock.download).toHaveBeenCalledTimes(2));
    releases.get('https://8.8.4.4/clip.mp4?token=signed')?.();
    const attachmentDir = layout.chatAttachmentDirForConversation(TEST_UID, 'c-remote-media');
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(attachmentDir, mediaEvent.items[0].localName))).toBe(true);
      expect(fs.existsSync(path.join(attachmentDir, mediaEvent.items[1].localName))).toBe(true);
    });
    expect(fs.readFileSync(path.join(attachmentDir, mediaEvent.items[0].localName))).toEqual(imageBytes);
    expect(fs.readFileSync(path.join(attachmentDir, mediaEvent.items[1].localName))).toEqual(MP4_FTYP);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    await expect(runner.stopBackgroundRuns('already drained', 10)).resolves.toBe(0);
  });

  it('does not let a late background download recreate media after its conversation is deleted', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const imageBytes = Buffer.from(PNG_1X1_BASE64, 'base64');
    let release!: () => void;
    remoteMediaDownloadMock.download.mockImplementation(async (_url: string, options: any) => {
      await new Promise<void>((resolve) => { release = resolve; });
      options.validate?.(imageBytes);
      return { status: 200, body: imageBytes };
    });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'media-output',
        source: 'claude',
        items: [{ uri: 'https://8.8.8.8/deleted.png', mediaType: 'image/png' }],
      });
      onEvent({ type: 'done', status: 'completed', output: '' });
    };

    const runner = await loadRunner();
    const layout = await import('../../../../src/main/util/project-layout');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    const cid = 'c-deleted-background-media';
    const messageFile = layout.conversationMessageReadFile(TEST_UID, cid);
    const attachmentDir = layout.chatAttachmentDirForConversation(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    fs.writeFileSync(messageFile, '{}\n');

    const events: any[] = [];
    await runner.run({
      uid: TEST_UID, cid, agentId: 'a',
      cli: 'claude', prompt: 'generate image', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });
    await vi.waitFor(() => expect(remoteMediaDownloadMock.download).toHaveBeenCalledOnce());
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'completed' });

    fs.unlinkSync(messageFile);
    await attachments.purgeByCid(TEST_UID, cid);
    release();
    await new Promise<void>(resolve => { setImmediate(resolve); });

    expect(fs.existsSync(attachmentDir)).toBe(false);
    await expect(runner.stopBackgroundRuns('already drained', 10)).resolves.toBe(0);
  });

  it('cancels background media for one deleted conversation without touching another', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    const signals = new Map<string, AbortSignal>();
    remoteMediaDownloadMock.download.mockImplementation(async (url: string, options: any) => {
      signals.set(url, options.signal);
      await new Promise<never>((_resolve, reject) => {
        if (options.signal.aborted) reject(new Error('aborted'));
        else options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'media-output',
        source: 'claude',
        items: [{ uri: `https://8.8.8.8/${currentCid}.png`, mediaType: 'image/png' }],
      });
      onEvent({ type: 'done', status: 'completed', output: '' });
    };

    const runner = await loadRunner();
    const layout = await import('../../../../src/main/util/project-layout');
    let currentCid = 'c-delete-cancel-one';
    for (const cid of [currentCid, 'c-delete-cancel-two']) {
      currentCid = cid;
      const messageFile = layout.conversationMessageReadFile(TEST_UID, cid);
      fs.mkdirSync(path.dirname(messageFile), { recursive: true });
      fs.writeFileSync(messageFile, '{}\n');
      await runner.run({
        uid: TEST_UID, cid, agentId: 'a',
        cli: 'claude', prompt: 'generate image', cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: () => {},
      });
    }
    await vi.waitFor(() => expect(signals.size).toBe(2));

    expect(runner.cancelBackgroundMediaForConversation(TEST_UID, 'c-delete-cancel-one')).toBe(1);
    expect(signals.get('https://8.8.8.8/c-delete-cancel-one.png')?.aborted).toBe(true);
    expect(signals.get('https://8.8.8.8/c-delete-cancel-two.png')?.aborted).toBe(false);

    await runner.stopBackgroundRuns('test cleanup', 1_000);
  });

  it('aborts old-user media downloads synchronously when the active account changes', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    let downloadSignal: AbortSignal | undefined;
    remoteMediaDownloadMock.download.mockImplementation(async (_url: string, options: any) => {
      downloadSignal = options.signal;
      await new Promise<never>((_resolve, reject) => {
        if (options.signal.aborted) reject(new Error('aborted'));
        else options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'media-output',
        source: 'claude',
        items: [{ uri: 'https://8.8.8.8/account.png', mediaType: 'image/png' }],
      });
      onEvent({ type: 'done', status: 'completed', output: '' });
    };

    const runner = await loadRunner();
    const layout = await import('../../../../src/main/util/project-layout');
    const users = await import('../../../../src/main/features/users');
    const cid = 'c-account-background-media';
    const messageFile = layout.conversationMessageReadFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    fs.writeFileSync(messageFile, '{}\n');
    await runner.run({
      uid: TEST_UID, cid, agentId: 'a',
      cli: 'claude', prompt: 'generate image', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    await vi.waitFor(() => expect(downloadSignal).toBeDefined());

    users.activateUser('u2');

    expect(downloadSignal?.aborted).toBe(true);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    await expect(runner.stopBackgroundRuns('already drained', 10)).resolves.toBe(0);
    expect(fs.existsSync(layout.chatAttachmentDirForConversation(TEST_UID, cid))).toBe(false);
    users.activateUser(TEST_UID);
  });

  it('cancels and drains background media work during bounded app shutdown cleanup', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    let downloadSignal: AbortSignal | undefined;
    remoteMediaDownloadMock.download.mockImplementation(async (_url: string, options: any) => {
      downloadSignal = options.signal;
      await new Promise<never>((_resolve, reject) => {
        if (options.signal.aborted) reject(new Error('aborted'));
        else options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'media-output',
        source: 'claude',
        items: [{ uri: 'https://8.8.8.8/shutdown.png', mediaType: 'image/png' }],
      });
      onEvent({ type: 'done', status: 'completed', output: '' });
    };

    const runner = await loadRunner();
    const layout = await import('../../../../src/main/util/project-layout');
    const cid = 'c-shutdown-background-media';
    const messageFile = layout.conversationMessageReadFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    fs.writeFileSync(messageFile, '{}\n');
    await runner.run({
      uid: TEST_UID, cid, agentId: 'a',
      cli: 'claude', prompt: 'generate image', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    await vi.waitFor(() => expect(downloadSignal).toBeDefined());

    await expect(runner.stopBackgroundRuns('the app is quitting', 1_000)).resolves.toBe(1);

    expect(downloadSignal?.aborted).toBe(true);
    expect(fs.existsSync(layout.chatAttachmentDirForConversation(TEST_UID, cid))).toBe(false);
    await expect(runner.stopBackgroundRuns('already drained', 10)).resolves.toBe(0);
  });

  it('bounds one turn to four background media downloads', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({
        type: 'media-output',
        source: 'claude',
        items: Array.from({ length: 5 }, (_, index) => ({
          uri: `https://8.8.8.${index + 1}/generated-${index}.png`,
          mediaType: 'image/png',
        })),
      });
      onEvent({ type: 'done', status: 'completed', output: '' });
    };

    const runner = await loadRunner();
    const events: any[] = [];
    await runner.run({
      uid: TEST_UID, cid: 'c-bounded-background-media', agentId: 'a',
      cli: 'claude', prompt: 'generate images', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });

    expect(events.find(event => event.type === 'media-output')).toMatchObject({
      scheduledCount: 4,
      backgroundSkippedCount: 1,
    });
    await new Promise<void>(resolve => { setImmediate(resolve); });
    await runner.stopBackgroundRuns('test cleanup', 100);
  });

  it('shares one 128 MiB reservation budget across concurrent background media runs', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    remoteMediaDownloadMock.download.mockImplementation(async (_url: string, options: any) => {
      await new Promise<never>((_resolve, reject) => {
        if (options.signal.aborted) reject(new Error('aborted'));
        else options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    let pendingItems: Array<{ uri: string; mediaType: string }> = [];
    mockBackendImpl = async ({ onEvent }) => {
      onEvent({ type: 'media-output', source: 'claude', items: pendingItems });
      onEvent({ type: 'done', status: 'completed', output: '' });
    };

    const runner = await loadRunner();
    const layout = await import('../../../../src/main/util/project-layout');
    const runWith = async (cid: string, items: typeof pendingItems) => {
      pendingItems = items;
      const messageFile = layout.conversationMessageReadFile(TEST_UID, cid);
      fs.mkdirSync(path.dirname(messageFile), { recursive: true });
      fs.writeFileSync(messageFile, '{}\n');
      const events: any[] = [];
      await runner.run({
        uid: TEST_UID, cid, agentId: 'a',
        cli: 'claude', prompt: 'generate media', cwd: tmpDir,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
      });
      return events.find(event => event.type === 'media-output');
    };

    const first = await runWith('c-global-budget-one', [
      { uri: 'https://8.8.8.8/one.mp4', mediaType: 'video/mp4' },
      { uri: 'https://8.8.4.4/two.mp4', mediaType: 'video/mp4' },
    ]);
    const second = await runWith('c-global-budget-two', [
      { uri: 'https://1.1.1.1/three.png', mediaType: 'image/png' },
    ]);

    expect(first).toMatchObject({ scheduledCount: 2 });
    expect(first).not.toHaveProperty('backgroundSkippedCount');
    expect(second).toMatchObject({ scheduledCount: 0, backgroundSkippedCount: 1 });
    await expect(runner.stopBackgroundRuns('test cleanup', 1_000)).resolves.toBe(2);
  });

  it('rejects malformed, unsupported, oversized, and unsafe-dimension Codex image payloads', async () => {
    const runner = await loadRunner();
    expect(runner.decodeCodexGeneratedImageResult('completed')).toEqual({ ok: false, reason: 'not_image' });
    expect(runner.decodeCodexGeneratedImageResult('iVBORw0KGgo!!!')).toEqual({ ok: false, reason: 'malformed' });
    expect(runner.decodeCodexGeneratedImageResult('data:image/jpeg;base64,/9j/2Q==')).toEqual({
      ok: false, reason: 'unsupported_format',
    });
    expect(runner.decodeCodexGeneratedImageResult(PNG_1X1_BASE64, 16)).toEqual({
      ok: false, reason: 'too_large',
    });
    const unsafeDimensions = Buffer.from(PNG_1X1_BASE64, 'base64');
    unsafeDimensions.writeUInt32BE(20_000, 16);
    expect(runner.decodeCodexGeneratedImageResult(unsafeDimensions.toString('base64'))).toEqual({
      ok: false, reason: 'invalid_dimensions',
    });
  });

  it('rejects unregistered CLI types cleanly', async () => {
    const runner = await loadRunner();
    const events: any[] = [];
    const result = await runner.run({
      uid: TEST_UID, cid: 'c', agentId: 'a',
      cli: 'future_cli' as any, prompt: 'p', cwd: tmpDir,
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
    });
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/not implemented/);
  });

});



it.each(['completed', 'cancelled'] as const)('clears read-only run diagnostics after %s, preserving real activity across user waits', async status => {
  mockDetect.mockResolvedValue({ type: 'codex', available: true, path: '/fake/codex', version: '0.156.1' });
  const permissions = await import('../../../../src/main/features/local_agents/cli_permissions');
  const inputs = await import('../../../../src/main/features/local_agents/cli_user_input');
  let read: (() => any) | null = null;
  let captured: (() => any) | null = null;
  let now = Date.now();
  const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
  permissions._setBroadcastForTest((channel, payload: any) => {
    if (channel !== 'local-agent:permission') return;
    expect(read?.()).toMatchObject({ phase: 'waiting_approval', wait_elapsed_ms: 0 });
    now += 2000;
    expect(read?.()).toMatchObject({ phase: 'waiting_approval', wait_elapsed_ms: 2000, last_activity_age_ms: 2000 });
    queueMicrotask(() => permissions.respond(payload.request_id, 'allow_once'));
  });
  inputs._setBroadcastForTest((channel, payload: any) => {
    if (channel !== 'local-agent:user-input') return;
    expect(read?.()).toMatchObject({ phase: 'waiting_input', wait_elapsed_ms: 0, last_activity_age_ms: 2000 });
    void inputs.respond(payload.request_id, TEST_UID, { scope: ['Current'] });
  });
  mockCodexBackendImpl = async opts => {
    expect(read?.()).toMatchObject({ cli: 'codex', phase: 'unknown', last_activity_age_ms: null });
    opts.onEvent({ type: 'thinking', chars: 12 });
    expect(read?.()).toMatchObject({ phase: 'reasoning', last_activity_age_ms: 0 });
    await opts.requestPermission({ tool: 'command', command: 'npm test' });
    expect(read?.()).toMatchObject({ phase: 'reasoning', wait_elapsed_ms: null, last_activity_age_ms: 2000 });
    await opts.requestUserInput({ questions: [{ id: 'scope', question: 'Which scope?' }] });
    opts.onEvent({ type: 'thinking', synthetic: true, heartbeat: true });
    expect(read?.()).toMatchObject({ last_activity_age_ms: 2000 });
    opts.onActivity();
    expect(read?.()).toMatchObject({ last_activity_age_ms: 0 });
    opts.onEvent({ type: 'done', status, output: 'Done.' });
  };
  try {
    const result = await (await loadRunner()).run({ uid: TEST_UID, cid: 'diagnostic-waits', agentId: 'a',
      currentMessageId: 'request', cli: 'codex', prompt: 'Inspect.', cwd: tmpDir, permissionPolicy: 'ask',
      signal: new AbortController().signal, onEvent: () => {}, saveUserInput: async () => {},
      onDiagnostics: getter => { read = getter; if (getter) captured = getter; },
    });
    expect(result.status).toBe(status);
    expect(read).toBeNull();
    expect(captured?.()).toBeNull();
  } finally { permissions._resetForTest(); inputs._resetForTest(); date.mockRestore(); }
});

it('does not dispatch a CLI backend after pre-dispatch cancellation', async () => {
    mockDetect.mockResolvedValue({ type: 'claude', available: true, path: '/fake/claude', version: '2.0.0' });
    mockBackendImpl = vi.fn(async () => {});
    const runner = await loadRunner();
    const controller = new AbortController();
    controller.abort();
    await runner.run({ uid: TEST_UID, cid: 'c-cancel-before-start', agentId: 'PRIVATE_AGENT',
      cli: 'claude', prompt: 'task', cwd: tmpDir, signal: controller.signal, onEvent: () => {} });
    expect(mockBackendImpl).not.toHaveBeenCalled();
  });
