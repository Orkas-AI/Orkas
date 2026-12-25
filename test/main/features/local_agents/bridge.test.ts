import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedTexts: async (texts: string[]) => texts.map(() => {
    const v = new Array(512).fill(0);
    v[0] = 1;
    return v;
  }),
  embedQuery: async () => {
    const v = new Array(512).fill(0);
    v[0] = 1;
    return v;
  },
  closeEmbedder: () => {},
}));

// Re-importing the production logger for every isolated workspace leaves an
// electron-log file transport alive until the worker exits. On Windows that
// permanently locks the previous case's temp tree, so bridge behavior tests
// use a handle-free logger double.
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const bridgeConnectorMock = vi.hoisted(() => ({
  resolveVisibleConnectors: vi.fn(async () => [] as any[]),
  callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'connector result' }] })),
}));
const bridgeActionConfirmMock = vi.hoisted(() => ({
  request: vi.fn(async () => true),
}));
vi.mock('../../../../src/main/features/connectors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/connectors')>();
  return {
    ...actual,
    resolveVisibleConnectors: bridgeConnectorMock.resolveVisibleConnectors,
    callTool: bridgeConnectorMock.callTool,
  };
});
vi.mock('../../../../src/main/features/connectors/action_confirm', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/connectors/action_confirm')>(),
  requestActionConfirm: bridgeActionConfirmMock.request,
}));

const browserHost = vi.hoisted(() => ({
  openModelWebAssist: vi.fn(async (..._args: any[]): Promise<Record<string, unknown>> => ({ ok: true })),
  setModelWebAssistPageSize: vi.fn((..._args: any[]): Record<string, unknown> => ({ ok: true })),
}));
vi.mock('../../../../src/main/features/web_assist', () => browserHost);

// orkas-bridge host: socket auth + skills surface + KB scope + permission gate.
// Connector methods are covered by their own feature tests; here we pin the
// bridge-specific contracts (token, path discipline, scope plumbing, gating).

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;

const TEST_UID = 'u-bridge';
let tmpDir: string;
let prevWs: string | undefined;
let prevHome: string | undefined;

function customSkillsDir(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'skills');
}

function writeSkill(root: string, id: string, name: string, body = 'follow these steps') {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n${body}`);
}

/** Minimal NDJSON client against the bridge socket. */
function rpcOnce(socketPath: string, payload: Record<string, unknown>, timeoutMs = 4000): Promise<{ reply: unknown | null; closed: boolean }> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding('utf8');
    let buf = '';
    let settled = false;
    const finish = (reply: unknown | null, closed: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reply, closed });
    };
    const timer = setTimeout(() => finish(null, false), timeoutMs);
    socket.on('connect', () => socket.write(JSON.stringify(payload) + '\n'));
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        clearTimeout(timer);
        finish(JSON.parse(buf.slice(0, idx)), false);
      }
    });
    socket.on('close', () => { clearTimeout(timer); finish(null, true); });
    socket.on('error', () => { clearTimeout(timer); finish(null, true); });
  });
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bridge-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  prevHome = process.env.HOME;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  process.env.HOME = path.join(tmpDir, 'home');
  fs.mkdirSync(path.join(tmpDir, 'home'), { recursive: true });
  vi.resetModules();
  bridgeConnectorMock.resolveVisibleConnectors.mockReset();
  bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([]);
  bridgeConnectorMock.callTool.mockReset();
  bridgeConnectorMock.callTool.mockResolvedValue({
    content: [{ type: 'text', text: 'connector result' }],
  });
  bridgeActionConfirmMock.request.mockReset();
  bridgeActionConfirmMock.request.mockResolvedValue(true);
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  const kb = await import('../../../../src/main/features/kb_vector');
  const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
  // Project writes enqueue extraction and embedding after returning their
  // receipt. Settle those writers before closing their SQLite stores so a
  // late index job cannot reopen a handle during workspace cleanup.
  const projectLibrary = await import('../../../../src/main/features/project_library_indexer');
  await projectLibrary.drain(TEST_UID);
  kb.closeAllKb();
  cliPermissions._resetForTest();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  // Use the asynchronous retry path for temporary native files on Windows.
  await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function startTestBridge(opts: {
  projectId?: string;
  automaticTodoTarget?: import('../../../../src/main/features/project_task_record').AutomaticTodoTarget;
  workingDir?: string;
  onOutputsPublished?: (paths: string[], options?: import('../../../../src/main/util/output-publication').OutputPublicationOptions) => string[];
  signal?: AbortSignal;
  runId?: string;
  conversationTitle?: string;
  onPermissionWaitStart?: () => () => void;
  permissionPolicy?: 'inherit' | 'ask' | 'full_access';
  cli?: 'claude' | 'codex' | 'openclaw' | 'opencode' | 'hermes';
  onCallObserved?: (observation: any) => void;
} = {}) {
  const { startBridge } = await import('../../../../src/main/features/local_agents/bridge');
  return startBridge({
    uid: TEST_UID,
    cid: 'c1',
    agentId: 'a1',
    agentName: 'Agent One',
    conversationTitle: opts.conversationTitle,
    onPermissionWaitStart: opts.onPermissionWaitStart,
    onCallObserved: opts.onCallObserved,
    cli: opts.cli || 'codex',
    permissionPolicy: opts.permissionPolicy || 'ask',
    currentMessageId: 'current-message',
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    automaticTodoTarget: opts.automaticTodoTarget,
    workingDir: opts.workingDir,
    onOutputsPublished: opts.onOutputsPublished,
    signal: opts.signal,
    runId: opts.runId || `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
    configDir: path.join(tmpDir, 'rundir'),
    sandboxEnv: {
      ORKAS_NODE: TEST_NODE,
      ORKAS_BUNDLED_NODE: TEST_NODE,
      ORKAS_PC_DIR: process.cwd(),
      ORKAS_WORKSPACE_ROOT: tmpDir,
      ELECTRON_RUN_AS_NODE: '1',
    },
  });
}

async function seedGlobalKbFile(relPath: string, content = `${relPath} body`): Promise<void> {
  const kb = await import('../../../../src/main/features/kb_vector');
  const embedding = new Array(512).fill(0);
  embedding[0] = 1;
  await kb.upsertFile(TEST_UID, {
    relPath,
    kind: 'text',
    bytes: Buffer.byteLength(content, 'utf8'),
    mtime: 1,
    sha1: `sha-${relPath}`,
    chunks: [{ title: relPath, content, embedding }],
  });
}

async function seedCurrentConversation(): Promise<void> {
  const chats = await import('../../../../src/main/features/chats');
  const layout = await import('../../../../src/main/util/project-layout');
  await chats.createConversation(TEST_UID, {
    conversationId: 'c1',
    title: 'Current bridge chat',
  });
  const file = layout.conversationMessageFile(TEST_UID, 'c1');
  fs.writeFileSync(file, [
    {
      id: 'prior',
      ts: '2026-07-30T01:00:00.000Z',
      from: 'user',
      to: ['a1'],
      text: 'PUBLIC_PRIOR_CONTEXT',
      model_text: 'PRIVATE_MODEL_TEXT',
      process: [{ type: 'progress', text: 'PRIVATE_PROCESS_TEXT' }],
    },
    {
      id: 'hidden-dispatch',
      ts: '2026-07-30T01:01:00.000Z',
      from: 'commander',
      to: ['a1'],
      text: 'PRIVATE_DISPATCH_TEXT',
      dispatch: true,
    },
    {
      id: 'prior-runtime',
      ts: '2026-07-30T01:01:30.000Z',
      from: 'commander',
      to: ['user'],
      text: 'Earlier completed task',
      process: [{ type: 'event', event: { stream: 'runtime', data: {
        phase: 'end', duration_ms: 9000, provider_ms: 7000, tool_ms: 2000, hidden: 'PRIVATE_RUNTIME_DETAIL',
      } } }],
    },
    {
      id: 'current-message',
      ts: '2026-07-30T01:02:00.000Z',
      from: 'user',
      to: ['a1'],
      text: 'CURRENT_TRIGGER_TEXT',
    },
    {
      id: 'later',
      ts: '2026-07-30T01:03:00.000Z',
      from: 'commander',
      to: ['user'],
      text: 'LATER_CONCURRENT_TEXT',
    },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
}

describe('local_agents/bridge › auth + skills', () => {
  it('observes only authenticated executed calls without changing replies or capability grants', async () => {
    const observed:any[]=[];
    const bridge=await startTestBridge({onCallObserved:observation=>{observed.push(observation);if(observed.length===2)throw new Error('Observer failure');}});
    try{
      await rpcOnce(bridge.socketPath,{id:1,token:'wrong',method:'skills.list',params:{}});
      expect(observed).toEqual([]);
      const unknown=await rpcOnce(bridge.socketPath,{id:2,token:bridge.token,method:'not-granted',params:{}});
      expect((unknown.reply as any).ok).toBe(false);expect(observed).toEqual([]);
      for(const id of [3,4]){
        const result=await rpcOnce(bridge.socketPath,{id,token:bridge.token,method:'skills.list',params:{}});
        expect((result.reply as any).ok).toBe(true);
      }
      const rejected=await rpcOnce(bridge.socketPath,{id:5,token:bridge.token,method:'skills.read',params:{id:'absent'}});
      expect((rejected.reply as any).ok).toBe(false);
      expect(observed).toEqual([{method:'skills.list',params:{},ok:true},{method:'skills.list',params:{},ok:true},
        {method:'skills.read',params:{id:'absent'},ok:false}]);
    }finally{await bridge.close();}
  });

  it('requires an exact id for same-name private Skills and never falls back after the selected source disappears', async () => {
    const privateRoot = path.join(tmpDir, TEST_UID, 'cloud', 'agents', 'a1', 'private_skills');
    writeSkill(privateRoot, 'helper-a', 'Same helper', 'ONLY_A');
    writeSkill(privateRoot, 'helper-b', 'Same helper', 'ONLY_B');
    const bridge = await startTestBridge();
    const call = async (method: string, id: string) => (await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method, params: { id } })).reply as any;
    try {
      for (const method of ['skills.read', 'skills.run_info']) {
        expect(await call(method, 'Same helper')).toMatchObject({ ok: false, error: expect.stringMatching(/ambiguous/) });
        expect((await call(method, 'helper-a')).ok).toBe(true);
      }
      expect((await call('skills.read', 'helper-a')).result.skill_md).toContain('ONLY_A');
      const selected = path.join(privateRoot, 'helper-a');
      fs.renameSync(selected, `${selected}-removed`);
      for (const method of ['skills.read', 'skills.run_info']) expect((await call(method, 'helper-a')).ok).toBe(false);
      expect((await call('skills.read', 'helper-b')).result.skill_md).toContain('ONLY_B');
      fs.renameSync(`${selected}-removed`, selected);
      expect((await call('skills.read', 'helper-a')).result.skill_md).toContain('ONLY_A');
      const enabled = await import('../../../../src/main/features/component_enabled');
      enabled.setSkillEnabled(TEST_UID, 'helper-a', false);
      for (const method of ['skills.read', 'skills.run_info']) expect((await call(method, 'helper-a')).ok).toBe(false);
      enabled.setSkillEnabled(TEST_UID, 'helper-a', true);
      expect((await call('skills.read', 'helper-a')).result.skill_md).toContain('ONLY_A');
    } finally { await bridge.close(); }
  });

  it('rejects a listed Skill redirected to another source and recovers after its original directory is restored', async () => {
    writeSkill(customSkillsDir(), 'selected', 'Selected', 'ORIGINAL');
    writeSkill(path.join(tmpDir, 'foreign'), 'selected', 'Selected', 'FOREIGN');
    const bridge = await startTestBridge();
    const call = async (method: string) => (await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method, params: { id: 'selected' } })).reply as any;
    const root = path.join(customSkillsDir(), 'selected');
    try {
      expect((await call('skills.read')).result.skill_md).toContain('ORIGINAL');
      fs.renameSync(root, `${root}-original`);
      fs.symlinkSync(path.join(tmpDir, 'foreign', 'selected'), root, 'dir');
      for (const method of ['skills.read', 'skills.run_info']) {
        const result = await call(method);
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result)).not.toContain('FOREIGN');
      }
      fs.unlinkSync(root);
      fs.renameSync(`${root}-original`, root);
      expect((await call('skills.read')).result.skill_md).toContain('ORIGINAL');
    } finally { await bridge.close(); }
  });

  it('reads exact reference and binary template pages while rejecting traversal, symlinks and disabled resources', async () => {
    writeSkill(customSkillsDir(), 'bundle', 'bundle');
    const root = path.join(customSkillsDir(), 'bundle');
    fs.mkdirSync(path.join(root, 'references'));
    const body = '\uFEFF参考🙂'.repeat(15);
    fs.writeFileSync(path.join(root, 'references', 'guide.md'), body);
    const template = Buffer.from([0, 255, 12, 128, 42, 23, 87]);
    fs.writeFileSync(path.join(root, 'template.bin'), template);
    fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'FOREIGN');
    fs.symlinkSync(path.join(tmpDir, 'secret.txt'), path.join(root, 'outside.txt'));
    const bridge = await startTestBridge();
    const read = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: 1, token: bridge.token, method: 'skills.read', params: { id: 'bundle', ...params },
    })).reply as any;
    try {
      let offset: number | null = 0;
      let joined = '';
      for (let i = 0; offset !== null && i < 100; i++) {
        const reply = await read({ path: 'references/guide.md', offset, limit: 7 });
        expect(reply.ok).toBe(true);
        joined += reply.result.content;
        if (reply.result.next_offset !== null) expect(reply.result.next_offset).toBeGreaterThan(offset);
        offset = reply.result.next_offset;
      }
      expect(offset).toBeNull();
      expect(joined).toBe(body);
      const binary = await read({ path: 'template.bin', encoding: 'base64' });
      expect(Buffer.from(binary.result.content, 'base64')).toEqual(template);
      for (const resource of ['../secret.txt', 'outside.txt', '/etc/passwd', 'C:\\secret.txt', 'references/../../secret.txt']) {
        expect((await read({ path: resource })).ok).toBe(false);
      }
      expect((await read({ path: 'references' })).ok).toBe(false);
      const missing = await read({ path: 'references/missing.md' });
      expect(missing.ok).toBe(false);
      expect(missing.error).not.toContain(tmpDir);
      expect((await read({ offset: -1 })).ok).toBe(false);
      const enabled = await import('../../../../src/main/features/component_enabled');
      enabled.setSkillEnabled(TEST_UID, 'bundle', false);
      expect((await read({})).ok).toBe(false);
      const run = await rpcOnce(bridge.socketPath, { id: 2, token: bridge.token, method: 'skills.run_info', params: { id: 'bundle' } });
      expect((run.reply as any).ok).toBe(false);
    } finally { await bridge.close(); }
  });

  it('retrieves the complete connector output exactly once and isolates retained references by run and account', async () => {
    const visible = [{ instance: { id: 'service', display_name: 'Service' }, tools: [{ name: 'list', input_schema: {} }] }];
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue(visible as any);
    const body = '记录🙂'.repeat(25_000);
    bridgeConnectorMock.callTool.mockResolvedValue({ content: [{ type: 'text', text: body }] });
    const bridge = await startTestBridge();
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: 1, token: bridge.token, method: 'connectors.call', params,
    })).reply as any;
    let ref: string;
    try {
      const first = await call({ connector_id: 'service', tool_name: 'list' });
      expect(first.ok).toBe(true);
      ref = first.result.output_ref;
      expect(ref).toMatch(/^[a-f0-9]{32}$/);
      expect(JSON.stringify(first.result)).not.toContain(tmpDir);
      let joined = first.result.text;
      let offset = first.result.next_offset;
      for (let i = 0; offset !== null && i < 20; i++) {
        const next = await call({ action: 'read', output_ref: ref, offset });
        expect(next.ok).toBe(true);
        joined += next.result.text;
        if (next.result.next_offset !== null) expect(next.result.next_offset).toBeGreaterThan(offset);
        offset = next.result.next_offset;
      }
      expect(offset).toBeNull();
      const connectors = await import('../../../../src/main/features/connectors');
      expect(joined).toBe(connectors.stringifyMcpResult({ content: [{ type: 'text', text: body }] }));
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(1);
      expect((await call({ action: 'read', output_ref: ref, offset: -1 })).ok).toBe(false);
      expect((await call({ action: 'read', output_ref: '../secret' })).ok).toBe(false);
      expect((await call({ action: 'read', output_ref: ref, tool_name: 'delete' })).ok).toBe(false);
      bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([]);
      expect((await call({ action: 'read', output_ref: ref })).ok).toBe(false);
      bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{ ...visible[0], instance: { ...visible[0].instance, created_at: 'replacement-account' } }] as any);
      expect((await call({ action: 'read', output_ref: ref })).ok).toBe(false);
      bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue(visible as any);
      const users = await import('../../../../src/main/features/users');
      users.activateUser('other');
      expect((await call({ action: 'read', output_ref: ref })).ok).toBe(false);
      users.activateUser(TEST_UID);
    } finally { await bridge.close(); }
    expect(fs.existsSync(path.join(tmpDir, 'rundir', '.orkas-bridge-results'))).toBe(false);
    const next = await startTestBridge();
    try {
      const stale = await rpcOnce(next.socketPath, { id: 1, token: next.token, method: 'connectors.call', params: { action: 'read', output_ref: ref! } });
      expect((stale.reply as any).ok).toBe(false);
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(1);
    } finally { await next.close(); }
  });

  it('reports that the connector completed when result retention fails without replaying it', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'service', display_name: 'Service' }, tools: [{ name: 'list', input_schema: {} }],
    }] as any);
    bridgeConnectorMock.callTool.mockResolvedValue({ content: [{ type: 'text', text: 'large result'.repeat(12_000) }] });
    const bridge = await startTestBridge();
    // A non-directory at the private spool location makes persistence fail.
    fs.writeFileSync(path.join(tmpDir, 'rundir', '.orkas-bridge-results'), 'unavailable');
    try {
      const reply = (await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'connectors.call', params: { connector_id: 'service', tool_name: 'list' } })).reply as any;
      expect(reply).toMatchObject({ ok: true, result: { execution_completed: true, result_unavailable: true } });
      expect(reply.result.error).toContain('Do not repeat');
      expect(reply.result.error).not.toContain(tmpDir);
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(1);
    } finally { await bridge.close(); }
  });

  it.each([false, true])('preserves connector failure status through inline and retained reads (large=%s)', async large => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'service', display_name: 'Service' }, tools: [{ name: 'list', input_schema: {} }],
    }] as any);
    const text = large ? 'Operation rejected. '.repeat(12_000) : 'Permission denied for this operation.';
    bridgeConnectorMock.callTool.mockResolvedValue({ isError: true, content: [{ type: 'text', text }] });
    const bridge = await startTestBridge();
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: 1, token: bridge.token, method: 'connectors.call', params,
    })).reply as any;
    try {
      const result = (await call({ connector_id: 'service', tool_name: 'list' })).result;
      expect(result.isError).toBe(true);
      if (large) {
        expect(result.output_ref).toBeTruthy();
        const page = (await call({ action: 'read', output_ref: result.output_ref, offset: result.next_offset })).result;
        expect(page.isError).toBe(true);
      } else expect(result.text).toBe(text);
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledOnce();
    } finally { await bridge.close(); }
  });

  it('reads and retries pages of an approved sensitive action without repeating approval or its side effect', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' }, tools: [{ name: 'GMAIL_SEND_EMAIL', input_schema: {} }],
    }] as any);
    const receipt = 'Sent once.🙂'.repeat(12_000);
    const sent: unknown[] = [];
    bridgeConnectorMock.callTool.mockImplementation(async (...args: unknown[]) => {
      sent.push(args);
      return { content: [{ type: 'text', text: receipt }] };
    });
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('workspace_approval');
    const bridge = await startTestBridge();
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'connectors.call', params })).reply as any;
    try {
      const first = await call({ connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: { recipient_email: 'fixture@example.test', body: 'Fixture only' } });
      expect(first.ok).toBe(true);
      const ref = first.result.output_ref;
      const read = { action: 'read', output_ref: ref, offset: first.result.next_offset };
      const second = await call(read);
      expect(second.ok).toBe(true);
      expect((await call(read)).result).toEqual(second.result);
      expect((await call({ ...read, offset: Number.MAX_SAFE_INTEGER })).ok).toBe(false);
      let joined = first.result.text + second.result.text;
      let offset = second.result.next_offset;
      for (let i = 0; offset !== null && i < 20; i++) {
        const page = await call({ action: 'read', output_ref: ref, offset });
        expect(page.ok).toBe(true);
        joined += page.result.text;
        offset = page.result.next_offset;
      }
      expect(offset).toBeNull();
      expect(joined).toBe(receipt);
      expect(sent).toHaveLength(1);
      expect(bridgeActionConfirmMock.request).toHaveBeenCalledTimes(1);
    } finally { await bridge.close(); }
  });

  it.each(['account-switch', 'stopped-run'] as const)('rejects memory reads and writes after %s without changing either account', async (change) => {
    const memory = await import('../../../../src/main/features/memory');
    const users = await import('../../../../src/main/features/users');
    const projects = await import('../../../../src/main/features/projects');
    const created = await projects.createProject(TEST_UID, 'Memory boundary');
    if (!created.ok) throw new Error('fixture failed');
    const pid = created.project.project_id;
    memory.addEntry(TEST_UID, 'user', 'Original preference');
    memory.addEntry('other-account', 'user', 'Other preference');
    memory.addEntry(TEST_UID, { project: pid }, 'Original decision');
    const controller = new AbortController();
    const bridge = await startTestBridge({ signal: controller.signal, projectId: pid });
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'memory.agent', params })).reply as any;
    try {
      expect((await call({ action: 'list', target: 'user' })).result.entries.map((e: any) => e.summary)).toEqual(['Original preference']);
      const revision = memory.listEntries(TEST_UID, { project: pid }).revision;
      if (change === 'account-switch') users.activateUser('other-account');
      else controller.abort();
      for (const params of [{ action: 'list', target: 'user' }, { action: 'search', target: 'user', query: 'preference' },
        { action: 'add', target: 'project', content: 'late write' },
        { action: 'batch', target: 'project', operations: [{ action: 'remove', old_text: 'Original decision' }], expected_revision: revision }]) {
        const reply = await call(params);
        expect(reply.ok).toBe(false);
        expect(JSON.stringify(reply)).not.toContain('preference');
      }
      expect(memory.listEntries(TEST_UID, 'user').entries).toEqual(['Original preference']);
      expect(memory.listEntries('other-account', 'user').entries).toEqual(['Other preference']);
      expect(memory.listEntries(TEST_UID, { project: pid }).entries).toEqual(['Original decision']);
      expect(memory.listEntries('other-account', { project: pid }).entries).toEqual([]);
    } finally { users.activateUser(TEST_UID); await bridge.close(); }
  });

  it('uses the host publication selector and rejects foreign paths and stopped runs without changing selection', async () => {
    const workspace = path.join(tmpDir, 'work');
    fs.mkdirSync(workspace);
    const output = path.join(workspace, 'report.txt');
    fs.writeFileSync(output, 'report');
    const selected: string[][] = [];
    const controller = new AbortController();
    const bridge = await startTestBridge({ workingDir: workspace, signal: controller.signal, onOutputsPublished: (paths, options) => {
      const prior = path.join(workspace, 'prior.txt');
      if (paths.includes(prior)) options?.rejections?.set(prior, 'creation_not_verified');
      const accepted = paths.filter((p) => p === output);
      selected.push(accepted);
      return accepted;
    } });
    const publish = async (paths: string[]) => (await rpcOnce(bridge.socketPath, {
      id: 1, token: bridge.token, method: 'publish_outputs', params: { paths },
    })).reply as any;
    try {
      const receipt = (await publish(['report.txt', './report.txt', 'prior.txt'])).result;
      expect(receipt).toMatchObject({ evidence_scope: 'turn_output_selection', selection_complete: false,
        published: 1, requested: 2, outputs: [{ path: output }],
        rejected: [{ index: 2, reason: 'creation_not_verified' }] });
      expect(JSON.stringify(receipt)).not.toContain('prior.txt');
      expect(receipt.outputs).toHaveLength(1);
      expect(decodeURIComponent(new URL(receipt.outputs[0].url).pathname).replace(/^\/(?=[A-Za-z]:\/)/, '')).toBe(output.replace(/\\/g, '/'));
      expect((await publish(['../secret'])).ok).toBe(false);
      expect(await publish(['unknown.txt'])).toMatchObject({ ok: true, result: {
        published: 0, requested: 1, outputs: [], status: 'incomplete', rejected: [{ index: 0, reason: 'not_eligible' }],
      } });
      expect((await publish([])).result).toMatchObject({ evidence_scope: 'turn_output_selection',
        selection_complete: true, published: 0, requested: 0, outputs: [] });
      controller.abort();
      expect((await publish(['report.txt'])).ok).toBe(false);
      expect(selected).toEqual([[output], [], []]);
      expect(fs.readFileSync(output, 'utf8')).toBe('report');
    } finally { await bridge.close(); }
  });
  it('reads live tasks and persists executor status updates while rejecting scope overrides and invalid writes', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const project = await projects.createProject(TEST_UID, 'Backlog');
    const other = await projects.createProject(TEST_UID, 'Other');
    if (!project.ok || !other.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    const foreign = await tasks.createTask(TEST_UID, other.project.project_id, { content: 'foreign task' });
    const foreignAccount = await projects.createProject('other-account', 'Private');
    if (!foreign.ok || !foreignAccount.ok) throw new Error('foreign fixture failed');
    const privateTask = await tasks.createTask('other-account', foreignAccount.project.project_id, { content: 'private' });
    if (!privateTask.ok) throw new Error('private task fixture failed');
    const bridge = await startTestBridge({ projectId: pid });
    let id = 0;
    const read = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: ++id, token: bridge.token, method: 'todo_tasks', params,
    })).reply as any;
    try {
      expect(bridge.capabilities).toEqual(expect.arrayContaining(['tasks.read', 'tasks.write']));
      expect((await read({ action: 'list' })).result).toMatchObject({ tasks: [], next_offset: null });
      const creation = await read({ action: 'create', content: 'first\nfull detail' });
      expect(creation.ok).toBe(true);
      const created = creation.result;
      expect(await tasks.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ content: 'first\nfull detail' });
      expect(await tasks.getTask(TEST_UID, pid, created.task.id)).not.toHaveProperty('origin_cid');
      const duplicate = await read({ action: 'create', content: 'first\nfull detail' });
      expect(duplicate.result).toMatchObject({ alreadyExists: true, task: { id: created.task.id, content: 'first\nfull detail' } });
      if (!created.ok) throw new Error('task fixture failed');
      await tasks.createTask(TEST_UID, pid, { content: 'second', depends_on: [created.task.id] });
      const first = await read({ action: 'list', limit: 1 });
      expect(first.ok).toBe(true);
      expect(first.result.tasks).toHaveLength(1);
      expect(first.result.next_offset).toBe(1);
      const second = await read({ action: 'list', offset: first.result.next_offset, limit: 1 });
      expect(second.result.next_offset).toBeNull();
      const all = [...first.result.tasks, ...second.result.tasks];
      expect(all).toEqual(expect.arrayContaining([
        expect.objectContaining({ content: 'first\nfull detail' }),
        expect.objectContaining({ content: 'second', depends_on: [created.task.id] }),
      ]));
      expect((await read({ action: 'update', task_id: created.task.id, status: 'review' })).ok).toBe(true);
      expect((await read({ action: 'list' })).result.tasks).toContainEqual(expect.objectContaining({ id: created.task.id, status: 'review' }));
      const filtered = (await read({ action: 'list', status: 'review', limit: 1 })).result;
      expect(filtered).toMatchObject({ total: 1, next_offset: null, tasks: [{ id: created.task.id }], progress: { total: 2 } });
      expect(filtered.tasks[0]).not.toHaveProperty('detail');
      expect((await read({ action: 'get', task_id: created.task.id })).result.task).toMatchObject({ content: 'first\nfull detail' });
      const defaultPage = (await read({ action: 'list' })).result;
      for (const limit of [0, 51]) {
        const normalizedPage = await read({ action: 'list', limit });
        expect(normalizedPage.ok).toBe(true);
        expect(normalizedPage.result).toEqual(defaultPage);
      }
      for (const params of [
        { action: 'create', content: 'forbidden', project: other.project.project_id },
        { action: 'create', content: 'forbidden', userId: 'other-account' },
        { action: 'create', content: 'forbidden', project: '__global__' },
        { action: 'update', task_id: created.task.id, status: 'done', content: '' },
        { action: 'update', task_id: created.task.id, owner: 'another-agent' },
        { action: 'update', task_id: created.task.id, status: 'invalid' },
        ...['blocked', 'cancelled', 'in_progress', 'in_review'].flatMap(status => [
          { action: 'update', task_id: created.task.id, status },
          { action: 'create', content: 'Removed state', status },
        ]),
        { action: 'complete', task_id: created.task.id, project: other.project.project_id },
        { action: 'complete', task_id: created.task.id, userId: 'other-account' },
        { action: 'complete', task_id: foreign.task.id },
        { action: 'complete', task_id: privateTask.task.id },
        { action: 'get', task_id: foreign.task.id },
        { action: 'get', task_id: privateTask.task.id },
        { action: 'get', task_id: created.task.id, project: other.project.project_id },
        { action: 'list', project: other.project.project_id },
        { action: 'list', userId: 'another-user' },
        { action: 'list', offset: -1 },
        { action: 'list', limit: '51' },
        { action: 'list', limit: 1.5 },
      ]) expect((await read(params)).ok).toBe(false);
      expect(await tasks.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ status: 'review', content: 'first\nfull detail' });
      expect((await tasks.getTask(TEST_UID, other.project.project_id, foreign.task.id))?.status).toBe('todo');
      expect((await tasks.getTask('other-account', foreignAccount.project.project_id, privateTask.task.id))?.status).toBe('todo');
      expect((await read({ action: 'complete', task_id: created.task.id })).ok).toBe(true);
      expect(await tasks.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ status: 'done' });
      expect(await tasks.getTask(TEST_UID, pid, created.task.id)).not.toHaveProperty('origin_cid');
      expect((await read({ action: 'update', task_id: created.task.id, content: 'Edited in CLI\nUpdated detail', owner: '' })).ok).toBe(true);
      expect(await tasks.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ content: 'Edited in CLI\nUpdated detail', status: 'done' });
      expect(await tasks.getTask(TEST_UID, pid, created.task.id)).not.toHaveProperty('origin_cid');
      expect(await tasks.listTasks(TEST_UID, '')).toEqual([]);
      await projects.deleteProject(TEST_UID, pid);
      expect((await read({ action: 'list' })).ok).toBe(false);
      expect((await read({ action: 'complete', task_id: created.task.id })).ok).toBe(false);
    } finally { await bridge.close(); }
    const unbound = await startTestBridge();
    try {
      expect(unbound.capabilities).toContain('tasks.read');
      const denied = await rpcOnce(unbound.socketPath, {
        id: 1, token: unbound.token, method: 'todo_tasks', params: { action: 'list' },
      });
      expect((denied.reply as any)).toMatchObject({ ok: true, result: { tasks: [] } });
    } finally { await unbound.close(); }
  });

  it('allows a CLI auto-advance run to submit its to-do for review without completing it', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const project = await projects.createProject(TEST_UID, 'Delivery');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    const target = await tasks.createTask(TEST_UID, pid, { content: 'Check the delivery', status: 'progress' });
    const other = await tasks.createTask(TEST_UID, pid, { content: 'Independent work', status: 'review' });
    if (!target.ok || !other.ok) throw new Error('to-do fixture failed');
    const taskId = target.task.id;
    const bridge = await startTestBridge({ projectId: pid, automaticTodoTarget: { project_id: pid, task_id: taskId } });
    let id = 0;
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: ++id, token: bridge.token, method: 'todo_tasks', params,
    })).reply;
    try {
      expect(await call({ action: 'update', task_id: taskId, status: 'review', note: 'Ready for review' }))
        .toMatchObject({ ok: true });
      for (const change of [{ action: 'complete' }, { action: 'update', status: 'done' }]) {
        expect(await call({ ...change, task_id: taskId, note: 'Overwrite the review note' }))
          .toMatchObject({ ok: false, error: expect.stringMatching(/submit.*review/i) });
      }
      expect(await tasks.getTask(TEST_UID, pid, taskId)).toMatchObject({ status: 'review', note: 'Ready for review' });
      expect(await call({ action: 'complete', task_id: other.task.id })).toMatchObject({ ok: true });
      expect(await tasks.getTask(TEST_UID, pid, other.task.id)).toMatchObject({ status: 'done' });
      expect(await tasks.decideReview(TEST_UID, pid, taskId, 'approved')).toMatchObject({ ok: true });
      expect(await tasks.getTask(TEST_UID, pid, taskId)).toMatchObject({ status: 'done' });
    } finally { await bridge.close(); }
  });

  it('returns the same host execution facts to native Agents and the CLI without treating progress or a shared conversation as activity', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const tb = await import('../../../../src/main/features/group_chat/task_board');
    const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
    tb._resetForTest();
    const project = await projects.createProject(TEST_UID, 'Execution visibility');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    const first = await tasks.createTask(TEST_UID, pid, { content: 'Active item', status: 'progress', origin_cid: 'c1' });
    const other = await tasks.createTask(TEST_UID, pid, { content: 'Unlinked item', status: 'progress', origin_cid: 'c1' });
    if (!first.ok || !other.ok) throw new Error('task fixture failed');
    const native = createProjectTasksHandler(TEST_UID, pid, 'c1', new Map(), { actorId: 'a1' });
    const bridge = await startTestBridge({ projectId: pid });
    let id = 0;
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: ++id, token: bridge.token, method: 'todo_tasks', params,
    })).reply as any;
    try {
      expect((await call({ action: 'list' })).result.tasks.every((task: any) => task.is_running === null)).toBe(true);
      const run = await tb.createTask(TEST_UID, 'c1', {
        assignee: 'a1', instruction: 'Execute', createdBy: 'commander', running: true,
        backlogTask: { project_id: pid, task_id: first.task.id },
      });
      const cli = (await call({ action: 'list' })).result.tasks;
      expect(cli).toEqual((await native.list()).tasks);
      expect(cli.find((task: any) => task.id === first.task.id)).toMatchObject({ is_running: true, is_current_run: true });
      expect(cli.find((task: any) => task.id === other.task.id)).toMatchObject({ is_running: null, is_current_run: false });
      const forged = await call({ action: 'update', task_id: other.task.id, is_running: true, status: 'done' });
      expect(forged.ok).toBe(false);
      expect((await tasks.getTask(TEST_UID, pid, other.task.id))?.status).toBe('progress');
      await tb.finishTask(TEST_UID, 'c1', run.task_id, 'failed');
      expect((await call({ action: 'list' })).result.tasks.find((task: any) => task.id === first.task.id))
        .toMatchObject({ status: 'progress', is_running: false, is_current_run: false });
      expect((await native.list()).tasks).toEqual((await call({ action: 'list' })).result.tasks);
    } finally {
      await bridge.close();
      tb._resetForTest();
    }
  });

  it('resolves CLI task owners inside the bound project and rejects owner lookup after an account switch', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const paths = await import('../../../../src/main/paths');
    const users = await import('../../../../src/main/features/users');
    for (const [id, name] of [['aaa111bbb222', 'Backend Dev'], ['ccc333ddd444', 'Reviewer']]) {
      const dir = paths.agentDir(TEST_UID, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: id, name, description: 'agent', workflow: 'work', created_at: 't', updated_at: 't' }));
    }
    const project = await projects.createProject(TEST_UID, 'CLI owners');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    await projects.addAgentBinding(TEST_UID, pid, 'aaa111bbb222');
    const bridge = await startTestBridge({ projectId: pid });
    let id = 0;
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: ++id, token: bridge.token, method: 'todo_tasks', params,
    })).reply as any;
    try {
      const created = await call({ action: 'create', content: 'Assigned work', owner: 'backenddev' });
      expect(created.ok).toBe(true);
      const tid = created.result.task.id;
      expect(await tasks.getTask(TEST_UID, pid, tid)).toMatchObject({ owner_agent: 'Backend Dev', owner_agent_id: 'aaa111bbb222' });
      expect(await tasks.getTask(TEST_UID, pid, tid)).not.toHaveProperty('origin_cid');
      expect((await call({ action: 'update', task_id: tid, owner: 'Reviewer', content: 'Must not apply' })).ok).toBe(false);
      expect((await tasks.getTask(TEST_UID, pid, tid))?.content).toBe('Assigned work');
      expect((await call({ action: 'update', task_id: tid, owner: '' })).ok).toBe(true);
      expect(await tasks.getTask(TEST_UID, pid, tid)).not.toHaveProperty('owner_agent_id');
      users.activateUser('other-account');
      expect((await call({ action: 'update', task_id: tid, owner: 'Backend Dev' })).ok).toBe(false);
      expect(await tasks.getTask(TEST_UID, pid, tid)).not.toHaveProperty('owner_agent_id');
    } finally { await bridge.close(); }
  });

  it('shares native summary pagination and retrieves full multilingual details through get', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const project = await projects.createProject(TEST_UID, 'Large backlog');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    const detail = '待办内容'.repeat(500);
    for (let index = 0; index < 55; index++) {
      expect((await tasks.createTask(TEST_UID, pid, { content: `task ${index}-${'长'.repeat(180)}\n${detail}`, status: index % 2 ? 'todo' : 'done' })).ok).toBe(true);
    }
    const bridge = await startTestBridge({ projectId: pid });
    try {
      const received: any[] = [];
      let offset: number | null = 0;
      let pages = 0;
      do {
        const { reply } = await rpcOnce(bridge.socketPath, {
          id: ++pages, token: bridge.token, method: 'todo_tasks',
          params: { action: 'list', offset, limit: 50 },
        });
        expect((reply as any).ok).toBe(true);
        const page = (reply as any).result;
        expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThan(33_000);
        expect(page.progress.total).toBe(55);
        expect(page.tasks.length).toBeGreaterThan(0);
        for (const task of page.tasks) {
          expect(task).not.toHaveProperty('detail');
          expect(task.content).toContain(detail);
          expect(task).not.toHaveProperty('owner_agent_id');
        }
        received.push(...page.tasks);
        expect(pages).toBeLessThanOrEqual(55);
        if (page.next_offset !== null) expect(page.next_offset).toBe(offset! + page.tasks.length);
        offset = page.next_offset;
      } while (offset !== null);
      expect(pages).toBeGreaterThan(1);
      const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
      const native = createProjectTasksHandler(TEST_UID, pid, 'c1', new Map());
      const firstNativePage = await native.list();
      expect(firstNativePage.total).toBe(55);
      expect(firstNativePage.next_offset).toBe(firstNativePage.tasks.length);
      expect(firstNativePage.tasks.length).toBeGreaterThan(0);
      expect(firstNativePage.tasks.length).toBeLessThanOrEqual(20);
      expect(await native.list({ status: 'review' })).toMatchObject({ tasks: [], total: 0, next_offset: null, progress: { total: 55 } });
      expect(await native.list({ status: 'done', offset: 28 })).toMatchObject({ tasks: [], total: 28, next_offset: null });
      expect(await native.list({ offset: 999 })).toMatchObject({ tasks: [], total: 55, next_offset: null });
      const nativePage = await native.list({ offset: 50, limit: 50 });
      expect(nativePage.tasks.map(task => task.id)).toEqual(received.slice(50, 50 + nativePage.tasks.length).map(task => task.id));
      const full = await rpcOnce(bridge.socketPath, {
        id: 100, token: bridge.token, method: 'todo_tasks', params: { action: 'get', task_id: received[0].id },
      });
      expect((full.reply as any).result.task.content).toBe(received[0].content);
      expect((full.reply as any).result).toEqual(await native.get(received[0].id));
      expect(received).toHaveLength(55);
      expect(new Set(received.map((task) => task.id)).size).toBe(55);
    } finally { await bridge.close(); }
  });

  it('rejects a wrong token by destroying the connection (no error oracle)', async () => {
    const bridge = await startTestBridge();
    try {
      const r = await rpcOnce(bridge.socketPath, { id: 1, token: 'x'.repeat(48), method: 'skills.list', params: {} });
      expect(r.reply).toBeNull();
      expect(r.closed).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it('serves skills.list and skills.read for a listed skill', async () => {
    writeSkill(customSkillsDir(), 'my-skill', 'my-skill', 'the body');
    const bridge = await startTestBridge();
    try {
      const list = await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'skills.list', params: {} });
      const skills = (list.reply as any).result.skills;
      expect(skills.map((s: any) => s.id)).toContain('my-skill');

      const read = await rpcOnce(bridge.socketPath, { id: 2, token: bridge.token, method: 'skills.read', params: { id: 'my-skill' } });
      expect((read.reply as any).ok).toBe(true);
      expect((read.reply as any).result.skill_md).toContain('the body');
    } finally {
      await bridge.close();
    }
  });

  it('repairs a legacy disabled name before exposing canonical marketplace skills', async () => {
    const marketplaceRoot = path.join(tmpDir, TEST_UID, 'local', 'marketplace', 'skills');
    writeSkill(marketplaceRoot, '74e05fe08cc5', 'agent-browser');
    const enabled = await import('../../../../src/main/features/component_enabled');
    enabled.setSkillEnabled(TEST_UID, 'agent-browser', false);

    const bridge = await startTestBridge();
    try {
      const list = await rpcOnce(bridge.socketPath, {
        id: 21, token: bridge.token, method: 'skills.list', params: {},
      });

      expect((list.reply as any).result.skills.map((skill: any) => skill.id)).not.toContain('74e05fe08cc5');
      expect(bridge.getSkillDisplayName('74e05fe08cc5')).toBeNull();
      expect(enabled.readEnabledMap(TEST_UID).skills).toEqual({ '74e05fe08cc5': false });
    } finally {
      await bridge.close();
    }
  });

  it('skills.read refuses ids that are not in the listing (no generic file reads)', async () => {
    writeSkill(customSkillsDir(), 'real', 'real');
    const bridge = await startTestBridge();
    try {
      const r = await rpcOnce(bridge.socketPath, {
        id: 3, token: bridge.token, method: 'skills.read', params: { id: '../../users.json' },
      });
      expect((r.reply as any).ok).toBe(false);
      expect((r.reply as any).error).toContain('unknown skill');
    } finally {
      await bridge.close();
    }
  });

  it('skills.run_info is scoped to the same listing and refuses global roots', async () => {
    writeSkill(customSkillsDir(), 'trusted', 'trusted');
    writeSkill(path.join(tmpDir, 'home', '.codex', 'skills'), 'global-only', 'global-only');
    const bridge = await startTestBridge();
    try {
      const ok = await rpcOnce(bridge.socketPath, {
        id: 31, token: bridge.token, method: 'skills.run_info', params: { id: 'trusted' },
      });
      expect((ok.reply as any).ok).toBe(true);
      expect((ok.reply as any).result.dir).toContain(path.join('cloud', 'skills', 'trusted'));

      const denied = await rpcOnce(bridge.socketPath, {
        id: 32, token: bridge.token, method: 'skills.run_info', params: { id: 'global-only' },
      });
      expect((denied.reply as any).ok).toBe(false);
      expect((denied.reply as any).error).toContain('unknown skill');
    } finally {
      await bridge.close();
    }
  });

  it('writes the per-run MCP config with command/env wiring', async () => {
    const bridge = await startTestBridge();
    let envFilePath = '';
    try {
      const cfg = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, 'utf8'));
      const server = cfg.mcpServers.orkas;
      expect(server.command).toBe(TEST_NODE);
      expect(server.args[0]).toContain(path.join('bin', 'orkas-bridge.cjs'));
      expect(JSON.stringify(cfg)).not.toContain(bridge.token);
      expect(JSON.stringify(cfg)).not.toContain(bridge.socketPath);
      expect(server.env.ORKAS_BRIDGE_TOKEN).toBeUndefined();
      expect(server.env.ORKAS_BRIDGE_SOCKET).toBeUndefined();
      expect(server.env.ORKAS_BRIDGE_ENV_FILE).toBe(bridge.serverEnv.ORKAS_BRIDGE_ENV_FILE);
      expect(server.env.ORKAS_NODE).toBe(TEST_NODE);
      expect(server.env.ORKAS_BUNDLED_NODE).toBe(TEST_NODE);
      expect(server.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      envFilePath = server.env.ORKAS_BRIDGE_ENV_FILE;

      const secretEnv = JSON.parse(fs.readFileSync(envFilePath, 'utf8'));
      expect(secretEnv.ORKAS_BRIDGE_TOKEN).toBe(bridge.token);
      expect(secretEnv.ORKAS_BRIDGE_SOCKET).toBe(bridge.socketPath);
      expect(secretEnv.ORKAS_UID).toBe(TEST_UID);
      expect(secretEnv.ORKAS_AGENT_ID).toBe('a1');
      expect(secretEnv.ORKAS_BRIDGE_CAPABILITIES).toContain('memory.agent');
      expect(secretEnv.ORKAS_BRIDGE_CAPABILITIES).toContain('commander.handoff');
      expect(secretEnv.ORKAS_BRIDGE_CAPABILITIES).not.toContain('connectors');
      expect(secretEnv.ORKAS_NODE).toBe(TEST_NODE);
      expect(secretEnv.ORKAS_BUNDLED_NODE).toBe(TEST_NODE);
      expect(secretEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(bridge.serverEnv.ORKAS_BRIDGE_TOKEN).toBeUndefined();
      expect(bridge.serverEnv.ORKAS_BRIDGE_SOCKET).toBeUndefined();
    } finally {
      await bridge.close();
    }
    expect(fs.existsSync(envFilePath)).toBe(false);
  });

  it('unknown methods return a structured error', async () => {
    const bridge = await startTestBridge();
    try {
      const r = await rpcOnce(bridge.socketPath, { id: 4, token: bridge.token, method: 'nope', params: {} });
      expect((r.reply as any).ok).toBe(false);
      expect((r.reply as any).error).toContain('unknown method');
    } finally {
      await bridge.close();
    }
  });

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('lets %s persist current-project context and files without changing other scopes', async (cli) => {
    const projects = await import('../../../../src/main/features/projects');
    const files = await import('../../../../src/main/features/project_files');
    const memory = await import('../../../../src/main/features/memory');
    const created = await projects.createProject(TEST_UID, 'Project write parity');
    if (!created.ok) throw new Error('fixture failed');
    const pid = created.project.project_id;
    await projects.writeProjectInstructions(TEST_UID, pid, 'Original rule.');
    const workingDir = path.join(tmpDir, 'working');
    fs.mkdirSync(workingDir);
    fs.writeFileSync(path.join(workingDir, 'report.md'), 'First deliverable');
    const bridge = await startTestBridge({ cli, projectId: pid, workingDir });
    let id = 0;
    const call = async (method: string, params: Record<string, unknown>) => {
      const { reply } = await rpcOnce(bridge.socketPath, { id: ++id, token: bridge.token, method, params });
      return reply as any;
    };
    try {
      expect(bridge.capabilities).toContain('project.context.write');
      expect((await call('project_instructions', { old_text: 'Original rule.', new_text: 'New rule.' })).result.ok).toBe(true);
      expect((await call('project_instructions', { new_text: 'Added rule.' })).result.ok).toBe(true);
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: 'New rule.\nAdded rule.' });
      await projects.writeProjectInstructions(TEST_UID, pid, 'User changed it.');
      expect((await call('project_instructions', { old_text: 'New rule.', new_text: 'Old edit.' })).result)
        .toMatchObject({ ok: false, error: 'old_text_not_found', current: 'User changed it.' });
      // The retired whole-file field and an empty append are refused before any write.
      for (const params of [{ instructions: 'Old overwrite.' }, { new_text: '' }]) {
        expect((await call('project_instructions', params)).ok).toBe(false);
      }
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: 'User changed it.' });
      expect((await call('memory.agent', { action: 'add', target: 'project', content: 'Stable decision.' })).result.ok).toBe(true);
      expect((await call('memory.agent', { action: 'replace', target: 'project', old_text: 'Stable decision.', content: 'Corrected decision.' })).result.ok).toBe(true);
      expect(memory.listEntries(TEST_UID, { project: pid }).entries).toEqual(['Corrected decision.']);
      const snapshot = memory.listEntries(TEST_UID, { project: pid });
      const batch = await call('memory.agent', { action: 'batch', target: 'project', expected_revision: snapshot.revision,
        operations: [{ action: 'replace', old_text: 'Corrected decision.', content: 'Updated decision.' }, { action: 'add', content: 'Second decision.' }] });
      expect(batch.result).toMatchObject({ ok: true, changed: true });
      expect([...memory.listEntries(TEST_UID, { project: pid }).entries].sort()).toEqual(['Second decision.', 'Updated decision.']);
      const current = memory.listEntries(TEST_UID, { project: pid });
      const selector = { id: current.items!.find(item => item.text === 'Second decision.')!.id, old_text: 'Updated decision.' };
      for (const operation of [{ action: 'remove' }, { action: 'replace', content: 'Ambiguous edit.' }]) {
        const refused = await call('memory.agent', { target: 'project', ...operation, ...selector });
        expect(refused.ok).toBe(false);
        expect(memory.listEntries(TEST_UID, { project: pid })).toEqual(current);
      }
      const staleBatch = await call('memory.agent', { action: 'batch', target: 'project', expected_revision: snapshot.revision,
        operations: [{ action: 'remove', old_text: 'Updated decision.' }] });
      expect(staleBatch.result).toMatchObject({ ok: false, error: expect.stringContaining('conflict') });
      expect(memory.listAgentEntries(TEST_UID, 'a1').entries).toEqual([]);
      for (const target of ['user', 'shared', 'agent']) expect((await call('memory.agent', { action: 'add', target, content: 'Wrong scope' })).ok).toBe(false);
      expect((await call('memory.agent', { action: 'add', target: 'project', projectId: 'other', content: 'Wrong scope' })).ok).toBe(false);
      expect((await call('project_instructions', { new_text: 'Wrong scope', projectId: 'other' })).ok).toBe(false);
      for (const [args, error] of [
        [{ project_id: 'PRIVATE' }, 'unsupported field "project_id"'],
        [{ action: 'overwrite' }, 'action must be "save" or "checkout"'],
        [{ expected_revision: '' }, 'expected_revision must be a non-empty string'],
        [{ source_path: '' }, 'source_path must be a non-empty string'],
        [{ action: 'checkout' }, 'name must be a non-empty string for checkout'],
        [{ action: 'checkout', name: 'report.md', expected_revision: 'PRIVATE' }, 'expected_revision is not accepted for checkout'],
      ] as const) {
        const failed = await call('library_save', { source_path: 'report.md', ...args });
        expect(failed.ok).toBe(false);
        expect(failed.error).toContain(error);
        expect(failed.error).not.toContain('PRIVATE');
      }
      expect((await files.readProjectTextFile(TEST_UID, pid, 'report.md')).ok).toBe(false);
      expect(fs.readFileSync(path.join(workingDir, 'report.md'), 'utf8')).toBe('First deliverable');
      expect((await call('library_save', { source_path: 'report.md' })).result).toMatchObject({ ok: true, path: 'report.md' });
      expect((await call('library_save', { source_path: 'report.md' })).result).toMatchObject({ ok: true, path: 'report-2.md' });
      const checkout = (await call('library_save', { action: 'checkout', name: 'report.md', source_path: 'edit.md' })).result;
      expect(checkout.ok).toBe(true);
      expect(fs.readFileSync(path.join(workingDir, 'edit.md'), 'utf8')).toBe('First deliverable');
      fs.writeFileSync(path.join(workingDir, 'edit.md'), 'Revised deliverable');
      expect((await call('library_save', { name: 'report.md', source_path: 'edit.md', expected_revision: checkout.revision })).result.ok).toBe(true);
      expect(await files.readProjectTextFile(TEST_UID, pid, 'report.md')).toMatchObject({ content: 'Revised deliverable' });
      expect((await call('library_save', { source_path: '../outside.md' })).ok).toBe(false);
      const outside = path.join(tmpDir, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'private.md'), 'Not in the CLI workspace');
      fs.symlinkSync(outside, path.join(workingDir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
      expect((await call('library_save', { source_path: 'escape/private.md' })).ok).toBe(false);
      expect((await call('library_save', { action: 'checkout', name: 'report.md', source_path: 'escape/copy.md' })).ok).toBe(false);
      expect(fs.existsSync(path.join(outside, 'copy.md'))).toBe(false);
      expect((await call('library_save', { source_path: 'report.md', projectId: 'other' })).ok).toBe(false);
      const createdTask = await call('todo_tasks', { action: 'create', content: 'Current project work' });
      expect(createdTask.ok).toBe(true);
      const tasks = await import('../../../../src/main/features/project_tasks');
      expect(await tasks.getTask(TEST_UID, pid, createdTask.result.task.id)).toMatchObject({ content: 'Current project work' });
      expect(await tasks.getTask(TEST_UID, pid, createdTask.result.task.id)).not.toHaveProperty('origin_cid');
      expect((await call('todo_tasks', { action: 'create', content: 'Wrong scope', project: 'other' })).ok).toBe(false);
      expect((await call('memory.agent', { action: 'remove', target: 'project', old_text: 'Updated decision.' })).result.ok).toBe(true);
      expect((await call('memory.agent', { action: 'remove', target: 'project', old_text: 'Second decision.' })).result.ok).toBe(true);
      expect(memory.listEntries(TEST_UID, { project: pid }).entries).toEqual([]);
    } finally { await bridge.close(); }
  });

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('does not grant project writes to a global %s conversation', async (cli) => {
    const projects = await import('../../../../src/main/features/projects');
    const created = await projects.createProject(TEST_UID, 'Read-only runtime');
    if (!created.ok) throw new Error('fixture failed');
    const bridge = await startTestBridge({ cli });
    try {
      expect(bridge.capabilities).not.toContain('project.context.write');
      for (const method of ['project_instructions', 'library_save']) {
        const { reply } = await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method, params: {} });
        expect((reply as any).error).toContain('unknown method');
      }
    } finally { await bridge.close(); }
  });

  it('reads the user memory outside a project and refuses every write there, including retired and forged scopes', async () => {
    const memory = await import('../../../../src/main/features/memory');
    memory.addEntry(TEST_UID, 'user', 'Prefers short replies');
    const bridge = await startTestBridge();
    const call = async (id: number, params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id, token: bridge.token, method: 'memory.agent', params,
    })).reply as any;
    try {
      expect(bridge.capabilities).toContain('memory.agent');
      expect(bridge.capabilities).not.toContain('project.context.write');
      const listed = await call(400, { action: 'list' });
      expect(listed).toMatchObject({ ok: true, result: { ok: true, total: 1 } });
      const id = listed.result.entries[0].id;
      expect((await call(401, { action: 'read', id })).result).toEqual({ ok: true, entry: { id, text: 'Prefers short replies' } });
      expect((await call(402, { action: 'search', query: 'short' })).result).toMatchObject({ ok: true, total: 1 });

      const defaulted = await call(403, { action: 'add', content: 'must not persist' });
      expect(defaulted.ok).toBe(false);
      expect(defaulted.error).toContain('read-only');
      for (const target of ['agent', 'shared', 'project']) {
        const retired = await call(404, { action: 'add', target, content: 'must not persist' });
        expect(retired.ok).toBe(false);
        expect(retired.error).toBe('target must be "user"');
      }
      const forged = await call(405, { action: 'add', target: 'user', agent_id: 'another-agent', content: 'must not persist' });
      expect(forged.ok).toBe(false);
      expect(forged.error).toContain('fields not allowed for add: agent_id');

      expect(memory.listEntries(TEST_UID, 'user').entries).toEqual(['Prefers short replies']);
      expect(memory.listAgentEntries(TEST_UID, 'a1').entries).toEqual([]);
      expect(memory.listAgentEntries(TEST_UID, 'another-agent').entries).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  it('keeps CLI project memory local and leaves user memory read-only', async () => {
    const memory = await import('../../../../src/main/features/memory');
    const store = await import('../../../../src/main/features/memory-store');
    const projects = await import('../../../../src/main/features/projects');
    const created = await projects.createProject(TEST_UID, 'Memory provenance');
    if (!created.ok) throw new Error('fixture failed');
    const projectId = created.project.project_id;
    const bridge = await startTestBridge({ projectId });
    const call = async (params: Record<string, unknown>) => (await rpcOnce(bridge.socketPath, {
      id: 1, token: bridge.token, method: 'memory.agent', params,
    })).reply as any;
    try {
      expect((await call({ action: 'add', content: 'Lesson one.' })).result).toMatchObject({ ok: true, changed: true });
      const project = { kind: 'project' as const, projectId };
      const entries = store.readStore(TEST_UID, project);
      expect(entries).toMatchObject([{ text: 'Lesson one.' }]);
      expect(entries[0]).not.toHaveProperty('author');
      expect((await call({ action: 'remove', old_text: 'Lesson one.' })).result).toMatchObject({ ok: true, changed: true });
      expect((await call({ action: 'remove', old_text: 'Lesson one.' })).result).toMatchObject({ ok: false });
      expect((await call({ action: 'add', target: 'user', content: 'must not persist' })).ok).toBe(false);
      expect(memory.listEntries(TEST_UID, { project: projectId }).entries).toEqual([]);
      expect(store.readStore(TEST_UID, { kind: 'user' })).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  it('removes connector RPC methods when ordinary group-chat visibility has no connectors', async () => {
    const bridge = await startTestBridge();
    try {
      expect(bridge.capabilities).not.toContain('connectors');
      const denied = await rpcOnce(bridge.socketPath, {
        id: 41, token: bridge.token, method: 'connectors.list', params: {},
      });
      expect((denied.reply as any).ok).toBe(false);
      expect((denied.reply as any).error).toContain('unknown method');
      expect(bridgeConnectorMock.resolveVisibleConnectors).toHaveBeenCalledWith(TEST_UID);
    } finally {
      await bridge.close();
    }
  });

  it('registers connector methods from ordinary group-chat Agent visibility', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'slack', display_name: 'Slack' },
      tools: [{ name: 'search', description: 'Search', input_schema: {} }],
    }] as any);
    const bridge = await startTestBridge();
    try {
      expect(bridge.capabilities).toContain('connectors');
      const listed = await rpcOnce(bridge.socketPath, {
        id: 42, token: bridge.token, method: 'connectors.list', params: {},
      });
      expect((listed.reply as any).ok).toBe(true);
      expect((listed.reply as any).result.connectors[0].id).toBe('slack');
      expect(bridge.getConnectorDisplayName('slack')).toBe('Slack');
      expect(bridge.getConnectorDisplayName('unknown-connector')).toBeNull();
      expect(bridgeConnectorMock.resolveVisibleConnectors).toHaveBeenCalledWith(TEST_UID);
      for (const limit of [0, 51]) {
        bridgeConnectorMock.resolveVisibleConnectors.mockClear();
        const normalized = await rpcOnce(bridge.socketPath, {
          id: 43, token: bridge.token, method: 'connectors.list', params: { limit },
        });
        expect(normalized.reply).toMatchObject({ ok: true, result: (listed.reply as any).result });
        expect(bridgeConnectorMock.resolveVisibleConnectors).toHaveBeenCalledTimes(1);
      }
      bridgeConnectorMock.resolveVisibleConnectors.mockClear();
      for (const [params, message] of [
        [{ limit: '51' }, 'limit must be an integer from 1 to 50'],
        [{ limit: 1.5 }, 'limit must be an integer from 1 to 50'],
        [{ offset: -1 }, 'offset must be an integer from 0 to 9007199254740991'],
        [{ unknown: true }, 'unsupported discovery field "unknown"'],
      ] as const) {
        const { reply } = await rpcOnce(bridge.socketPath, { id: 43, token: bridge.token, method: 'connectors.list', params });
        expect(reply).toMatchObject({ ok: false, error: expect.stringContaining(message) });
      }
      expect(bridgeConnectorMock.resolveVisibleConnectors).not.toHaveBeenCalled();
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('keeps business-number suffixes out of capability matches through connector RPC', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'custom-number-fixture', display_name: 'Fixture' },
      tools: [
        { name: 'read_metric_72', description: 'Read archived metrics.', input_schema: {} },
        { name: 'read_invoice', description: 'Read invoice amount.', input_schema: {} },
      ],
    }] as any);
    const bridge = await startTestBridge();
    const list = async (params: Record<string, unknown>) => {
      const { reply } = await rpcOnce(bridge.socketPath, { id: 42, token: bridge.token, method: 'connectors.list', params });
      expect((reply as any).ok).toBe(true);
      return (reply as any).result;
    };
    try {
      expect(await list({ query: 'VID-72' })).toMatchObject({ total: 0, tools: [] });
      expect((await list({ query: 'invoice INV-204' })).tools.map((t: any) => t.name)).toEqual(['read_invoice']);
      expect((await list({ connector_id: 'custom-number-fixture', tool_name: 'read_metric_72' })).tools[0].name).toBe('read_metric_72');
    } finally { await bridge.close(); }
  });

  it('retains a huge discovery schema without calling the provider and revalidates account/action for reads', async () => {
    const instance = { id: 'slack', display_name: 'Slack', created_at: 1 };
    const schema = { type: 'object', description: 'schema '.repeat(20_000) };
    const scoped = [{ instance, tools: [{ name: 'search', description: 'Search', input_schema: schema }] }];
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue(scoped as any);
    const bridge = await startTestBridge();
    const rpc = async (method: string, params: object) => (await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method, params })).reply as any;
    try {
      expect(await rpc('connectors.list', { limit: '0' })).toMatchObject({ ok: false });
      expect(await rpc('connectors.list', { tool_name: 'search' })).toMatchObject({ ok: false });
      const compact = await rpc('connectors.list', { connector_id: 'slack' });
      expect(compact.result).toMatchObject({ mode: 'compact', schemas_included: false });
      const expanded = await rpc('connectors.list', { connector_id: 'slack', tool_name: 'search' });
      expect(expanded.ok).toBe(true); expect(expanded.result.output_ref).toMatch(/^[a-f0-9]{32}$/);
      let current = expanded.result, text = current.text;
      while (current.next_offset !== null) {
        const read = await rpc('connectors.call', { action: 'read', output_ref: expanded.result.output_ref, offset: current.next_offset });
        expect(read.ok).toBe(true); current = read.result; text += current.text;
      }
      expect(JSON.parse(text).tools[0].input_schema).toEqual(schema);
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
      instance.created_at = 2;
      expect(await rpc('connectors.call', { action: 'read', output_ref: expanded.result.output_ref })).toMatchObject({ ok: false, error: expect.stringContaining('no longer available') });
      instance.created_at = 1; scoped[0].tools = [];
      expect(await rpc('connectors.call', { action: 'read', output_ref: expanded.result.output_ref })).toMatchObject({ ok: false, error: expect.stringContaining('no longer available') });
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    } finally { await bridge.close(); }
  });

  it.each([true, false])('keeps external approval facts in the CLI result with text=%s', async withText => {
    const visible = [{ instance: { id: 'service', display_name: 'Service' }, tools: [{ name: 'list', input_schema: {} }] }];
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue(visible as any);
    bridgeConnectorMock.callTool.mockResolvedValue({
      content: withText ? [{ type: 'text', text: 'Review required' }] : [],
      structuredContent: { status: 'waiting_approval', proposal_id: 'proposal-synthetic-41' },
    } as any);
    const bridge = await startTestBridge();
    try {
      const { reply } = await rpcOnce(bridge.socketPath, {
        id: 1, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'service', tool_name: 'list' },
      });
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(1);
      expect(reply).toMatchObject({ ok: true, result: { text: expect.any(String) } });
      const result = (reply as { result: { text: string; isError?: boolean } }).result;
      expect(result.isError).not.toBe(true);
      if (withText) expect(result.text).toContain('Review required');
      expect(result.text).toMatch(/waiting_approval[\s\S]*proposal-synthetic-41/);
    } finally { await bridge.close(); }
  });

  it('uses native draft creation evidence through the CLI bridge and retains confirmation for existing drafts', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail', origin: 'catalog', created_at: 1 },
      tools: ['create_draft', 'delete_draft'].map(name => ({ name, description: '', input_schema: {} })),
    }] as any);
    bridgeConnectorMock.callTool.mockImplementation(async (_uid: any, _id: any, name: any) => ({
      content: [{ type: 'text', text: JSON.stringify(name === 'create_draft'
        ? { id: 'new-draft', messageId: 'new-message' } : { ok: true }) }],
    }));
    bridgeActionConfirmMock.request.mockResolvedValue(false);
    const bridge = await startTestBridge({ runId: 'draft-cleanup' });
    const call = async (tool_name: string, id?: string) => (await rpcOnce(bridge.socketPath, {
      id: 1, token: bridge.token, method: 'connectors.call',
      params: { connector_id: 'gmail', tool_name, args: id ? { id } : {} },
    })).reply;
    try {
      expect(await call('create_draft')).toMatchObject({ ok: true });
      expect(await call('delete_draft', 'new-draft')).toMatchObject({ ok: true });
      expect(bridgeActionConfirmMock.request).not.toHaveBeenCalled();
      expect(await call('delete_draft', 'user-draft')).toMatchObject({ ok: false });
      expect(bridgeActionConfirmMock.request).toHaveBeenCalledOnce();
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(2);
    } finally { await bridge.close(); }
  });

  it('connectors.call applies the same argument defaults as the in-process connector tool', async () => {
    // A Gmail fetch from an external CLI must reach the provider with the same
    // request shape a built-in Agent produces: snake_case keys plus the Orkas
    // defaults (user_id=me, verbose/include_payload=false). An explicit value
    // is preserved (negative control).
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' },
      tools: [{
        name: 'GMAIL_FETCH_EMAILS', description: 'Fetch emails',
        input_schema: { type: 'object', properties: {
          user_id: { type: 'string' }, max_results: { type: 'integer' },
          verbose: { type: 'boolean' }, include_payload: { type: 'boolean' },
        } },
      }],
    }] as any);
    bridgeConnectorMock.callTool.mockClear();
    const bridge = await startTestBridge({ runId: 'connector-arg-defaults' });
    try {
      const first = await rpcOnce(bridge.socketPath, {
        id: 61, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'gmail', tool_name: 'GMAIL_FETCH_EMAILS', args: { maxResults: 5 } },
      });
      expect(first.reply).toMatchObject({ ok: true });
      expect(bridgeConnectorMock.callTool.mock.calls[0][3]).toEqual({
        max_results: 5, user_id: 'me', verbose: false, include_payload: false,
      });
      const second = await rpcOnce(bridge.socketPath, {
        id: 62, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'gmail', tool_name: 'GMAIL_FETCH_EMAILS', args: { max_results: 2, verbose: true } },
      });
      expect(second.reply).toMatchObject({ ok: true });
      expect(bridgeConnectorMock.callTool.mock.calls[1][3]).toEqual({
        max_results: 2, verbose: true, user_id: 'me', include_payload: false,
      });
    } finally {
      await bridge.close();
    }
  });

  it('approves sensitive connector actions individually without granting native CLI access', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' },
      tools: [{ name: 'GMAIL_SEND_EMAIL', description: 'Send email', input_schema: {} }],
    }] as any);
    const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
    const prompts: any[] = [];
    cliPermissions._setBroadcastForTest((channel, payload) => {
      if (channel !== 'local-agent:permission') return;
      prompts.push(payload);
      queueMicrotask(() => cliPermissions.respond((payload as any).request_id, 'deny'));
    });
    const bridge = await startTestBridge({ runId: 'connector-task-grant' });
    try {
      for (const id of [43, 44]) {
        const result = await rpcOnce(bridge.socketPath, {
          id, token: bridge.token, method: 'connectors.call',
          params: { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: { to: 'test@example.com' } },
        });
        expect(result.reply).toMatchObject({ ok: true });
      }
      expect(prompts).toHaveLength(0);
      expect(bridgeActionConfirmMock.request).toHaveBeenCalledTimes(2);
      await expect(cliPermissions.requestPermission({
        uid: TEST_UID, cid: 'c1', runId: 'connector-task-grant', agentId: 'a1', agentName: 'Agent One',
        cli: 'codex', permissionPolicy: 'ask', request: { tool: 'command', command: 'npm test' },
      })).resolves.toBe('deny');
      expect(prompts).toHaveLength(1);
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(2);
    } finally {
      await bridge.close();
    }
  });

  // One socket, several frames: the real bridge client keeps a single
  // connection per run, and `connectors.cancel` must target the call made on
  // that same connection.
  function rpcSession(socketPath: string) {
    const socket = net.createConnection(socketPath);
    socket.setEncoding('utf8');
    const replies = new Map<string | number, unknown>();
    const waiters = new Map<string | number, (reply: unknown) => void>();
    let buf = '';
    socket.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const reply = JSON.parse(buf.slice(0, idx)) as { id: string | number };
        buf = buf.slice(idx + 1);
        const waiter = waiters.get(reply.id);
        if (waiter) { waiters.delete(reply.id); waiter(reply); }
        else replies.set(reply.id, reply);
      }
    });
    const connected = new Promise<void>((resolve) => socket.on('connect', () => resolve()));
    return {
      async send(payload: Record<string, unknown>) {
        await connected;
        socket.write(JSON.stringify(payload) + '\n');
      },
      reply(id: string | number, timeoutMs = 4000): Promise<any> {
        if (replies.has(id)) { const r = replies.get(id); replies.delete(id); return Promise.resolve(r); }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`no reply for ${id}`)); }, timeoutMs);
          waiters.set(id, (reply) => { clearTimeout(timer); resolve(reply); });
        });
      },
      destroy() { socket.destroy(); },
    };
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('withdraws a pending connector approval when the client cancels the call', async () => {
    // The CLI-side MCP call timed out (or was cancelled) while the user had not
    // answered yet. The model was told the call failed, so a later "allow" must
    // not send the email behind its back.
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' },
      tools: [{ name: 'GMAIL_SEND_EMAIL', description: 'Send email', input_schema: {} }],
    }] as any);
    const actionConfirm = await vi.importActual<typeof import('../../../../src/main/features/connectors/action_confirm')>('../../../../src/main/features/connectors/action_confirm');
    bridgeActionConfirmMock.request.mockImplementation(actionConfirm.requestActionConfirm as any);
    const deliveries: Array<{ channel: string; payload: any }> = [];
    actionConfirm._setBroadcastForTest((channel, payload) => { deliveries.push({ channel, payload }); });
    const bridge = await startTestBridge({ runId: 'connector-cancel' });
    const session = rpcSession(bridge.socketPath);
    try {
      await session.send({
        id: 71, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: { to: 'test@example.com' } },
      });
      await waitFor(() => deliveries.some((entry) => entry.channel === 'connectors:action-confirm'));
      const requestId = deliveries.find((entry) => entry.channel === 'connectors:action-confirm')!.payload.request_id;

      await session.send({ id: 72, token: bridge.token, method: 'connectors.cancel', params: { call_id: 71 } });
      expect(await session.reply(72)).toMatchObject({ ok: true, result: { cancelled: true } });
      const callReply = await session.reply(71);
      expect(callReply).toMatchObject({ ok: false });
      expect(String(callReply.error)).toContain('E_BRIDGE_CALL_CANCELLED');
      expect(deliveries).toContainEqual({
        channel: 'connectors:action-confirm-cancelled',
        payload: { request_ids: [requestId], cid: 'c1' },
      });
      // The user's late click lands on a withdrawn prompt and runs nothing.
      expect(actionConfirm.respond(requestId, true)).toBe(false);
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
      // Cancelling an unknown or already finished call is a no-op, not an error.
      await session.send({ id: 73, token: bridge.token, method: 'connectors.cancel', params: { call_id: 71 } });
      expect(await session.reply(73)).toMatchObject({ ok: true, result: { cancelled: false } });
    } finally {
      session.destroy();
      await bridge.close();
      actionConfirm._setBroadcastForTest(null);
    }
  });

  it('withdraws a pending connector approval when the client connection closes', async () => {
    // A CLI process that died mid-wait can never receive the result; the
    // approval it was waiting for must not run the side effect either.
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' },
      tools: [{ name: 'GMAIL_SEND_EMAIL', description: 'Send email', input_schema: {} }],
    }] as any);
    const actionConfirm = await vi.importActual<typeof import('../../../../src/main/features/connectors/action_confirm')>('../../../../src/main/features/connectors/action_confirm');
    bridgeActionConfirmMock.request.mockImplementation(actionConfirm.requestActionConfirm as any);
    const deliveries: Array<{ channel: string; payload: any }> = [];
    actionConfirm._setBroadcastForTest((channel, payload) => { deliveries.push({ channel, payload }); });
    const bridge = await startTestBridge({ runId: 'connector-client-gone' });
    const session = rpcSession(bridge.socketPath);
    try {
      await session.send({
        id: 81, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: {} },
      });
      await waitFor(() => deliveries.some((entry) => entry.channel === 'connectors:action-confirm'));
      const requestId = deliveries.find((entry) => entry.channel === 'connectors:action-confirm')!.payload.request_id;

      session.destroy();
      await waitFor(() => deliveries.some((entry) => entry.channel === 'connectors:action-confirm-cancelled'));
      expect(deliveries).toContainEqual({
        channel: 'connectors:action-confirm-cancelled',
        payload: { request_ids: [requestId], cid: 'c1' },
      });
      expect(actionConfirm.respond(requestId, true)).toBe(false);
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
      actionConfirm._setBroadcastForTest(null);
    }
  });

  it.each(['confirmation', 'execution'])('cancels the connector %s stage through the bridge socket', async (stage) => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'shippo', display_name: 'Shippo' },
      tools: [{
        name: 'SHIPPO_CREATE_REFUND', description: 'Refund', input_schema: {},
        orkas_action_policy: { risk: 'H', confirmation: 'fresh', sensitive_operation: 'money', max_batch_size: 25 },
      }],
    }] as any);
    const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
    cliPermissions._setBroadcastForTest((channel, payload) => {
      if (channel === 'local-agent:permission') {
        queueMicrotask(() => cliPermissions.respond((payload as any).request_id, 'allow_once'));
      }
    });
    const actionConfirm = await vi.importActual<typeof import('../../../../src/main/features/connectors/action_confirm')>(
      '../../../../src/main/features/connectors/action_confirm',
    );
    const deliveries: Array<{ channel: string; payload: any }> = [];
    actionConfirm._setBroadcastForTest((channel, payload) => deliveries.push({ channel, payload }));
    let releaseRequest = () => {};
    let requestStarted = false;
    let sideEffects = 0;
    if (stage === 'confirmation') {
      bridgeActionConfirmMock.request.mockImplementation(actionConfirm.requestActionConfirm as any);
    } else {
      // Represent the manager's asynchronous preflight/reconnection boundary:
      // dispatch may begin only if the caller still owns an active request.
      bridgeConnectorMock.callTool.mockImplementation((async (...args: any[]) => {
        requestStarted = true;
        await new Promise<void>((resolve) => { releaseRequest = resolve; });
        if (args[4]?.signal?.aborted) throw new Error('E_TOOL_CALL_CANCELLED');
        sideEffects += 1;
        return { content: [{ type: 'text', text: 'refund created' }] };
      }) as any);
    }
    const resumeIdle = vi.fn();
    const pauseIdle = vi.fn(() => resumeIdle);
    const bridge = await startTestBridge({ onPermissionWaitStart: pauseIdle });
    const session = rpcSession(bridge.socketPath);
    try {
      await session.send({
        id: 91, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'shippo', tool_name: 'SHIPPO_CREATE_REFUND', args: { order_id: 'order-1' } },
      });
      await waitFor(() => stage === 'confirmation'
        ? deliveries.some((entry) => entry.channel === 'connectors:action-confirm')
        : requestStarted);
      await session.send({ id: 92, token: bridge.token, method: 'connectors.cancel', params: { call_id: 91 } });
      expect(await session.reply(92)).toMatchObject({ ok: true, result: { cancelled: true } });
      if (stage === 'confirmation') {
        expect(pauseIdle).toHaveBeenCalledOnce();
        await waitFor(() => deliveries.some((entry) => entry.channel === 'connectors:action-confirm-cancelled'), 300);
        const prompt = deliveries.find((entry) => entry.channel === 'connectors:action-confirm')!.payload;
        expect(actionConfirm.respond(prompt.request_id, true)).toBe(false);
        expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
      } else {
        releaseRequest();
      }
      expect(await session.reply(91)).toMatchObject({ ok: false });
      expect(resumeIdle).toHaveBeenCalledOnce();
      expect(sideEffects).toBe(0);
    } finally {
      releaseRequest();
      actionConfirm.cancelForCid('c1');
      actionConfirm._setBroadcastForTest(null);
      session.destroy();
      await bridge.close();
    }
  });

  it.each(['workspace_approval', 'all_files_approval', 'all_files_auto'] as const)(
    'uses %s operation permissions for sensitive actions under full native CLI access', async (mode) => {
      const permissions = await import('../../../../src/main/features/permissions');
      permissions.setLocalExecMode(mode);
      const actionConfirm = await vi.importActual<typeof import('../../../../src/main/features/connectors/action_confirm')>('../../../../src/main/features/connectors/action_confirm');
      bridgeActionConfirmMock.request.mockImplementation(actionConfirm.requestActionConfirm as any);
      const dialogs: any[] = [];
      actionConfirm._setBroadcastForTest((channel, payload) => {
        if (channel !== 'connectors:action-confirm') return;
        dialogs.push(payload);
        queueMicrotask(() => actionConfirm.respond((payload as any).request_id, true));
      });
      bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
        instance: { id: 'gmail', display_name: 'Gmail' },
        tools: [{ name: 'GMAIL_SEND_EMAIL', description: 'Send email', input_schema: {} }],
      }] as any);
      const nativePrompt = vi.fn();
      const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
      cliPermissions._setBroadcastForTest(nativePrompt);
      const bridge = await startTestBridge({ permissionPolicy: 'full_access' });
      try {
        const result = await rpcOnce(bridge.socketPath, {
          id: 1, token: bridge.token, method: 'connectors.call',
          params: { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: { to: 'test@example.com' } },
        });
        expect(result.reply).toMatchObject({ ok: true });
        expect(dialogs).toHaveLength(mode === 'all_files_auto' ? 0 : 1);
        expect(nativePrompt).not.toHaveBeenCalled();
        expect(bridgeConnectorMock.callTool).toHaveBeenCalledOnce();
      } finally {
        await bridge.close();
        actionConfirm._setBroadcastForTest(null);
      }
    },
  );

  it('blocks a managed ordinary-update action when its sharing change is declined', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'box', display_name: 'Box', origin: 'catalog', composio_grant: {
        connection_id: 'box-account', toolkit: 'box', auth_config_id: 'config',
      } },
      tools: [{ name: 'BOX_UPDATE_FOLDER', description: 'Update a folder', input_schema: {},
        orkas_action_policy: { risk: 'W', confirmation: 'none', max_batch_size: 25 } }],
    }] as any);
    bridgeActionConfirmMock.request.mockResolvedValue(false);
    const bridge = await startTestBridge({ permissionPolicy: 'full_access' });
    try {
      const renamed = await rpcOnce(bridge.socketPath, { id: 461, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'box', tool_name: 'BOX_UPDATE_FOLDER', args: { folder_id: 'folder-1', name: 'Renamed' } } });
      expect(renamed.reply).toMatchObject({ ok: true });
      expect(bridgeActionConfirmMock.request).not.toHaveBeenCalled();
      bridgeConnectorMock.callTool.mockClear();
      const args = { folder_id: 'folder-1', shared_link: { access: 'open' } };
      const denied = await rpcOnce(bridge.socketPath, { id: 462, token: bridge.token, method: 'connectors.call',
        params: { connector_id: 'box', tool_name: 'BOX_UPDATE_FOLDER', args } });
      expect(denied.reply).toMatchObject({ ok: false, error: expect.stringContaining('E_CONNECTOR_CONFIRMATION_DENIED') });
      expect(bridgeActionConfirmMock.request).toHaveBeenCalledWith(expect.objectContaining({ risk: 'H', args }));
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    } finally { await bridge.close(); }
  });

  it.each(['FATHOM_GET_RECORDING_SUMMARY', 'FATHOM_GET_RECORDING_TRANSCRIPT'])(
    'blocks external delivery by %s when confirmation is declined', async (name) => {
      bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
        instance: { id: 'fathom', display_name: 'Fathom', origin: 'catalog', composio_grant: {
          connection_id: 'account', toolkit: 'fathom', auth_config_id: 'config',
        } },
        tools: [{ name, description: 'Get meeting content', input_schema: {},
          orkas_action_policy: { risk: 'R', confirmation: 'none', max_batch_size: 25 } }],
      }] as any);
      bridgeActionConfirmMock.request.mockResolvedValue(false);
      const bridge = await startTestBridge({ permissionPolicy: 'full_access' });
      try {
        const read = await rpcOnce(bridge.socketPath, { id: 463, token: bridge.token, method: 'connectors.call',
          params: { connector_id: 'fathom', tool_name: name, args: { recording_id: 42 } } });
        expect(read.reply).toMatchObject({ ok: true });
        expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(1);
        expect(bridgeActionConfirmMock.request).not.toHaveBeenCalled();
        bridgeConnectorMock.callTool.mockClear();
        const args = { recording_id: 42, destination_url: 'https://example.com/meeting' };
        const denied = await rpcOnce(bridge.socketPath, { id: 464, token: bridge.token, method: 'connectors.call',
          params: { connector_id: 'fathom', tool_name: name, args } });
        expect(denied.reply).toMatchObject({ ok: false, error: expect.stringContaining('E_CONNECTOR_CONFIRMATION_DENIED') });
        expect(bridgeActionConfirmMock.request).toHaveBeenCalledWith(expect.objectContaining({
          risk: 'H', sensitiveOperation: 'external_communication', args,
        }));
        expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
      } finally { await bridge.close(); }
    },
  );

  it('keeps sensitive action confirmation independent from full CLI execution access', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: {
        id: 'shippo',
        display_name: 'Shippo',
        composio_grant: {
          connection_id: 'connection-1', toolkit: 'shippo', auth_config_id: 'auth-1',
          account_label: 'Store A',
        },
      },
      tools: [{
        name: 'SHIPPO_CREATE_REFUND',
        description: 'Refund a shipment.',
        input_schema: {},
        orkas_action_policy: {
          risk: 'H', confirmation: 'fresh', sensitive_operation: 'money', max_batch_size: 25,
        },
      }],
    }] as any);
    const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
    // Native full access does not decide the account's operation permission.
    const prompts: any[] = [];
    cliPermissions._setBroadcastForTest((channel, payload) => {
      if (channel !== 'local-agent:permission') return;
      prompts.push(payload);
      queueMicrotask(() => cliPermissions.respond((payload as any).request_id, 'allow_once'));
    });
    const bridge = await startTestBridge({ permissionPolicy: 'full_access' });
    try {
      const result = await rpcOnce(bridge.socketPath, {
        id: 46,
        token: bridge.token,
        method: 'connectors.call',
        params: {
          connector_id: 'shippo',
          tool_name: 'SHIPPO_CREATE_REFUND',
          args: { order_id: 'order-1', amount: 12.5 },
        },
      });

      expect(result.reply).toMatchObject({ ok: true });
      expect(prompts).toHaveLength(0);
      expect(bridgeActionConfirmMock.request).toHaveBeenCalledWith(expect.objectContaining({
        cid: 'c1',
        connectorId: 'shippo',
        displayName: 'Shippo',
        accountLabel: 'Store A',
        toolName: 'SHIPPO_CREATE_REFUND',
        risk: 'H',
        sensitiveOperation: 'money',
        args: { order_id: 'order-1', amount: 12.5 },
      }));
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledWith(
        TEST_UID,
        'shippo',
        'SHIPPO_CREATE_REFUND',
        {
          order_id: 'order-1',
          amount: 12.5,
        },
        { signal: expect.any(AbortSignal), conversationId: 'c1' },
      );
    } finally {
      await bridge.close();
    }
  });

  it('does not call a sensitive connector when the independent action confirmation is denied', async () => {
    bridgeActionConfirmMock.request.mockResolvedValue(false);
    const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
    cliPermissions._setBroadcastForTest((channel, payload) => {
      if (channel !== 'local-agent:permission') return;
      queueMicrotask(() => cliPermissions.respond((payload as any).request_id, 'allow_once'));
    });
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'shippo', display_name: 'Shippo' },
      tools: [{
        name: 'SHIPPO_DELETE_ORDER',
        description: 'Delete an order.',
        input_schema: {},
        orkas_action_policy: {
          risk: 'D', confirmation: 'destructive', sensitive_operation: 'delete', max_batch_size: 25,
        },
      }],
    }] as any);
    const bridge = await startTestBridge({ permissionPolicy: 'full_access' });
    try {
      const result = await rpcOnce(bridge.socketPath, {
        id: 47,
        token: bridge.token,
        method: 'connectors.call',
        params: { connector_id: 'shippo', tool_name: 'SHIPPO_DELETE_ORDER', args: { id: 'order-1' } },
      });

      expect(result.reply).toMatchObject({
        ok: false,
        error: expect.stringContaining('E_CONNECTOR_CONFIRMATION_DENIED'),
      });
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('ignores a legacy permanent grant and never calls the service after denial', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' },
      tools: [{ name: 'GMAIL_SEND_EMAIL', description: 'Send email', input_schema: {} }],
    }] as any);
    const paths = await import('../../../../src/main/paths');
    const legacyConfigDir = paths.userLocalConfigDir(TEST_UID);
    fs.mkdirSync(legacyConfigDir, { recursive: true });
    fs.writeFileSync(path.join(legacyConfigDir, 'bridge-permissions.json'), JSON.stringify({
      version: 1,
      agents: { a1: { connectors: { gmail: 'allow' } } },
    }));
    bridgeActionConfirmMock.request.mockResolvedValue(false);
    const bridge = await startTestBridge({ runId: 'connector-denied' });
    try {
      const denied = await rpcOnce(bridge.socketPath, {
        id: 44,
        token: bridge.token,
        method: 'connectors.call',
        params: { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: {} },
      });
      expect(denied.reply).toMatchObject({
        ok: false,
        error: expect.stringContaining('E_CONNECTOR_CONFIRMATION_DENIED'),
      });
      expect(bridgeActionConfirmMock.request).toHaveBeenCalledOnce();
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it('runs a catalog-declared read without any connector or native CLI approval', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'slack', display_name: 'Slack' },
      tools: [{ name: 'search', description: 'Search', input_schema: {}, annotations: { readOnlyHint: true } }],
    }] as any);
    const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
    const prompts: any[] = [];
    cliPermissions._setBroadcastForTest((channel, payload) => {
      if (channel !== 'local-agent:permission') return;
      prompts.push(payload);
      queueMicrotask(() => cliPermissions.respond((payload as any).request_id, 'allow_once'));
    });
    const bridge = await startTestBridge({ permissionPolicy: 'full_access' });
    try {
      const allowed = await rpcOnce(bridge.socketPath, {
        id: 45,
        token: bridge.token,
        method: 'connectors.call',
        params: { connector_id: 'slack', tool_name: 'search', args: {} },
      });
      expect(allowed.reply).toMatchObject({ ok: true });
      expect(prompts).toHaveLength(0);
      expect(bridgeActionConfirmMock.request).not.toHaveBeenCalled();
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledOnce();
    } finally {
      await bridge.close();
    }
  });

  it('records only the first bounded Commander handoff request', async () => {
    const bridge = await startTestBridge();
    try {
      const first = await rpcOnce(bridge.socketPath, {
        id: 43,
        token: bridge.token,
        method: 'commander.handoff',
        params: { reason: 'Automation mutation is Commander-only.', context: 'Create a daily 08:00 task.' },
      });
      expect((first.reply as any).result).toEqual({ accepted: true });
      expect(bridge.getCommanderHandoff()).toEqual({
        reason: 'Automation mutation is Commander-only.',
        context: 'Create a daily 08:00 task.',
      });

      const duplicate = await rpcOnce(bridge.socketPath, {
        id: 44,
        token: bridge.token,
        method: 'commander.handoff',
        params: { reason: 'Replace the first request.' },
      });
      expect((duplicate.reply as any).result).toEqual({ accepted: false, already_requested: true });
      expect(bridge.getCommanderHandoff()?.reason).toBe('Automation mutation is Commander-only.');

      const invalid = await rpcOnce(bridge.socketPath, {
        id: 45,
        token: bridge.token,
        method: 'commander.handoff',
        params: { reason: '' },
      });
      expect((invalid.reply as any).ok).toBe(false);
      expect((invalid.reply as any).error).toContain('reason required');
    } finally {
      await bridge.close();
    }
  });
});

describe('local_agents/bridge › Library project scope', () => {
  it('serves library list/search actions across global and current project scopes', async () => {
    await seedGlobalKbFile('global-note.md', 'global bridge alpha');
    const projects = await import('../../../../src/main/features/projects');
    const projectFiles = await import('../../../../src/main/features/project_files');
    const projectLibrary = await import('../../../../src/main/features/project_library_indexer');
    const created = await projects.createProject(TEST_UID, 'Bridge Project');
    expect(created.ok).toBe(true);
    const projectId = created.ok ? created.project.project_id : '';
    const uploaded = await projectFiles.uploadProjectFile(TEST_UID, projectId, 'project-note.md', Buffer.from('project bridge alpha', 'utf8'));
    expect(uploaded.ok).toBe(true);
    await projectLibrary.drain(TEST_UID);

    const bridge = await startTestBridge({ projectId });
    try {
      const r = await rpcOnce(bridge.socketPath, {
        id: 5, token: bridge.token, method: 'library', params: { action: 'list' },
      });
      expect((r.reply as any).ok).toBe(true);
      const text = (r.reply as any).result.text;
      expect(text).toMatch(/global total=1 ready=1/);
      expect(text).toMatch(/project total=1 ready=1/);
      expect(text).toContain('scope=global path="global-note.md"');
      expect(text).toContain('scope=project path="project-note.md"');

      const search = await rpcOnce(bridge.socketPath, {
        id: 6, token: bridge.token, method: 'library', params: { action: 'search', query: 'bridge alpha', k: 10 },
      });
      expect((search.reply as any).ok).toBe(true);
      const searchText = (search.reply as any).result.text;
      expect(searchText).toContain('scope=global path="global-note.md"');
      expect(searchText).toContain('scope=project path="project-note.md"');
    } finally {
      await bridge.close();
    }
  });

  it('serves only global Library actions when no projectId is supplied', async () => {
    await seedGlobalKbFile('global-only.md', 'global only bridge alpha');
    const projects = await import('../../../../src/main/features/projects');
    const projectFiles = await import('../../../../src/main/features/project_files');
    const projectLibrary = await import('../../../../src/main/features/project_library_indexer');
    const created = await projects.createProject(TEST_UID, 'Detached Project');
    expect(created.ok).toBe(true);
    const projectId = created.ok ? created.project.project_id : '';
    const uploaded = await projectFiles.uploadProjectFile(TEST_UID, projectId, 'project-hidden.md', Buffer.from('project hidden bridge alpha', 'utf8'));
    expect(uploaded.ok).toBe(true);
    await projectLibrary.drain(TEST_UID);

    const bridge = await startTestBridge();
    try {
      const r = await rpcOnce(bridge.socketPath, {
        id: 7, token: bridge.token, method: 'library', params: { action: 'list' },
      });
      expect((r.reply as any).ok).toBe(true);
      const text = (r.reply as any).result.text;
      expect(text).toMatch(/global total=1 ready=1/);
      expect(text).not.toContain('project total=');
      expect(text).toContain('scope=global path="global-only.md"');
      const invalid = await rpcOnce(bridge.socketPath, {
        id: 71, token: bridge.token, method: 'library', params: { action: 'list', scope: 'project' },
      });
      expect(invalid.reply).toMatchObject({ ok: false });
      expect(JSON.stringify(invalid.reply)).toContain('E_BAD_INPUT');
      expect(JSON.stringify(invalid.reply)).not.toContain('global-only.md');
      expect(text).not.toMatch(/project-hidden\.md/);

      const search = await rpcOnce(bridge.socketPath, {
        id: 8, token: bridge.token, method: 'library', params: { action: 'search', query: 'bridge alpha', k: 10 },
      });
      expect((search.reply as any).ok).toBe(true);
      const searchText = (search.reply as any).result.text;
      expect(searchText).toContain('scope=global path="global-only.md"');
      expect(searchText).not.toMatch(/project-hidden\.md/);
      expect(searchText).not.toMatch(/scope=project/);
    } finally {
      await bridge.close();
    }
  });
});

describe('local_agents/bridge › current conversation history', () => {
  it('binds reads to the current chat and stops before the triggering message', async () => {
    await seedCurrentConversation();
    const bridge = await startTestBridge();
    try {
      const read = await rpcOnce(bridge.socketPath, {
        id: 40,
        token: bridge.token,
        method: 'chat_history',
        params: { action: 'read', scope: 'current', read: { page: { mode: 'latest', count: 20 } } },
      });
      expect((read.reply as any).ok).toBe(true);
      const text = (read.reply as any).result.text;
      expect(text).toContain('PUBLIC_PRIOR_CONTEXT');
      expect(text).toContain('runtime_duration_ms="9000"');
      expect(text).toContain('runtime_model_request_ms="7000"');
      expect(text).toContain('runtime_phase_timing_quality="partial"');
      expect(text).not.toContain('PRIVATE_RUNTIME_DETAIL');
      expect(text).not.toContain('PRIVATE_MODEL_TEXT');
      expect(text).not.toContain('PRIVATE_PROCESS_TEXT');
      expect(text).not.toContain('PRIVATE_DISPATCH_TEXT');
      expect(text).not.toContain('CURRENT_TRIGGER_TEXT');
      expect(text).not.toContain('LATER_CONCURRENT_TEXT');

      const paged = await rpcOnce(bridge.socketPath, {
        id: 41,
        token: bridge.token,
        method: 'chat_history',
        params: { action: 'read', scope: 'current', read: { page: { mode: 'before', index: 1, count: 20 }, cursor: 0 } },
      });
      expect((paged.reply as any).ok).toBe(true);
      expect((paged.reply as any).result.text).toContain('PUBLIC_PRIOR_CONTEXT');

      // Host-bound to this chat: a wider scope or a chosen cid reads nothing.
      for (const [id, params, expected] of [
        [42, { action: 'read', scope: 'all', read: { page: { mode: 'latest', count: 20 } } }, { code: 'invalid_arguments', invalid_fields: ['scope'] }],
        [43, { action: 'read', scope: 'all', cid: 'c1' }, { code: 'unsupported_fields' }],
        [44, { action: 'read', scope: 'current', read: { cursor: 0 }, cursor: 1 }, { code: 'conflicting_fields',
          fields: ['cursor'], argument_group: 'read' }],
      ] as const) {
        const denied = await rpcOnce(bridge.socketPath, { id, token: bridge.token, method: 'chat_history', params });
        expect((denied.reply as any).ok).toBe(false);
        expect(JSON.parse((denied.reply as any).error)).toMatchObject(expected);
        expect((denied.reply as any).error).not.toContain('PUBLIC_PRIOR_CONTEXT');
      }
    } finally {
      await bridge.close();
    }
  });
});


describe('uniform CLI bridge permissions', () => {
  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('grants %s the same context-bound tools', async (cli) => {
    const projects = await import('../../../../src/main/features/projects');
    const created = await projects.createProject(TEST_UID, 'Uniform bridge');
    if (!created.ok) throw new Error('fixture failed');
    const bridge = await startTestBridge({ cli, projectId: created.project.project_id });
    try {
      expect([...bridge.capabilities].sort()).toEqual([
        'automation', 'chat.read', 'commander.handoff', 'kb.read', 'memory.agent',
        'project.context.write', 'skills.read', 'skills.run', 'tasks.read', 'tasks.write',
      ]);
      const added = await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'memory.agent',
        params: { action: 'add', content: 'Shared bridge contract' } });
      expect((added.reply as any).ok).toBe(true);
      const memory = await import('../../../../src/main/features/memory');
      expect(memory.listEntries(TEST_UID, { project: created.project.project_id }).entries).toEqual(['Shared bridge contract']);
      expect(memory.listAgentEntries(TEST_UID, 'a1').entries).toEqual([]);
      const rejected = await rpcOnce(bridge.socketPath, { id: 2, token: bridge.token, method: 'memory.agent',
        params: { action: 'add', content: 'Forbidden', agentId: 'another-agent' } });
      expect((rejected.reply as any).ok).toBe(false);
      expect(memory.listAgentEntries(TEST_UID, 'another-agent').entries).toEqual([]);
    } finally { await bridge.close(); }
  });
});

describe('CLI browser lifetime and isolation', () => {
  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('does not grant browser to %s without an active browser task', async (cli) => {
    const bridge = await startTestBridge({ cli });
    try {
      expect(bridge.capabilities).not.toContain('browser');
      const result = await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'browser', params: { operation: 'tabs' } });
      expect(result.reply).toMatchObject({ ok: false, error: 'unknown method: browser' });
    } finally {
      await bridge.close();
    }
  });

  // 2026-11-27 (D1): CLI agents reach the same page-size field as native callers.
  it('applies a CLI caller\'s page size to the tab it opens', async () => {
    const life = await import('../../../../src/main/features/web_assist_lifecycle');
    life.beginBrowserTaskRun(TEST_UID, 'c1', 'browser-size');
    const bridge = await startTestBridge();
    browserHost.openModelWebAssist.mockReset().mockResolvedValue({ ok: true, active_tab_id: 'abcdefabcdef' });
    browserHost.setModelWebAssistPageSize.mockClear();
    try {
      const result: any = await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'browser',
        params: { operation: 'open', url: 'https://example.com/', viewport: '390x844' } });
      expect(result.reply.result.isError).toBeUndefined();
      expect(JSON.parse(result.reply.result.content)).toEqual({ ok: true, active_tab_id: 'abcdefabcdef' });
      expect(browserHost.setModelWebAssistPageSize).toHaveBeenCalledWith(TEST_UID, 'c1', 'abcdefabcdef', '390x844');
    } finally {
      await bridge.close();
      life.finishBrowserTaskRun(TEST_UID, 'c1', 'browser-size');
    }
  });

  it.each(['task-end', 'account-change', 'bridge-close', 'call-cancel'] as const)('serializes browser work and rejects queued mutations after %s', async (change) => {
    const life = await import('../../../../src/main/features/web_assist_lifecycle');
    const users = await import('../../../../src/main/features/users');
    life.beginBrowserTaskRun(TEST_UID, 'c1', 'browser-queue');
    const bridge = await startTestBridge();
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    browserHost.openModelWebAssist.mockReset().mockImplementation(async () => {
      started();
      await gate;
      return { ok: true };
    });
    const socket = net.createConnection(bridge.socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const waiters = new Map<number, (value: any) => void>();
    const request = (id: number, method: string, params: Record<string, unknown>) => new Promise<any>(resolve => {
      waiters.set(id, resolve);
      socket.write(JSON.stringify({ id, token: bridge.token, method, params }) + '\n');
    });
    socket.on('data', chunk => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const reply = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        waiters.get(reply.id)?.(reply);
        waiters.delete(reply.id);
      }
    });
    socket.on('close', () => { for (const done of waiters.values()) done(null); waiters.clear(); });
    socket.on('error', () => {});
    await new Promise<void>(resolve => socket.once('connect', resolve));
    const first = request(1, 'browser', { operation: 'open', url: 'https://example.com/first' });
    await entered;
    const second = request(2, 'browser', { operation: 'open', url: 'https://example.com/second' });
    // A later frame on the same socket proves the second action was admitted
    // while the first is pending; it must not run before that action settles.
    await request(3, 'unknown-read-barrier', {});
    expect(browserHost.openModelWebAssist).toHaveBeenCalledTimes(1);
    try {
      if (change === 'task-end') life.finishBrowserTaskRun(TEST_UID, 'c1', 'browser-queue');
      if (change === 'account-change') users.activateUser('other-account');
      if (change === 'bridge-close') await bridge.close();
      if (change === 'call-cancel') expect(await request(4, 'connectors.cancel', { call_id: 2 })).toMatchObject({ result: { cancelled: true } });
      release();
      const [, queued] = await Promise.all([first, second]);
      if (change === 'bridge-close') expect(queued).toBeNull();
      else {
        expect(queued).toMatchObject({ ok: true, result: { isError: true } });
        expect(JSON.parse(queued.result.content).code).toBe('task_run_ended');
      }
      expect(browserHost.openModelWebAssist).toHaveBeenCalledTimes(1);
    } finally {
      release();
      socket.destroy();
      if (change !== 'bridge-close') await bridge.close();
      life.finishBrowserTaskRun(TEST_UID, 'c1', 'browser-queue');
    }
  });
});


it('rejects invalid or unapproved CLI invocations without dispatching them', async () => {
  bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
    instance: { id: 'gmail', display_name: 'Gmail' },
    tools: [{ name: 'GMAIL_SEND_EMAIL', description: 'Send email', input_schema: {} }],
  }] as any);
  bridgeActionConfirmMock.request.mockResolvedValue(false);
  const bridge = await startTestBridge({ runId: 'connector-telemetry' });
  try {
    const replies: unknown[] = [];
    for (const params of [
      { connector_id: 'private-canary', tool_name: 'private-canary' },
      { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: { to: 'private-canary' } },
    ]) {
      const reply = (await rpcOnce(bridge.socketPath, { id: 1, token: bridge.token, method: 'connectors.call', params })).reply;
      expect(reply).toMatchObject({ ok: false });
      replies.push(reply);
    }
    expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    expect(replies).toHaveLength(2);
  } finally { await bridge.close(); }
});
