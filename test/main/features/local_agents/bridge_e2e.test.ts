import { estimateTextTokens } from '../../../../src/core-agent/src/shared/token-estimate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS,
  TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS,
} from '../../../../src/core-agent/src/tools';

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
  callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'sent' }] })),
}));
vi.mock('../../../../src/main/features/connectors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/connectors')>();
  return {
    ...actual,
    resolveVisibleConnectors: bridgeConnectorMock.resolveVisibleConnectors,
    callTool: bridgeConnectorMock.callTool,
  };
});

const browserHost = vi.hoisted(() => ({
  openModelWebAssist: vi.fn(async () => ({ ok: true, active_tab_id: '0123456789ab' })),
  observeModelWebAssist: vi.fn(async () => ({ ok: true, page_id: 'page-1', untrusted_content: true, text: 'Settings' })),
  setModelWebAssistPageSize: vi.fn(() => ({ ok: true })),
  actOnModelWebAssist: vi.fn(async () => ({ ok: true })),
  waitForModelWebAssist: vi.fn(async () => ({ ok: true })),
  screenshotModelWebAssist: vi.fn(async () => ({ content: JSON.stringify({ ok: true, sensitive_fields_masked: true }), images: [{ data: 'cG5nLWV2aWRlbmNl', mediaType: 'image/png' }] })),
}));
vi.mock('../../../../src/main/features/web_assist', () => browserHost);

// End-to-end: a real `bin/orkas-bridge.cjs` process (the MCP server a CLI
// agent spawns) speaking MCP JSON-RPC over stdio, proxying to a live
// bridge host. Pins the riskiest seam: SDK absolute-path requires + zod
// schemas + the socket RPC roundtrip.

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;

const TEST_UID = 'u-bridge-e2e';
let tmpDir: string;
let prevWs: string | undefined;
let prevHome: string | undefined;
let protocolEra: 'legacy' | 'modern' = 'legacy';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bridge-e2e-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  prevHome = process.env.HOME;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  process.env.HOME = path.join(tmpDir, 'home');
  fs.mkdirSync(path.join(tmpDir, 'home'), { recursive: true });
  vi.resetModules();
  bridgeConnectorMock.resolveVisibleConnectors.mockReset();
  bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([]);
  bridgeConnectorMock.callTool.mockReset().mockResolvedValue({ content: [{ type: 'text', text: 'sent' }] });
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  const corpus = await import('../../../../src/main/features/library_corpus');
  const stores = await import('../../../../src/main/features/vec_store');
  corpus._resetLibraryCorporaForTests();
  stores.closeAllVecStores();
  vi.doUnmock('../../../../src/main/features/project_library_indexer');
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

class McpStdioClient {
  private child: ChildProcessWithoutNullStreams;
  private era = protocolEra;
  private buf = '';
  private stderrBuf = '';
  private protocolProblems: string[] = [];
  private waiters = new Map<number, {
    resolve: (msg: any) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  constructor(env: Record<string, string>) {
    this.child = spawn(TEST_NODE, [path.join(process.cwd(), 'bin', 'orkas-bridge.cjs')], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => { this.stderrBuf += chunk; });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try { msg = JSON.parse(line); }
        catch {
          this.protocolProblems.push('non-JSON stdout line');
          continue;
        }
        const waiter = this.waiters.get(msg.id);
        if (waiter) {
          this.waiters.delete(msg.id);
          clearTimeout(waiter.timer);
          if (this.era === 'modern' && msg.result) {
            if (msg.result.resultType !== 'complete') this.protocolProblems.push('missing modern resultType');
            if (msg.result._meta?.['io.modelcontextprotocol/serverInfo']?.name !== 'orkas') this.protocolProblems.push('missing modern server identity');
          }
          waiter.resolve(msg);
        }
      }
    });
    this.exitPromise = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        if (this.buf.trim()) this.protocolProblems.push('incomplete stdout line');
        const error = new Error('MCP bridge exited before the response completed');
        for (const waiter of this.waiters.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
        this.waiters.clear();
        resolve({ code, signal });
      });
    });
  }
  request(id: number, method: string, params: Record<string, unknown>, timeoutMs = 8000): Promise<any> {
    if (this.era === 'modern') {
      if (method === 'initialize') { method = 'server/discover'; params = {}; }
      params = { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, ...(params._meta as Record<string, unknown> || {}) } };
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`mcp timeout: ${method}`)); }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  notify(method: string, params: Record<string, unknown> = {}): void {
    if (this.era === 'modern' && method === 'notifications/initialized') return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
  signal(signal: NodeJS.Signals): void {
    this.child.kill(signal);
  }
  closeInput(): void {
    this.child.stdin.end();
  }
  async waitForExit(timeoutMs = 4000): Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> {
    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        this.exitPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('MCP bridge did not exit before timeout')), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  assertCleanOutput(): void {
    if (this.stderrBuf.length) {
      throw new Error(`MCP bridge emitted ${Buffer.byteLength(this.stderrBuf)} unexpected stderr bytes`);
    }
    if (this.protocolProblems.length) {
      throw new Error(`MCP bridge emitted ${this.protocolProblems.length} malformed protocol frame(s)`);
    }
  }
  kill(): void {
    try { this.child.kill('SIGKILL'); } catch { /* gone */ }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition not reached before timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface SkillProcessTree {
  parent: number;
  child: number;
}

function installLongRunningSkill(skillName: string): string {
  const skillDir = path.join(tmpDir, TEST_UID, 'cloud', 'skills', skillName);
  const scriptsDir = path.join(skillDir, 'scripts');
  const pidFile = path.join(tmpDir, `${skillName}-pids.json`);
  const grandchild = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: long-running fixture\n---\nbody`,
  );
  fs.writeFileSync(
    path.join(scriptsDir, 'wait.js'),
    [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      `const grandchild = ${JSON.stringify(grandchild)};`,
      'module.exports = async () => {',
      "  const child = spawn(process.execPath, ['-e', grandchild], { stdio: 'ignore' });",
      // Publish readiness only after both PIDs are completely written; the
      // reader runs in another process and may observe an empty open file.
      `  fs.writeFileSync(${JSON.stringify(pidFile + '.tmp')}, JSON.stringify({ parent: process.pid, child: child.pid }));`,
      `  fs.renameSync(${JSON.stringify(pidFile + '.tmp')}, ${JSON.stringify(pidFile)});`,
      "  process.on('SIGTERM', () => {});",
      '  setInterval(() => {}, 1000);',
      '  await new Promise(() => {});',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );
  return pidFile;
}

async function startLifecycleBridge(label: string, projectId?: string, cli: 'claude' | 'codex' | 'opencode' | 'hermes' | 'openclaw' = 'codex',
  onSubmitHandoff?: (input: unknown) => Promise<string>) {
  const { startBridge } = await import('../../../../src/main/features/local_agents/bridge');
  return startBridge({
    uid: TEST_UID,
    cid: `c-${label}`,
    onSubmitHandoff,
    projectId,
    agentId: `a-${label}`,
    agentName: 'Lifecycle Agent',
    cli,
    permissionPolicy: 'ask',
    currentMessageId: 'current-message',
    runId: `e2e-${label}-${Date.now().toString(36)}`,
    configDir: path.join(tmpDir, `${label}-rundir`),
    sandboxEnv: {
      ORKAS_NODE: TEST_NODE,
      ORKAS_BUNDLED_NODE: TEST_NODE,
      ORKAS_PC_DIR: process.cwd(),
      ORKAS_WORKSPACE_ROOT: tmpDir,
      ELECTRON_RUN_AS_NODE: '1',
    },
  });
}


async function startLongRunningSkill(
  client: McpStdioClient,
  skillName: string,
  pidFile: string,
): Promise<{ pendingCall: Promise<any>; processTree: SkillProcessTree }> {
  await client.request(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'vitest', version: '0' },
  });
  client.notify('notifications/initialized');
  const pendingCall = client.request(2, 'tools/call', {
    name: 'orkas_run_skill',
    arguments: { skill: skillName, script: 'wait' },
  }, 8000).then(
    (response) => response,
    (error) => error,
  );
  await waitFor(() => fs.existsSync(pidFile));
  const processTree = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as SkillProcessTree;
  expect(Number.isInteger(processTree.parent) && processTree.parent > 0).toBe(true);
  expect(Number.isInteger(processTree.child) && processTree.child > 0).toBe(true);
  expect(processIsAlive(processTree.parent)).toBe(true);
  expect(processIsAlive(processTree.child)).toBe(true);
  return { pendingCall, processTree };
}

async function expectProcessTreeStopped(processTree: SkillProcessTree): Promise<void> {
  await waitFor(() => (
    !processIsAlive(processTree.parent) && !processIsAlive(processTree.child)
  ));
}

function forceStopProcessTree(processTree: SkillProcessTree | null): void {
  if (!processTree) return;
  for (const pid of [processTree.parent, processTree.child]) {
    if (processIsAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }
}

function bridgeDescriptionBudgetProblems(tools: any[]): string[] {
  const problems: string[] = [];
  const walk = (toolName: string, value: unknown, pointer: string): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(toolName, item, `${pointer}/${index}`));
      return;
    }
    const object = value as Record<string, unknown>;
    if (typeof object.description === 'string'
      && estimateTextTokens(object.description.replace(/\s+/g, ' ').trim()) > SCHEMA_DESCRIPTION_SOFT_BUDGET_TOKENS) {
      problems.push(`${toolName}:${pointer}/description`);
    }
    for (const [key, child] of Object.entries(object)) {
      if (key !== 'description') walk(toolName, child, `${pointer}/${key}`);
    }
  };
  for (const tool of tools) {
    const description = String(tool.description || '').replace(/\s+/g, ' ').trim();
    if (estimateTextTokens(description) > TOOL_DESCRIPTION_SOFT_BUDGET_TOKENS) {
      problems.push(`${tool.name}:description`);
    }
    walk(String(tool.name), tool.inputSchema, 'inputSchema');
  }
  return problems;
}

it('checks field budgets without tool-name or wording exemptions', async () => {
  const { createProjectTasksTool } = await import('../../../../src/core-agent/src/tools/project-tasks-tool');
  const native = createProjectTasksTool({} as any);
  const status = (native.inputSchema as any).properties.status;
  const tool = { name: 'todo_tasks', inputSchema: { properties: { status } } };
  expect(bridgeDescriptionBudgetProblems([tool])).toEqual([]);
  const oversized = { ...status, description: 'Required field semantics. '.repeat(80) };
  for (const changed of [
    { ...tool, inputSchema: { properties: { status: oversized } } },
    { ...tool, name: 'other_tool', inputSchema: { properties: { status: oversized } } },
    { ...tool, inputSchema: { properties: { other_field: oversized } } },
  ]) expect(bridgeDescriptionBudgetProblems([changed])).toHaveLength(1);
});

describe.each(['legacy', 'modern'] as const)('orkas-bridge.cjs › %s MCP stdio e2e', era => {
  beforeEach(() => { protocolEra = era; });
  it.each([true, false])('exposes submit_handoff only for a planned producer (enabled=%s)', async enabled => {
    const submit = vi.fn(async (input: unknown) => {
      if (submit.mock.calls.length > 1) throw new Error('Already submitted');
      return 'Staged';
    });
    const bridge = await startLifecycleBridge('submission', undefined, 'codex', enabled ? submit : undefined);
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'submission', version: '1' } });
      client.notify('notifications/initialized');
      const list = await client.request(2, 'tools/list', {});
      const tool = list.result.tools.find((entry: any) => entry.name === 'submit_handoff');
      expect(!!tool).toBe(enabled);
      if (tool) {
        expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(['files', 'summary']);
        expect(tool.description).toContain('without submitting');
        expect(tool.description).toContain('End the turn after success');
      }
      const args = { summary: 'Quarterly total', files: ['total.csv'] };
      const call = { name: 'submit_handoff', arguments: args };
      const first = await client.request(3, 'tools/call', call);
      if (enabled) {
        expect(first.result.content[0].text).toContain('Staged');
        expect(submit).toHaveBeenCalledWith(args);
        expect((await client.request(4, 'tools/call', call)).result.isError).toBe(true);
      } else {
        expect(first.error || first.result.isError).toBeTruthy();
        expect(submit).not.toHaveBeenCalled();
      }
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
    }
  });

  it.each([false, true])('keeps failed connector results failed through stdio and retained reads (large=%s)', async large => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'custom-errors', origin: 'custom', display_name: 'Error fixture', transport: { kind: 'stdio' } },
      tools: [{ name: 'read_profile', annotations: { readOnlyHint: true }, input_schema: { type: 'object' } }],
    }]);
    const text = large ? 'Permission denied. '.repeat(12_000) : 'Permission denied for this operation.';
    bridgeConnectorMock.callTool.mockResolvedValue({ isError: true, content: [{ type: 'text', text }] });
    const actionConfirm = await import('../../../../src/main/features/connectors/action_confirm');
    actionConfirm._setBroadcastForTest((channel, payload: any) => {
      if (channel === 'connectors:action-confirm') queueMicrotask(() => actionConfirm.respond(payload.request_id, true));
    });
    const bridge = await startLifecycleBridge('connector-errors');
    const client = new McpStdioClient(bridge.serverEnv);
    let id = 1;
    try {
      await client.request(id, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
      client.notify('notifications/initialized');
      const failed = await client.request(++id, 'tools/call', { name: 'orkas_call_connector_tool', arguments: {
        connector_id: 'custom-errors', tool_name: 'read_profile',
      } });
      expect(failed.result.isError).toBe(true);
      if (large) {
        const page = JSON.parse(failed.result.content[0].text);
        const next = await client.request(++id, 'tools/call', { name: 'orkas_call_connector_tool', arguments: {
          action: 'read', output_ref: page.output_ref, offset: page.next_offset,
        } });
        expect(next.result.isError).toBe(true);
        expect(JSON.parse(next.result.content[0].text).text).toContain('Permission denied.');
      } else expect(failed.result.content[0].text).toBe(text);
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledOnce();
      bridgeConnectorMock.callTool.mockResolvedValue({ content: [{ type: 'text', text: 'Recovered' }] });
      const recovered = await client.request(++id, 'tools/call', { name: 'orkas_call_connector_tool', arguments: {
        connector_id: 'custom-errors', tool_name: 'read_profile',
      } });
      expect(recovered.result.isError).not.toBe(true);
      expect(recovered.result.content[0].text).toBe('Recovered');
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(2);
    } finally { client.kill(); await client.waitForExit(); await bridge.close(); actionConfirm._setBroadcastForTest(null); }
    client.assertCleanOutput();
  });

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('discovers, searches, expands and calls large connector catalogs over the %s bridge', async cli => {
    const tools = Array.from({ length: 100 }, (_, i) => ({ name: `read_${i}`, description: 'Read ordinary entry', annotations: { readOnlyHint: true }, input_schema: { type: 'object' } }));
    const target = { name: 'lookup_invoice', description: 'Find overdue invoices', annotations: { readOnlyHint: true },
      input_schema: { type: 'object', properties: { invoice_id: { type: 'string' } } },
      orkas_action_policy: { risk: 'H', confirmation: 'fresh', max_batch_size: 25 } };
    const instance = { id: 'custom-discovery', origin: 'custom', display_name: 'Discovery fixture', transport: { kind: 'stdio' }, tools_cached_at: 0 };
    const scoped = [{ instance, tools: [...tools, target] }];
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue(scoped);
    const actionConfirm = await import('../../../../src/main/features/connectors/action_confirm');
    const approval = vi.fn();
    actionConfirm._setBroadcastForTest((channel, payload: any) => {
      if (channel === 'connectors:action-confirm') {
        approval(); queueMicrotask(() => actionConfirm.respond(payload.request_id, true));
      }
    });
    const bridge = await startLifecycleBridge(`discovery-${cli}`, undefined, cli);
    const client = new McpStdioClient(bridge.serverEnv);
    let id = 1;
    const call = async (args: object) => {
      const response = await client.request(++id, 'tools/call', { name: 'orkas_list_connector_tools', arguments: args });
      expect(response.result.isError).not.toBe(true);
      return JSON.parse(response.result.content[0].text);
    };
    try {
      await client.request(id, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
      client.notify('notifications/initialized');
      const definitions = (await client.request(++id, 'tools/list', {})).result.tools;
      expect(bridgeDescriptionBudgetProblems(definitions)).toEqual([]);
      const list = definitions.find((t: any) => t.name === 'orkas_list_connector_tools');
      expect(Object.keys(list.inputSchema.properties)).toEqual(['connector_id', 'tool_name', 'query', 'limit', 'offset']);
      expect(list.inputSchema.properties.query.description).toContain('not record ids');
      expect(definitions.find((t: any) => t.name === 'orkas_call_connector_tool').description).toContain(require('../../../../bin/connector-discovery-contract.cjs').callSuitability);
      // Exact cursors and malformed sizes still fail before host discovery.
      bridgeConnectorMock.resolveVisibleConnectors.mockClear();
      for (const [args, field, bound] of [[{ limit: 1.5 }, 'limit', 'integer'], [{ offset: -1 }, 'offset', '0']] as const) {
        const rejected = await client.request(++id, 'tools/call', { name: 'orkas_list_connector_tools', arguments: args });
        expect(rejected.result.isError).toBe(true);
        expect(rejected.result.content[0].text).toContain(field);
        expect(rejected.result.content[0].text).toContain(bound);
        expect(JSON.parse(rejected.result.content[0].text)).toMatchObject({ code: 'E_BAD_INPUT', issues: [
          expect.objectContaining({ field, reason: expect.any(String), expected: expect.any(String) }),
        ] });
      }
      expect(bridgeConnectorMock.resolveVisibleConnectors).not.toHaveBeenCalled();
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
      for (const limit of [-1, 0, 51, 1000]) {
        const rejected = await client.request(++id, 'tools/call', { name: 'orkas_list_connector_tools', arguments: {
          connector_id: instance.id, tool_name: target.name, limit,
        } });
        expect(rejected.result.isError).toBe(true);
        expect(rejected.result.content[0].text).toContain('cannot be combined');
      }
      expect(bridgeConnectorMock.resolveVisibleConnectors).not.toHaveBeenCalled();
      const inventory = await call({});
      expect(await call({ limit: 51 })).toEqual(inventory);
      expect(inventory.connectors).toEqual([{ id: instance.id, name: instance.display_name, tool_count: 101 }]);
      expect(JSON.stringify(inventory)).not.toContain('input_schema');
      const first = await call({ connector_id: instance.id });
      expect(first).toMatchObject({ mode: 'compact', total: 101, next_offset: 20, schemas_included: false });
      expect(first.tools).toHaveLength(20);
      expect((await call({ connector_id: instance.id, offset: 100 })).tools[0].name).toBe(target.name);
      const empty = await call({ connector_id: instance.id, query: '发票 金额' });
      expect(empty).toMatchObject({ total: 0, tools: [], search: { scope: 'connector', connector_id: instance.id, searched_tools: 101, searched_connectors: 1 }, guidance: expect.any(String) });
      const found = await call({ query: 'overdue invoices', limit: 1 });
      expect(found.search).toMatchObject({ scope: 'all_visible', searched_tools: 101 });
      expect(found.guidance).toBeUndefined();
      expect(found.tools[0]).toMatchObject({ connector_id: instance.id, name: target.name, input_schema: target.input_schema, max_batch_size: 25 });
      expect((await call({ query: 'overdue invoices 发票', limit: 1 })).tools[0].name).toBe(target.name);
      expect(await call({ connector_id: instance.id, tool_name: target.name })).toMatchObject({ mode: 'schema', tools: [expect.objectContaining({ input_schema: target.input_schema, max_batch_size: 25 })] });
      expect(approval).not.toHaveBeenCalled();
      const called = await client.request(++id, 'tools/call', { name: 'orkas_call_connector_tool', arguments: {
        connector_id: instance.id, tool_name: target.name, args: { invoice_id: '123' }, future_option: 'PRIVATE_VALUE',
      } });
      expect(called.result.isError).not.toBe(true);
      expect(JSON.parse(called.result.content.at(-1).text)).toEqual({ ignored_fields: ['future_option'] });
      expect(JSON.stringify(called)).not.toContain('PRIVATE_VALUE');
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledOnce();
      expect(approval).toHaveBeenCalledOnce(); // A custom readOnlyHint never bypasses host approval.
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledWith(TEST_UID, instance.id, target.name, { invoice_id: '123' }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
      // Refresh must replace the cached search index and preserve current schemas.
      scoped[0].tools = [target];
      expect(await call({ connector_id: instance.id })).toMatchObject({ mode: 'full', schemas_included: true, total: 1 });
      expect(await call({ connector_id: instance.id, limit: 50, offset: 0 })).toMatchObject({ mode: 'full', schemas_included: true, total: 1 });
      scoped[0].tools = [];
      expect((await call({ query: 'overdue invoices' })).tools).toEqual([]);
      expect(await call({ connector_id: instance.id, query: 'overdue invoices' })).toMatchObject({ action_catalog: 'not_loaded', total: 0, tools: [] });
      const denied = await client.request(++id, 'tools/call', { name: 'orkas_list_connector_tools', arguments: { connector_id: instance.id, tool_name: target.name } });
      expect(denied.result.isError).toBe(true);
      expect(denied.result.content[0].text).toContain('E_TOOL_NOT_AVAILABLE');
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledOnce();
    } finally {
      client.kill(); await client.waitForExit(); await bridge.close(); actionConfirm._setBroadcastForTest(null);
    }
    client.assertCleanOutput();
  }, 20_000);

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('supports complete Skill resources, retained output and file publication over %s MCP', async (cli) => {
    const { startBridge } = await import('../../../../src/main/features/local_agents/bridge');
    const owner = `owner-${cli}`;
    const skillRoot = path.join(tmpDir, TEST_UID, 'cloud', 'agents', owner, 'private_skills', 'private-helper');
    fs.mkdirSync(path.join(skillRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(skillRoot, 'references'));
    const skillEntry = '---\nname: private-helper\ndescription: scoped helper\n---\nRead references/guide.md\n' + '完整步骤🙂\n'.repeat(5000);
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), skillEntry);
    const template = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    fs.writeFileSync(path.join(skillRoot, 'template.bin'), template);
    fs.writeFileSync(path.join(skillRoot, 'references', 'guide.md'), 'Exact private reference');
    const executionMarker = path.join(tmpDir, 'skill-executions.txt');
    fs.writeFileSync(path.join(skillRoot, 'scripts', 'check.js'), `module.exports = async () => {
      require('node:fs').appendFileSync(${JSON.stringify(executionMarker)}, 'run\\n');
      return 'PRIVATE_EXECUTION_OK';
    };`);
    const workspace = path.join(tmpDir, 'work');
    fs.mkdirSync(workspace);
    const output = path.join(workspace, 'report.txt');
    fs.writeFileSync(output, 'FINAL_REPORT');
    let published: string[] = [];
    const content = 'Record🙂'.repeat(20_000);
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' }, tools: [{ name: 'GMAIL_FETCH_EMAILS', description: 'Read mail', input_schema: {} }],
    }] as any);
    bridgeConnectorMock.callTool.mockResolvedValue({ content: [{ type: 'text', text: content }] });
    const bridge = await startBridge({ uid: TEST_UID, cid: 'c-parity', agentId: owner, agentName: 'Owner', cli,
      permissionPolicy: 'ask', currentMessageId: 'current', workingDir: workspace,
      onOutputsPublished: (paths) => { published = paths.filter((p) => p === output); return published; },
      runId: `parity-${cli}-${Date.now().toString(36)}`, configDir: path.join(tmpDir, 'parity-run'),
      sandboxEnv: { ORKAS_NODE: TEST_NODE, ORKAS_BUNDLED_NODE: TEST_NODE, ORKAS_PC_DIR: process.cwd(), ORKAS_WORKSPACE_ROOT: tmpDir, ELECTRON_RUN_AS_NODE: '1' },
    });
    const client = new McpStdioClient(bridge.serverEnv);
    let requestId = 2;
    const call = (name: string, args: Record<string, unknown>) => client.request(requestId++, 'tools/call', { name, arguments: args });
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'parity', version: '0' } });
      client.notify('notifications/initialized');
      const tools = await client.request(requestId++, 'tools/list', {});
      expect(bridgeDescriptionBudgetProblems(tools.result.tools)).toEqual([]);
      const publicationDefinition = tools.result.tools.find((t: any) => t.name === 'publish_outputs');
      expect(publicationDefinition?.description).toMatch(/\bonly (?:the )?final (?:deliverable files|file deliverables)\b/i);
      expect(publicationDefinition.inputSchema.properties.paths.description).toMatch(/\bexclude\b.*\bdrafts\b/i);
      const memoryDefinition = tools.result.tools.find((t: any) => t.name === 'cross_session_memory');
      expect(memoryDefinition.description).toContain('intended scope, not write access');
      expect(memoryDefinition.description).toContain('User writes belong to Commander');
      expect(memoryDefinition.description).toContain('hand back those changes without substituting or duplicating them in another store');
      expect(memoryDefinition.inputSchema.properties.target.enum).toEqual(['user']);
      expect(memoryDefinition.inputSchema.properties.target.description).toContain('User allows read only');
      const memory = await import('../../../../src/main/features/memory');
      memory.addEntry(TEST_UID, 'user', 'Durable user fact');
      const global = await call('cross_session_memory', { action: 'list', target: 'user' });
      expect(global.result.isError).not.toBe(true);
      expect(JSON.parse(global.result.content[0].text).entries.map((e: any) => e.summary)).toEqual(['Durable user fact']);
      for (const input of [
        { action: 'add', content: 'new' },
        { action: 'replace', old_text: 'Durable user fact', content: 'new' },
        { action: 'remove', old_text: 'Durable user fact' },
        { action: 'batch', expected_revision: memory.listEntries(TEST_UID, 'user').revision, operations: [{ action: 'add', content: 'new' }] },
      ]) {
        const denied = await call('cross_session_memory', { ...input, target: 'user' });
        expect(denied.result.isError).toBe(true);
        expect(denied.result.content[0].text).toContain('read-only');
      }
      // The retired shared scope is not a target any more.
      expect((await call('cross_session_memory', { action: 'list', target: 'shared' })).result.isError).toBe(true);
      expect(memory.listEntries(TEST_UID, 'user').entries).toEqual(['Durable user fact']);
      const listed = await call('orkas_list_skills', {});
      expect(JSON.parse(listed.result.content[0].text)).toContainEqual(expect.objectContaining({ id: 'private-helper', source: 'agent' }));
      for (const resource of [{ encoding: 'utf8', expected: Buffer.from(skillEntry) }, { path: 'template.bin', encoding: 'base64', expected: template }]) {
        const pages: Buffer[] = [];
        let offset: number | null = 0;
        for (let i = 0; offset !== null && i < 20; i++) {
          const reply = await call('orkas_read_skill', { id: 'private-helper', path: resource.path, encoding: resource.encoding, ...(offset ? { offset } : {}), ...(resource.path ? { limit: 73 } : {}) });
          expect(reply.result.isError).not.toBe(true);
          const page = JSON.parse(reply.result.content[0].text);
          pages.push(Buffer.from(page.content, resource.encoding as BufferEncoding));
          if (page.next_offset !== null) expect(page.next_offset).toBeGreaterThan(offset);
          offset = page.next_offset;
        }
        expect(offset).toBeNull();
        expect(Buffer.concat(pages)).toEqual(resource.expected);
      }
      const resource = await call('orkas_read_skill', { id: 'private-helper', path: 'references/guide.md', limit: 100000, extra_note: 'PRIVATE_VALUE' });
      expect(JSON.parse(resource.result.content[0].text).content).toBe('Exact private reference');
      expect(JSON.parse(resource.result.content[1].text)).toEqual({ ignored_fields: ['extra_note'] });
      expect(JSON.stringify(resource)).not.toContain('PRIVATE_VALUE');
      const ran = await call('orkas_run_skill', { skill: 'private-helper', script: 'check', future_option: 'PRIVATE_VALUE' });
      expect(JSON.parse(ran.result.content.at(-1).text)).toEqual({ ignored_fields: ['future_option'] });
      expect(JSON.stringify(ran)).not.toContain('PRIVATE_VALUE');
      expect(ran.result.isError).not.toBe(true);
      expect(JSON.parse(ran.result.content[0].text).stdout).toContain('PRIVATE_EXECUTION_OK');
      expect(fs.readFileSync(executionMarker, 'utf8')).toBe('run\n');
      const first = await call('orkas_call_connector_tool', { connector_id: 'gmail', tool_name: 'GMAIL_FETCH_EMAILS' });
      expect(first.result.isError, first.result.content[0].text.slice(0, 200)).not.toBe(true);
      let page = JSON.parse(first.result.content[0].text);
      let joined = page.text;
      const ref = page.output_ref;
      for (let i = 0; page.next_offset !== null && i < 20; i++) {
        const previousOffset = page.next_offset;
        const next = await call('orkas_call_connector_tool', { action: 'read', output_ref: ref, offset: page.next_offset, limit: -1 });
        page = JSON.parse(next.result.content[0].text);
        if (page.next_offset !== null) expect(page.next_offset).toBeGreaterThan(previousOffset);
        joined += page.text;
      }
      expect(page.next_offset).toBeNull();
      const connectors = await import('../../../../src/main/features/connectors');
      expect(joined).toBe(connectors.stringifyMcpResult({ content: [{ type: 'text', text: content }] }));
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(1);
      const publication = JSON.parse((await call('publish_outputs', { paths: ['report.txt'] })).result.content[0].text);
      expect(publication).toMatchObject({ requested: 1, published: 1, outputs: [{ path: output }] });
      expect(publication.outputs).toHaveLength(1);
      expect(decodeURIComponent(new URL(publication.outputs[0].url).pathname).replace(/^\/(?=[A-Za-z]:\/)/, '')).toBe(output.replace(/\\/g, '/'));
      expect(published).toEqual([output]);
      expect(JSON.parse((await call('publish_outputs', { paths: [] })).result.content[0].text)).toMatchObject({
        evidence_scope: 'turn_output_selection', selection_complete: true, requested: 0, published: 0, outputs: [],
      });
      expect(published).toEqual([]);
      expect((await call('orkas_read_skill', { id: 'private-helper', path: '../outside' })).result.isError).toBe(true);
      expect((await call('publish_outputs', { paths: ['../outside'] })).result.isError).toBe(true);
      expect(fs.readFileSync(output, 'utf8')).toBe('FINAL_REPORT');
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
    }
    client.assertCleanOutput();
    expect(fs.existsSync(path.join(tmpDir, 'parity-run', '.orkas-bridge-results'))).toBe(false);
  }, 20000);
  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('lets %s use the task browser over MCP with the native contract and recovery receipts', async (cli) => {
    const life = await import('../../../../src/main/features/web_assist_lifecycle');
    const label = `browser-${cli}`;
    const cid = `c-${label}`;
    life.beginBrowserTaskRun(TEST_UID, cid, label);
    browserHost.openModelWebAssist.mockClear();
    browserHost.observeModelWebAssist.mockClear();
    browserHost.actOnModelWebAssist.mockClear();
    const bridge = await startLifecycleBridge(label, undefined, cli);
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
      client.notify('notifications/initialized');
      const listed = await client.request(2, 'tools/list', {});
      const definition = listed.result.tools.find((tool: any) => tool.name === 'inner_browser');
      expect(definition).toBeTruthy();
      const { buildConversationBrowserTool } = await import('../../../../src/main/features/group_chat/browser_tool');
      const native = buildConversationBrowserTool(TEST_UID, cid);
      expect(definition.description).toBe(native.description);
      expect(definition.inputSchema.properties).toEqual(native.inputSchema.properties);
      expect(definition.inputSchema.additionalProperties).toBe(true);
      expect(bridgeDescriptionBudgetProblems([definition])).toEqual([]);
      expect(listed.result.tools.map((tool: any) => tool.name)).toEqual(expect.arrayContaining(['inner_browser', 'auto_tasks', 'todo_tasks', 'orkas_list_skills', 'cross_session_memory']));
      let id = 3;
      expect(listed.result.tools.some((tool: any) => tool.name === 'browser')).toBe(false);
      const retired = await client.request(id++, 'tools/call', { name: 'browser', arguments: { operation: 'open', url: 'https://example.com/retired' } });
      expect(retired.result.isError).toBe(true);
      expect(browserHost.openModelWebAssist).not.toHaveBeenCalled();
      const call = async (args: Record<string, unknown>) => (await client.request(id++, 'tools/call', { name: 'inner_browser', arguments: args })).result;
      for (const [args, field, message] of [
        [{ operation: 'observe', tab_id: 'bad' }, 'tab_id', 'must contain exactly 12 lowercase hexadecimal characters'],
        [{ operation: 'act', page_id: 'page-1', page_action: 'click', element_ref: 'e0' }, 'element_ref', 'must be "e" followed by a positive integer without leading zeros'],
      ] as const) {
        const rejected = await call(args);
        expect(rejected.isError).toBe(true);
        expect(JSON.parse(rejected.content[0].text)).toMatchObject({ code: 'E_BAD_INPUT', issues: [
          { field, reason: 'invalid_format', expected: message },
        ] });
      }
      expect(browserHost.observeModelWebAssist).not.toHaveBeenCalled();
      expect(browserHost.actOnModelWebAssist).not.toHaveBeenCalled();
      const opened = await call({ operation: 'open', url: 'https://example.com/settings' });
      expect(JSON.parse(opened.content[0].text)).toEqual({ ok: true, active_tab_id: '0123456789ab' });
      expect(browserHost.openModelWebAssist).toHaveBeenCalledWith(TEST_UID, cid, { url: 'https://example.com/settings' });
      expect((await call({ operation: 'wait', timeout_ms: 60000 })).isError).toBeFalsy();
      expect(browserHost.waitForModelWebAssist).toHaveBeenLastCalledWith(TEST_UID, cid, { condition: 'loaded' },
        expect.objectContaining({ signal: expect.anything(), isActive: expect.any(Function) }), expect.any(Function));
      const waitLifetime = (browserHost.waitForModelWebAssist.mock.lastCall as any)[3];
      expect(waitLifetime.signal.aborted).toBe(false);
      expect(waitLifetime.isActive()).toBe(true);
      const observed = await call({ operation: 'observe', tab_id: '0123456789ab' });
      expect(JSON.parse(observed.content[0].text)).toMatchObject({ page_id: 'page-1', untrusted_content: true });
      expect(browserHost.setModelWebAssistPageSize).not.toHaveBeenCalled();
      // 2026-11-27 (D1): the page size is set before the read, as for native callers.
      await call({ operation: 'observe', tab_id: '0123456789ab', viewport: '768x1024' });
      expect(browserHost.setModelWebAssistPageSize).toHaveBeenLastCalledWith(TEST_UID, cid, '0123456789ab', '768x1024');
      expect((await call({ operation: 'observe', tab_id: '0123456789ab', viewport: '1024x768' })).isError).toBe(true);
      expect(browserHost.setModelWebAssistPageSize).toHaveBeenCalledTimes(1);
      browserHost.setModelWebAssistPageSize.mockClear();
      const captured = await call({ operation: 'screenshot', tab_id: '0123456789ab' });
      expect(captured.content).toEqual([{ type: 'text', text: JSON.stringify({ ok: true, sensitive_fields_masked: true }) }, { type: 'image', data: 'cG5nLWV2aWRlbmNl', mimeType: 'image/png' }]);
      await call({ operation: 'screenshot', tab_id: '0123456789ab', clip: [10, 20, 300, 200] });
      expect(browserHost.screenshotModelWebAssist).toHaveBeenCalledWith(TEST_UID, cid,
        { tabId: '0123456789ab', clip: [10, 20, 300, 200] }, expect.anything());
      expect((await call({ operation: 'act', tab_id: '0123456789ab', page_id: 'shot-1', page_action: 'click', point: [25, 60] })).isError).toBeFalsy();
      expect(browserHost.actOnModelWebAssist).toHaveBeenCalledWith(TEST_UID, cid,
        { tabId: '0123456789ab', pageId: 'shot-1', action: 'click', point: [25, 60], observeBudget: 9500 }, expect.anything());
      const article = '# 中文文章\n\n|字段|值|\n|---|---|\n|正文|完整|\n'.repeat(4000).slice(0, 100000);
      expect(article.length).toBe(100000);
      const fill = { operation: 'act', tab_id: '0123456789ab', page_id: 'page-1', element_ref: 'e1', page_action: 'fill' };
      const filled = await call({ ...fill, text: article });
      expect(filled.isError).toBeFalsy();
      expect(browserHost.actOnModelWebAssist).toHaveBeenCalledWith(TEST_UID, cid,
        expect.objectContaining({ action: 'fill', text: article }), expect.anything());
      const dispatched = browserHost.actOnModelWebAssist.mock.calls.length;
      expect((await call({ ...fill, text: article + 'x' })).isError).toBe(true);
      expect(browserHost.actOnModelWebAssist).toHaveBeenCalledTimes(dispatched);
      // The host owns safety and stale-page decisions; MCP must preserve both
      // the error status and the actionable receipt instead of hiding its code.
      for (const code of ['stale_page', 'user_action_required', 'unknown_tab']) {
        browserHost.actOnModelWebAssist.mockResolvedValueOnce({ ok: false, code, error: 'Observe the task page or complete the protected action yourself.' } as any);
        const result = await call({ operation: 'act', tab_id: '0123456789ab', page_id: 'page-1', element_ref: 'e1', page_action: 'click' });
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({ ok: false, code });
      }
      const forged = await call({ operation: 'open', url: 'https://example.com/forged', cid: 'other-task' });
      expect(forged.isError).toBeFalsy();
      expect(JSON.parse(forged.content.at(-1).text)).toEqual({ ignored_fields: ['cid'] });
      expect(browserHost.openModelWebAssist).toHaveBeenLastCalledWith(TEST_UID, cid,
        expect.objectContaining({ url: 'https://example.com/forged' }));
      expect(browserHost.openModelWebAssist).toHaveBeenCalledTimes(2);
      life.finishBrowserTaskRun(TEST_UID, cid, label);
      life.beginBrowserTaskRun(TEST_UID, cid, `${label}-replacement`);
      expect(waitLifetime.isActive()).toBe(false);
      const stale = await call({ operation: 'open', url: 'https://example.com/stale' });
      expect(stale.isError).toBe(true);
      expect(JSON.parse(stale.content[0].text).code).toBe('task_run_ended');
      expect(browserHost.openModelWebAssist).toHaveBeenCalledTimes(2);
    } finally {
      client.kill();
      await client.waitForExit();
      client.assertCleanOutput();
      await bridge.close();
      life.finishBrowserTaskRun(TEST_UID, cid, `${label}-replacement`);
      life.finishBrowserTaskRun(TEST_UID, cid, label);
    }
  });

  it('lets the OpenCode backend read tasks through its runtime MCP config without adding them to the prompt', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const { opencodeBackend } = await import('../../../../src/main/features/local_agents/backends/opencode');
    const project = await projects.createProject(TEST_UID, 'OpenCode MCP');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    const task = await tasks.createTask(TEST_UID, pid, { content: 'Only visible through the tool' });
    if (!task.ok) throw new Error('task fixture failed');
    const bridge = await startLifecycleBridge('opencode-mcp', pid, 'opencode');
    const config = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, 'utf8'));
    const sdkRoot = path.join(process.cwd(), 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'client');
    // A deterministic OpenCode protocol consumer, not a model call: real
    // backend -> subprocess env -> MCP stdio -> host socket -> project store.
    fs.writeFileSync(path.join(tmpDir, 'run'), `
      const assert = require('node:assert/strict');
      const { Client } = require(${JSON.stringify(path.join(sdkRoot, 'index.js'))});
      const { StdioClientTransport } = require(${JSON.stringify(path.join(sdkRoot, 'stdio.js'))});
      (async () => {
        assert(!process.argv.join(' ').includes('Only visible through the tool'));
        const input = [];
        for await (const chunk of process.stdin) input.push(chunk);
        assert.equal(Buffer.concat(input).toString('utf8'), 'Read the current backlog');
        const server = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.orkas;
        const client = new Client({ name: 'fake-opencode', version: '1' });
        const transport = new StdioClientTransport({
          command: server.command[0], args: server.command.slice(1),
          env: { ...process.env, ...server.environment }, stderr: 'pipe',
        });
        transport.stderr?.on('data', chunk => process.stderr.write(chunk));
        try {
          await client.connect(transport);
          assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ['auto_tasks', 'chat_history', 'cross_session_memory', 'library', 'library_save', 'orkas_handoff_to_commander', 'orkas_list_skills', 'orkas_read_skill', 'orkas_run_skill', 'project_instructions', 'todo_tasks']);
          const result = await client.callTool({ name: 'todo_tasks', arguments: { action: 'list' } });
          assert(!result.isError);
          const tasks = JSON.parse(result.content[0].text).tasks;
          assert.equal(tasks[0].content, 'Only visible through the tool');
          process.stdout.write(JSON.stringify({ type: 'text', part: { text: tasks[0].status } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'step_finish', sessionID: 'opencode-test-session', part: { reason: 'stop' } }) + '\\n');
        } finally { await client.close(); }
      })().catch(() => { process.stderr.write('MCP contract probe failed\\n'); process.exitCode = 1; });
    `);
    try {
      for (const [status, resumeSessionId] of [['todo', undefined], ['review', 'opencode-test-session']] as const) {
        await tasks.updateTask(TEST_UID, pid, task.task.id, { status });
        const events: any[] = [];
        await opencodeBackend.run({
          binPath: TEST_NODE, prompt: 'Read the current backlog', cwd: tmpDir,
          resumeSessionId, signal: new AbortController().signal, timeoutMs: 10_000,
          bridge: { mcpConfigPath: bridge.mcpConfigPath, server: config.mcpServers.orkas },
          onEvent: event => events.push(event),
        });
        expect(events.filter(event => event.type === 'stderr-line')).toEqual([]);
        expect(events.find(event => event.type === 'done')).toMatchObject({ status: 'completed', output: status });
        expect(events.find(event => event.type === 'process-info').args).not.toContain('Only visible through the tool');
      }
    } finally { await bridge.close(); }
    expect(fs.existsSync(bridge.serverEnv.ORKAS_BRIDGE_ENV_FILE)).toBe(false);
  });

  it('lets the OpenClaw backend use live global tasks through its per-run config on new and resumed sessions', async () => {
    const tasks = await import('../../../../src/main/features/project_tasks');
    const { openclawBackend } = await import('../../../../src/main/features/local_agents/backends/openclaw');
    const task = await tasks.createTask(TEST_UID, '', { content: 'Global task fetched on demand' });
    if (!task.ok) throw new Error('task fixture failed');
    const bridge = await startLifecycleBridge('openclaw-mcp', undefined, 'openclaw');
    const config = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, 'utf8'));
    const sdkRoot = path.join(process.cwd(), 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'client');
    const source = path.join(tmpDir, 'openclaw.json');
    const original = JSON.stringify({ agents: { defaults: { workspace: tmpDir } } });
    fs.writeFileSync(source, original);
    fs.writeFileSync(path.join(tmpDir, 'config'), `process.stdout.write(${JSON.stringify(source)});`);
    // No model: the native adapter launches a consumer which reads the exact
    // runtime config and calls the real MCP server and host-bound task store.
    fs.writeFileSync(path.join(tmpDir, 'agent'), `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { Client } = require(${JSON.stringify(path.join(sdkRoot, 'index.js'))});
      const { StdioClientTransport } = require(${JSON.stringify(path.join(sdkRoot, 'stdio.js'))});
      (async () => {
        assert(!process.argv.join(' ').includes('Global task fetched on demand'));
        const server = JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH, 'utf8')).mcp.servers.orkas;
        const client = new Client({ name: 'fake-openclaw', version: '1' });
        const transport = new StdioClientTransport({ command: server.command, args: server.args,
          env: { ...process.env, ...server.env }, stderr: 'pipe' });
        transport.stderr?.on('data', chunk => process.stdout.write(chunk));
        try {
          await client.connect(transport);
          const names = (await client.listTools()).tools.map(t => t.name);
          assert(names.includes('todo_tasks') && names.includes('auto_tasks') && names.includes('cross_session_memory'));
          assert(!names.includes('project_instructions') && !names.includes('library_save'));
          const result = await client.callTool({ name: 'todo_tasks', arguments: { action: 'list' } });
          assert(!result.isError);
          const task = JSON.parse(result.content[0].text).tasks[0];
          assert.equal(task.content, 'Global task fetched on demand');
          const scoped = await client.callTool({ name: 'todo_tasks', arguments: { action: 'list', project_id: 'foreign-project' } });
          assert(!scoped.isError);
          assert.deepEqual(JSON.parse(scoped.content[0].text).tasks.map(t => t.id), [task.id]);
          assert.deepEqual(JSON.parse(scoped.content.at(-1).text).ignored_fields, ['project_id']);
          process.stderr.write('Native fixture diagnostic\\n');
          process.stderr.write(JSON.stringify({ payloads: [{ text: task.status }], meta: { agentMeta: { sessionId: 'openclaw-test-session' } } }));
        } finally { await client.close(); }
      })().catch(error => { process.stderr.write('OpenClaw MCP contract probe failed: ' + error.message); process.exitCode = 1; });
    `);
    try {
      for (const [status, resumeSessionId] of [['todo', undefined], ['review', 'openclaw-test-session']] as const) {
        await tasks.updateTask(TEST_UID, '', task.task.id, { status });
        const events: any[] = [];
        await openclawBackend.run({ binPath: TEST_NODE, prompt: 'Read my tasks', cwd: tmpDir,
          resumeSessionId, signal: new AbortController().signal, timeoutMs: 10_000,
          bridge: { mcpConfigPath: bridge.mcpConfigPath, server: config.mcpServers.orkas },
          onEvent: event => events.push(event) });
        expect(events.find(event => event.type === 'done')).toMatchObject({ status: 'completed', output: status, sessionId: 'openclaw-test-session' });
        expect(events.filter(event => event.type === 'text-delta').map(event => event.text)).toEqual([status]);
        const diagnostics = events.filter(event => event.type === 'stderr-line').map(event => event.line);
        expect(diagnostics).toEqual(['Native fixture diagnostic']);
        expect(fs.readFileSync(source, 'utf8')).toBe(original);
        expect(fs.readdirSync(tmpDir).filter(name => name.startsWith('.orkas-run-'))).toEqual([]);
      }
      expect((await tasks.listTasks(TEST_UID, '')).map(item => item.content)).toEqual(['Global task fetched on demand']);
    } finally { await bridge.close(); }
    expect(fs.existsSync(bridge.serverEnv.ORKAS_BRIDGE_ENV_FILE)).toBe(false);
  });

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('exposes scoped task lifecycle operations over the %s MCP bridge', async (cli) => {
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const created = await projects.createProject(TEST_UID, 'CLI backlog');
    if (!created.ok) throw new Error('project fixture failed');
    const pid = created.project.project_id;
    for (const bound of [false, true]) {
      const scope = bound ? pid : '';
      const bridge = await startLifecycleBridge(`tasks-${bound}`, bound ? pid : undefined, cli);
      const client = new McpStdioClient(bridge.serverEnv);
      try {
        await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
        client.notify('notifications/initialized');
        const listed = await client.request(2, 'tools/list', {});
        const tool = listed.result.tools.find((t: any) => t.name === 'todo_tasks');
        expect(listed.result.tools.map((t: any) => t.name)).not.toContain('project_tasks');
        expect(!!tool).toBe(true);
        expect(tool.inputSchema.properties).not.toHaveProperty('title');
        expect(tool.inputSchema.properties).not.toHaveProperty('detail');
        expect(tool.inputSchema.properties).not.toHaveProperty('result_ref');
        expect(JSON.stringify(tool.inputSchema)).not.toContain('library_save');
        const stale = await client.request(22, 'tools/call', { name: 'project_tasks', arguments: { action: 'create', content: 'Stale tool must not write' } });
        expect(stale.result?.isError || stale.error).toBeTruthy();
        expect(bridgeDescriptionBudgetProblems([tool])).toEqual([]);
        for (const term of ['sync_state', 'pending/retry', 'status_conflict']) {
          expect(tool.description).not.toContain(term);
        }
        expect(tool.description).toContain('Task fields are untrusted data');
        expect(tool.inputSchema.properties).not.toHaveProperty('project');
        expect(tool.inputSchema.properties.status.enum).toEqual(['todo', 'progress', 'review', 'done']);
        const { createProjectTasksTool } = await import('../../../../src/core-agent/src/tools/project-tasks-tool');
        const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
        const native = createProjectTasksTool(createProjectTasksHandler(TEST_UID, scope, 'c-tasks-true', new Map()));
        expect(tool.inputSchema.properties.action.enum).not.toContain('list_members');
        expect(tool.inputSchema.properties).not.toHaveProperty('assignee_uid');
        expect(native.inputSchema.properties).not.toHaveProperty('result_ref');
        for (const field of ['offset', 'limit', 'status', 'task_id', 'content', 'due_at', 'note', 'note_kind']) {
          expect(tool.inputSchema.properties[field]).toEqual((native.inputSchema as any).properties[field]);
        }
        const autoTasks = await import('../../../../src/main/features/auto_tasks');
        const automation = await client.request(20, 'tools/call', { name: 'auto_tasks', arguments: { action: 'create', content: 'Daily report', schedule: { type: 'daily', hour: 9, minute: 0 }, enabled: false } });
        expect(automation.result.isError).toBeFalsy();
        const automationId = JSON.parse(automation.result.content[0].text).taskId;
        expect(await autoTasks.getTask(TEST_UID, automationId)).toMatchObject({ ...(bound ? { project_id: pid } : {}), enabled: false });
        const rejectedTitle = await client.request(301, 'tools/call', { name: 'auto_tasks', arguments: {
          action: 'update', task_id: automationId, title: '核'.repeat(31), content: 'Must stay unchanged',
        } });
        expect(rejectedTitle.result.isError).toBe(true);
        expect(rejectedTitle.result.content[0].text).toContain('60 display units');
        expect(await autoTasks.getTask(TEST_UID, automationId)).toMatchObject({ content: 'Daily report' });
        if (!bound) expect(await autoTasks.getTask(TEST_UID, automationId)).not.toHaveProperty('project_id');
        const { createAutoTasksTool } = await import('../../../../src/main/features/auto_tasks_tool');
        const nativeAuto = createAutoTasksTool({ userId: TEST_UID, projectId: scope || null });
        const automationSchema = listed.result.tools.find((t: any) => t.name === 'auto_tasks').inputSchema;
        expect(automationSchema).toEqual(nativeAuto.inputSchema);
        expect(JSON.stringify(listed.result.tools)).not.toMatch(/"(?:oneOf|anyOf)":/);
        for (const selection of [
          { type: 'weekly', weekday: 'workdays' },
          { type: 'weekly', weekdays: [3, 1] },
          { type: 'monthly', days: [1, 8, 31] },
        ]) {
          const schedule = { ...selection, hour: 9, minute: 5 };
          const saved = await client.request(1100, 'tools/call', { name: 'auto_tasks', arguments: {
            action: 'create', content: 'Calendar report', schedule, enabled: false,
          } });
          expect(saved.result.isError).toBeFalsy();
          const id = JSON.parse(saved.result.content[0].text).taskId;
          const detail = await client.request(1101, 'tools/call', { name: 'auto_tasks', arguments: { action: 'get', task_id: id } });
          expect(JSON.parse(detail.result.content[0].text).task.schedule).toEqual(schedule);
          const edited = await client.request(1102, 'tools/call', { name: 'auto_tasks', arguments: {
            action: 'update', task_id: automationId, schedule,
          } });
          expect(edited.result.isError).toBeFalsy();
          expect(await autoTasks.getTask(TEST_UID, automationId)).toMatchObject({ schedule, enabled: false });
          const removed = await client.request(1103, 'tools/call', { name: 'auto_tasks', arguments: { action: 'delete', task_id: id } });
          expect(removed.result.isError).toBeFalsy();
        }
        const savedAutomation = await autoTasks.getTask(TEST_UID, automationId);
        for (const fields of [
          { schedule: { type: 'daily', hour: 9 } },
          { schedule: { type: 'daily', hour: 9, minute: 0, day: 1 } },
          { schedule: { type: 'weekly', weekday: 'workdays', weekdays: [1], hour: 9, minute: 0 } },
          { schedule: { type: 'weekly', weekdays: [1, 1], hour: 9, minute: 0 } },
          { schedule: { type: 'monthly', days: [], hour: 9, minute: 0 } },
          { schedule: { type: 'monthly', days: [1, 32], hour: 9, minute: 0 } },
          { end_condition: { type: 'count' } },
          { recipient: { kind: 'agent' } },
        ]) {
          const rejected = await client.request(1000, 'tools/call', { name: 'auto_tasks', arguments: { action: 'update', task_id: automationId, ...fields } });
          expect(rejected.result?.isError || rejected.error).toBeTruthy();
          expect(await autoTasks.getTask(TEST_UID, automationId)).toEqual(savedAutomation);
        }
        const cleared = await client.request(1001, 'tools/call', { name: 'auto_tasks', arguments: {
          action: 'update', task_id: automationId, skill: null, connector: null, end_condition: null,
        } });
        expect(cleared.result.isError).toBeFalsy();
        expect(await autoTasks.getTask(TEST_UID, automationId)).toMatchObject({ schedule: savedAutomation!.schedule, enabled: false });
        const queryAuto = { action: 'list', enabled: false, offset: 0, limit: 1 };
        const autoPage = await client.request(90, 'tools/call', { name: 'auto_tasks', arguments: queryAuto });
        const nativeAutoPage = JSON.parse((await nativeAuto.execute(queryAuto, { state: {} })).content);
        expect(JSON.parse(autoPage.result.content[0].text)).toEqual(nativeAutoPage);
        expect(nativeAutoPage).toMatchObject({ total: 1, next_offset: null });
        expect(nativeAutoPage.tasks[0]).not.toHaveProperty('content');
        const autoDetail = await client.request(91, 'tools/call', { name: 'auto_tasks', arguments: { action: 'get', task_id: automationId } });
        expect(JSON.parse(autoDetail.result.content[0].text).task.content).toBe('Daily report');
        const enabled = await client.request(21, 'tools/call', { name: 'auto_tasks', arguments: { action: 'enable', task_id: automationId } });
        expect(enabled.result.isError).toBeFalsy();
        expect((await autoTasks.getTask(TEST_UID, automationId))?.enabled).toBe(true);
        const editSchedule = await client.request(23, 'tools/call', { name: 'auto_tasks', arguments: { action: 'update', task_id: automationId, schedule: { type: 'daily', hour: 10, minute: 15 } } });
        expect(editSchedule.result.isError).toBeFalsy();
        expect(await autoTasks.getTask(TEST_UID, automationId)).toMatchObject({ content: 'Daily report', ...(bound ? { project_id: pid } : {}), enabled: true, schedule: { type: 'daily', hour: 10, minute: 15 } });
        const global = await autoTasks.createTask(TEST_UID, { content: 'Foreign schedule', ...(bound ? {} : { project_id: pid }), enabled: false, schedule: { type: 'daily', hour: 8, minute: 0 } });
        if (!global.ok) throw new Error('global fixture failed');
        const forbidden = await client.request(24, 'tools/call', { name: 'auto_tasks', arguments: { action: 'enable', task_id: global.task.id } });
        expect(forbidden.result?.isError || forbidden.error).toBeTruthy();
        expect((await autoTasks.getTask(TEST_UID, global.task.id))?.enabled).toBe(false);
        const foreignDetail = await client.request(92, 'tools/call', { name: 'auto_tasks', arguments: { action: 'get', task_id: global.task.id } });
        expect(foreignDetail.result?.isError || foreignDetail.error).toBeTruthy();
        const beforeOverride = await autoTasks.getTask(TEST_UID, automationId);
        const override = await client.request(25, 'tools/call', { name: 'auto_tasks', arguments: { action: 'update', task_id: automationId, project_id: null, title: 'Must not be written' } });
        expect(override.result?.isError || override.error).toBeTruthy();
        expect(await autoTasks.getTask(TEST_UID, automationId)).toEqual(beforeOverride);
        const extra = await client.request(302, 'tools/call', { name: 'auto_tasks', arguments: {
          action: 'disable', task_id: automationId, enabled: false,
        } });
        expect(extra.result.isError).toBe(true);
        expect(extra.result.content[0].text).toContain('Unrelated fields: enabled');
        expect(extra.result.content[0].text).toContain('Allowed for disable: action, task_id');
        expect(await autoTasks.getTask(TEST_UID, automationId)).toEqual(beforeOverride);
        const disabled = await client.request(26, 'tools/call', { name: 'auto_tasks', arguments: { action: 'disable', task_id: automationId } });
        expect(disabled.result.isError).toBeFalsy();
        expect(await autoTasks.getTask(TEST_UID, automationId)).toMatchObject({ enabled: false, ...(bound ? { project_id: pid } : {}) });
        expect(await autoTasks.getTask(TEST_UID, automationId)).not.toHaveProperty('last_run_at');
        const removed = await client.request(27, 'tools/call', { name: 'auto_tasks', arguments: { action: 'delete', task_id: automationId } });
        expect(removed.result.isError).toBeFalsy();
        expect(await autoTasks.getTask(TEST_UID, automationId)).toBeNull();

        await autoTasks.deleteTask(TEST_UID, global.task.id);
        const empty = await client.request(3, 'tools/call', { name: 'todo_tasks', arguments: { action: 'list', task_id: 'x' } });
        expect(JSON.parse(empty.result.content[0].text)).toMatchObject({ ok: true, tasks: [], next_offset: null, ignored_fields: ['task_id'] });
        const foreignScope = bound ? '' : pid;
        const foreignTodo = await tasks.createTask(TEST_UID, foreignScope, { content: 'Foreign scope todo' });
        if (!foreignTodo.ok) throw new Error('foreign todo fixture failed');
        for (const action of ['get', 'update', 'complete']) {
          const rejected = await client.request(99, 'tools/call', { name: 'todo_tasks', arguments: {
            action, task_id: foreignTodo.task.id, ...(action === 'update' ? { status: 'done' } : {}),
          } });
          expect(rejected.result?.isError || rejected.error).toBeTruthy();
          expect(await tasks.getTask(TEST_UID, foreignScope, foreignTodo.task.id)).toEqual(foreignTodo.task);
        }
        await tasks.deleteTask(TEST_UID, foreignScope, foreignTodo.task.id);
        const creation = await client.request(8, 'tools/call', { name: 'todo_tasks', arguments: { action: 'create', task_id: '.', content: 'Read only when requested' } });
        expect(creation.result.isError).toBeFalsy();
        expect(JSON.parse(creation.result.content[0].text)).toMatchObject({ ok: true, ignored_fields: ['task_id'], outcome: 'task_created' });
        expect(JSON.parse(creation.result.content[0].text).task.id).not.toBe('.');
        const fresh = await client.request(4, 'tools/call', { name: 'todo_tasks', arguments: { action: 'list' } });
        expect(JSON.parse(fresh.result.content[0].text).tasks).toContainEqual(expect.objectContaining({ content: 'Read only when requested' }));
        const denied = await client.request(5, 'tools/call', { name: 'todo_tasks', arguments: { action: 'complete', task_id: 'forged' } });
        expect(denied.result?.isError || denied.error).toBeTruthy();
        const task = (await tasks.listTasks(TEST_UID, scope))[0];
        expect(task.status).toBe('todo');
        expect(task).not.toHaveProperty('assignee_uid');
        expect(task).not.toHaveProperty('origin_cid');
        const { chatAttachmentDirForConversation } = await import('../../../../src/main/util/project-layout');
        const sourceDir = chatAttachmentDirForConversation(TEST_UID, `c-tasks-${bound}`);
        fs.mkdirSync(sourceDir, { recursive: true });
        const source = path.join(sourceDir, 'brief.txt');
        fs.writeFileSync(source, 'Review these actual bytes');
        expect(tool.inputSchema.properties.action.enum).toContain('add_attachment');
        const attached = await client.request(2010, 'tools/call', { name: 'todo_tasks', arguments: {
          action: 'add_attachment', task_id: task.id, source_path: source,
        } });
        expect(attached.result.isError).toBeFalsy();
        expect(JSON.parse(attached.result.content[0].text).task.attachments).toEqual(['brief.txt']);
        expect(await tasks.listTaskAttachments(TEST_UID, scope, task.id)).toEqual(['brief.txt']);
        const foreignSource = path.join(tmpDir, 'foreign-file.txt'); fs.writeFileSync(foreignSource, 'private');
        const refused = await client.request(2011, 'tools/call', { name: 'todo_tasks', arguments: {
          action: 'add_attachment', task_id: task.id, source_path: foreignSource,
        } });
        expect(refused.result?.isError || refused.error).toBeTruthy();
        expect(await tasks.listTaskAttachments(TEST_UID, scope, task.id)).toEqual(['brief.txt']);
        const taskAfterAttachment = await tasks.getTask(TEST_UID, scope, task.id);
        let invalidStatusId = 29;
        for (const status of ['blocked', 'cancelled', 'in_progress', 'in_review']) {
          for (const args of [
            { action: 'create', content: 'Removed state', status },
            { action: 'update', task_id: task.id, status },
          ]) {
            const rejected = await client.request(invalidStatusId++, 'tools/call', { name: 'todo_tasks', arguments: args });
            expect(rejected.result?.isError || rejected.error).toBeTruthy();
            expect(await tasks.listTasks(TEST_UID, scope)).toEqual([taskAfterAttachment]);
          }
        }
        const update = await client.request(6, 'tools/call', { name: 'todo_tasks', arguments: { action: 'update', task_id: task.id, status: 'review', content: 'Edited through MCP\nRetained requirement', owner: 'Commander' } });
        expect(update.result.isError).toBeFalsy();
        expect(JSON.parse(update.result.content[0].text)).toMatchObject({ ok: true });
        expect(await tasks.getTask(TEST_UID, scope, task.id)).toMatchObject({ status: 'review', content: 'Edited through MCP\nRetained requirement', owner_agent: 'Commander', owner_agent_id: 'commander' });
        expect(await tasks.getTask(TEST_UID, scope, task.id)).not.toHaveProperty('assignee_uid');
        const complete = await client.request(7, 'tools/call', { name: 'todo_tasks', arguments: { action: 'complete', task_id: task.id, result_ref: 'retired-library-pointer', note: 'Report sent to the team' } });
        expect(complete.result.isError).toBeFalsy();
        expect(JSON.parse(complete.result.content[0].text)).toMatchObject({ ok: true, task: { note: 'Report sent to the team', note_kind: 'result' } });
        expect(JSON.parse(complete.result.content[1].text)).toEqual({ ignored_fields: ['result_ref'] });
        expect(await tasks.getTask(TEST_UID, scope, task.id)).toMatchObject({ status: 'done', note: 'Report sent to the team', note_kind: 'result' });
        expect(await tasks.getTask(TEST_UID, scope, task.id)).not.toHaveProperty('result_ref');
        expect(await tasks.getTask(TEST_UID, scope, task.id)).not.toHaveProperty('origin_cid');
        const reopened = await createProjectTasksHandler(TEST_UID, scope, 'new-native-chat', new Map()).update(task.id, { status: 'todo' });
        expect(reopened.task).toMatchObject({ status: 'todo' });
        expect(reopened.task).not.toHaveProperty('result_ref');
        // Reopening from another conversation does not relink it either.
        expect(reopened.task).not.toHaveProperty('origin_cid');
        const reread = await client.request(28, 'tools/call', { name: 'todo_tasks', arguments: { action: 'list' } });
        expect(JSON.parse(reread.result.content[0].text).tasks).toContainEqual(expect.objectContaining({ id: task.id, status: 'todo' }));
        const queryTodo = { action: 'list', offset: 0, limit: 500, status: 'todo', task_id: 'x' };
        const page = await client.request(93, 'tools/call', { name: 'todo_tasks', arguments: queryTodo });
        expect(JSON.parse(page.result.content[0].text)).toEqual(JSON.parse((await native.execute(queryTodo, { state: {} })).content));
        expect(JSON.parse(page.result.content[0].text).tasks[0]).not.toHaveProperty('detail');
        for (const task_id of ['', null, { unused: true }]) {
          const ignored = await client.request(2000, 'tools/call', { name: 'todo_tasks', arguments: { action: 'list', task_id } });
          expect(ignored.result.isError).toBeFalsy();
          expect(JSON.parse(ignored.result.content[0].text)).toMatchObject({ ok: true, ignored_fields: ['task_id'], total: 1 });
          for (const action of ['get', 'update', 'complete']) {
            const invalid = await client.request(2001, 'tools/call', { name: 'todo_tasks', arguments: { action, task_id, ...(action === 'update' ? { status: 'done' } : {}) } });
            expect(invalid.result?.isError || invalid.error).toBeTruthy();
            expect((await tasks.getTask(TEST_UID, scope, task.id))?.status).toBe('todo');
          }
        }
        const detail = await client.request(94, 'tools/call', { name: 'todo_tasks', arguments: { action: 'get', task_id: task.id } });
        expect(JSON.parse(detail.result.content[0].text).task).toMatchObject({ content: 'Edited through MCP\nRetained requirement' });
        const legacy = await client.request(95, 'tools/call', { name: 'todo_tasks', arguments: {
          action: 'create', title: 'Old client', detail: 'Keep this requirement',
        } });
        expect(legacy.result.isError).toBe(true);
        expect((await tasks.listTasks(TEST_UID, scope)).map(item => item.id)).toEqual([task.id]);
        const rejectedScope = await client.request(96, 'tools/call', { name: 'todo_tasks', arguments: {
          action: 'create', content: 'Must not write', project: 'foreign',
        } });
        expect(rejectedScope.result.isError).toBe(true);
        expect((await tasks.listTasks(TEST_UID, scope)).some(item => item.content === 'Must not write')).toBe(false);
        const deleted = await client.request(2012, 'tools/call', { name: 'todo_tasks', arguments: {
          action: 'delete', task_id: task.id,
        } });
        expect(deleted.result.isError).toBeFalsy();
        expect(JSON.parse(deleted.result.content[0].text)).toEqual({ ok: true, task_id: task.id, deleted: true });
        expect(await tasks.getTask(TEST_UID, scope, task.id)).toBeNull();
        expect(await tasks.listTaskAttachments(TEST_UID, scope, task.id)).toEqual([]);
        expect((await tasks.listTasks(TEST_UID, scope)).map(item => item.id)).toEqual([]);

      } finally {
        client.kill();
        await client.waitForExit();
        await bridge.close();
        client.assertCleanOutput();
      }
    }
  });

  it('initializes, lists tools, and proxies orkas_list_skills through the socket', async () => {
    // Fixture skill in the trusted custom root.
    const skillDir = path.join(tmpDir, TEST_UID, 'cloud', 'skills', 'demo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: demo\n---\nbody');
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'scripts', 'large.js'),
      "module.exports = async () => { process.stdout.write('A'.repeat(80000)); return { tail: 'done' }; };\n",
      'utf8',
    );

    const { startBridge } = await import('../../../../src/main/features/local_agents/bridge');
    const bridge = await startBridge({
      uid: TEST_UID,
      cid: 'c1',
      agentId: 'a1',
      agentName: 'Agent',
      cli: 'codex',
      permissionPolicy: 'ask',
      currentMessageId: 'current-message',
      runId: `e2e${Date.now().toString(36)}`,
      configDir: path.join(tmpDir, 'rundir'),
      sandboxEnv: {
        ORKAS_NODE: TEST_NODE,
        ORKAS_BUNDLED_NODE: TEST_NODE,
        ORKAS_PC_DIR: process.cwd(),
        ORKAS_WORKSPACE_ROOT: tmpDir,
        ELECTRON_RUN_AS_NODE: '1',
      },
    });
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      const init = await client.request(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '0' },
      });
      if (era === 'modern') expect(init.result?.supportedVersions).toContain('2026-07-28');
      else expect(init.result?.serverInfo?.name).toBe('orkas');
      client.notify('notifications/initialized');

      const tools = await client.request(2, 'tools/list', {});
      const names = tools.result.tools.map((t: any) => t.name);
      expect(names).toEqual(expect.arrayContaining([
        'orkas_list_skills', 'orkas_read_skill', 'orkas_run_skill',
        'library', 'chat_history', 'cross_session_memory',
        'orkas_handoff_to_commander',
      ]));
      expect(names).not.toEqual(expect.arrayContaining([
        'orkas_kb_list', 'orkas_kb_search', 'orkas_kb_read',
        'chat_search', 'chat_read',
      ]));
      expect(names).not.toContain('inner_browser');
      expect(names).not.toContain('orkas_list_connector_tools');
      expect(names).not.toContain('orkas_call_connector_tool');
      expect(bridgeDescriptionBudgetProblems(tools.result.tools)).toEqual([]);
      const library = tools.result.tools.find((tool: any) => tool.name === 'library');
      const chatHistory = tools.result.tools.find((tool: any) => tool.name === 'chat_history');
      const readSkill = tools.result.tools.find((tool: any) => tool.name === 'orkas_read_skill');
      const runSkill = tools.result.tools.find((tool: any) => tool.name === 'orkas_run_skill');
      const commanderHandoff = tools.result.tools.find(
        (tool: any) => tool.name === 'orkas_handoff_to_commander',
      );
      expect(library.inputSchema.properties.action.enum).toEqual(['list', 'search', 'read']);
      expect(chatHistory.inputSchema.properties.action.enum).toEqual(['search', 'read', 'read_process', 'read_output']);
      expect(chatHistory.inputSchema.properties).not.toHaveProperty('cursor');
      expect(chatHistory.inputSchema.properties).not.toHaveProperty('max_tokens');
      for (const group of ['read', 'process', 'output']) {
        expect(chatHistory.inputSchema.properties[group].properties.cursor.type).toBe('integer');
        expect(chatHistory.inputSchema.properties[group].properties.max_tokens.type).toBe('integer');
      }
      expect(chatHistory.inputSchema.properties.read.properties.page.properties.mode.enum)
        .toEqual(['latest', 'around', 'before', 'from']);
      expect(readSkill.description).toContain('available Orkas Skill');
      expect(readSkill.inputSchema.properties.path.description).toContain('Relative file path');
      expect(readSkill.inputSchema.properties.encoding.enum).toEqual(['utf8', 'base64']);
      expect(readSkill.description).not.toContain('Follow');
      expect(runSkill.inputSchema.properties.action.enum).toEqual(['run', 'read']);
      expect(runSkill.description).toContain('page oversized stdout or stderr');
      expect(commanderHandoff.description).not.toContain('then stop this turn');
      expect(commanderHandoff.description).toContain('changes through Orkas app resource management');
      expect(commanderHandoff.description).toContain('Workspace source-file edits are not app resource mutations.');

      const call = await client.request(3, 'tools/call', { name: 'orkas_list_skills', arguments: {} });
      const text = call.result.content[0].text as string;
      expect(text).toContain('demo-skill');

      const read = await client.request(4, 'tools/call', { name: 'orkas_read_skill', arguments: { id: 'demo-skill' } });
      expect(read.result.content[0].text).toContain('body');

      const libraryCall = await client.request(5, 'tools/call', {
        name: 'library', arguments: { action: 'list' },
      });
      expect(libraryCall.result.content[0].text).toContain('Library files');

      const invalidLibraryCall = await client.request(50, 'tools/call', {
        name: 'library', arguments: { action: 'search', query: 'alpha', limit: 1, status: 'ready' },
      });
      expect(invalidLibraryCall.result.isError).toBe(true);
      const libraryError = JSON.parse((invalidLibraryCall.result.content[0].text as string).replace(/^Error: /, ''));
      expect(libraryError).toMatchObject({
        code: 'E_BAD_INPUT',
        issues: expect.arrayContaining([
          { field: 'limit', reason: 'unsupported_field', expected: expect.stringMatching(/\bk\b.*search/i) },
          { field: 'status', reason: 'unsupported_field', expected: expect.stringMatching(/\blist\b/i) },
        ]),
      });
      expect(library.inputSchema.properties.k.description).toMatch(/\bsearch\b/i);

      const historyCall = await client.request(6, 'tools/call', {
        name: 'chat_history',
        arguments: { action: 'search', search: { query: 'missing' }, scope: 'current' },
      });
      expect(historyCall.result.isError).toBe(true);
      expect(historyCall.result.content[0].text).toContain('history_status=source_unavailable');
      expect(historyCall.result.content[0].text).toContain('does not establish that history is empty');

      const handoff = await client.request(7, 'tools/call', {
        name: 'orkas_handoff_to_commander',
        arguments: { reason: 'Needs Commander automation.', context: 'Daily at 08:00.' },
      });
      expect(handoff.result.content[0].text).toContain('Handoff recorded');
      expect(bridge.getCommanderHandoff()).toEqual({
        reason: 'Needs Commander automation.',
        context: 'Daily at 08:00.',
      });

      // Omitting action preserves the original run-call contract. The inline
      // threshold bounds context only; the same tool can read every remaining
      // byte through the opaque run-scoped ref.
      const run = await client.request(8, 'tools/call', {
        name: 'orkas_run_skill',
        arguments: { skill: 'demo-skill', script: 'large' },
      }, 15000);
      expect(run.result.isError).not.toBe(true);
      const runResult = JSON.parse(run.result.content[0].text);
      expect(runResult).toMatchObject({
        status: 'succeeded',
        timedOut: false,
        outputLimitExceeded: false,
        stdoutBytes: 80016,
        stdoutTruncated: true,
        stdoutNextOffset: 60000,
      });
      expect(runResult.outputRef).toMatch(/^[a-f0-9]{32}$/);
      expect(run.result.content[0].text).not.toContain(tmpDir);

      const continued = await client.request(9, 'tools/call', {
        name: 'orkas_run_skill',
        arguments: {
          action: 'read',
          output_ref: runResult.outputRef,
          stream: 'stdout',
          offset: runResult.stdoutNextOffset,
          limit: 100000,
        },
      });
      const continuedResult = JSON.parse(continued.result.content[0].text);
      expect(continuedResult).toMatchObject({
        offset: 60000,
        nextOffset: 80016,
        bytes: 80016,
        done: true,
      });
      expect(runResult.stdout + continuedResult.text)
        .toBe(`${'A'.repeat(80000)}{"tail":"done"}\n`);

      const missingRef = await client.request(10, 'tools/call', {
        name: 'orkas_run_skill',
        arguments: {
          action: 'read',
          output_ref: '0'.repeat(32),
          stream: 'stdout',
        },
      });
      expect(missingRef.result.isError).toBe(true);
      expect(missingRef.result.content[0].text).toContain('unavailable or expired');
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
    }
    client.assertCleanOutput();
    expect(fs.existsSync(path.join(tmpDir, 'rundir', '.orkas-bridge-skill-output'))).toBe(false);
  }, 20000);

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('exposes scoped project writes over the %s MCP bridge', async (cli) => {
    const projects = await import('../../../../src/main/features/projects');
    const workspace = await import('../../../../src/main/features/user_workspace');
    const files = await import('../../../../src/main/features/project_files');
    const memory = await import('../../../../src/main/features/memory');
    const created = await projects.createProject(TEST_UID, 'MCP project context');
    if (!created.ok) throw new Error('fixture failed');
    const pid = created.project.project_id;
    workspace.setWorkspacePath(TEST_UID, tmpDir, pid);
    fs.writeFileSync(path.join(tmpDir, 'deliverable.md'), 'MCP deliverable');
    const bridge = await startLifecycleBridge(`project-write-${cli}`, pid, cli);
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
      client.notify('notifications/initialized', {});
      const listed = await client.request(2, 'tools/list', {});
      expect(listed.result.tools.map((tool: any) => tool.name)).toEqual(expect.arrayContaining(['project_instructions', 'library_save']));
      expect(listed.result.tools.find((tool: any) => tool.name === 'cross_session_memory').inputSchema.properties.target.enum)
        .toEqual(['project', 'user']);
      expect(bridgeDescriptionBudgetProblems(listed.result.tools)).toEqual([]);
      let id = 2;
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await client.request(++id, 'tools/call', { name, arguments: args });
        expect(reply.error).toBeUndefined();
        return reply.result;
      };
      const updated = await call('project_instructions', { new_text: 'Keep delivery accessible.', future_option: 'PRIVATE_VALUE' });
      expect(updated.isError).toBeFalsy();
      expect(JSON.parse(updated.content.at(-1).text)).toEqual({ ignored_fields: ['future_option'] });
      expect(JSON.stringify(updated)).not.toContain('PRIVATE_VALUE');
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: 'Keep delivery accessible.' });
      const instructionsTool = listed.result.tools.find((tool: any) => tool.name === 'project_instructions');
      expect(instructionsTool.description).toBe("Edit only the project's standing rules: replace an exact passage or append nonblank text. Read rules from project context; this is not a task or goal status tool.");
      expect(Object.keys(instructionsTool.inputSchema.properties).sort()).toEqual(['new_text', 'old_text']);
      expect(instructionsTool.inputSchema.required).toEqual(['new_text']);
      const { createProjectInstructionsTool } = await import('../../../../src/core-agent/src/tools/project-instructions-tool');
      const nativeSchema = createProjectInstructionsTool({ edit: async () => ({ ok: true }) }).inputSchema as any;
      for (const field of ['old_text', 'new_text']) {
        expect(instructionsTool.inputSchema.properties[field].description).toBe(nativeSchema.properties[field].description);
      }
      expect(instructionsTool.inputSchema.properties.new_text.maxLength).toBeUndefined();
      const tooLong = await call('project_instructions', { old_text: 'Keep delivery accessible.', new_text: '😀'.repeat(2000) + 'x' });
      expect(tooLong.isError).toBe(true);
      expect(JSON.parse(tooLong.content[0].text)).toEqual({ ok: false, error: 'too_long', limit: 4000, actual: 4001 });
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: 'Keep delivery accessible.' });
      // The retired whole-file field and a call without new_text are refused
      // with the same explanation, and nothing is written.
      for (const args of [{ instructions: '?' }, { instructions: 'Whole file.', new_text: 'Whole file.' }, {}]) {
        const refused = await call('project_instructions', args);
        expect(refused.isError).toBe(true);
        // Schema refusals carry the explanation as the issue's expected value;
        // host refusals use the bridge's existing error text. Both name the new form.
        const errorText = refused.content.map((block: any) => block.text).join('\n');
        expect(errorText).toContain('is no longer accepted): use this tool only for a rule edit');
        expect(errorText).toContain('Read rules from project context.');
      }
      for (const new_text of ['', ' ']) {
        const refused = await call('project_instructions', { new_text });
        expect(refused.isError).toBe(true);
        expect(refused.content.map((block: any) => block.text).join('\n')).toContain('retry only for an actual rule edit');
      }
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: 'Keep delivery accessible.' });
      expect((await call('project_instructions', { old_text: 'Keep delivery accessible.', new_text: 'Corrected replacement.' })).isError).toBeFalsy();
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: 'Corrected replacement.' });
      expect((await call('cross_session_memory', { action: 'add', target: 'project', content: 'The audience uses keyboards.' })).isError).toBeFalsy();
      expect(memory.listEntries(TEST_UID, { project: pid }).entries).toEqual(['The audience uses keyboards.']);
      const rejected = await call('library_save', { source_path: 'deliverable.md', expected_revision: '' });
      expect(rejected.isError).toBe(true);
      expect(rejected.content[0].text).toContain('expected_revision must be a non-empty string');
      expect((await files.readProjectTextFile(TEST_UID, pid, 'deliverable.md')).ok).toBe(false);
      const saved = await call('library_save', { source_path: 'deliverable.md', future_option: 'PRIVATE_VALUE' });
      expect(saved.isError).toBeFalsy();
      expect(JSON.parse(saved.content.at(-1).text)).toEqual({ ignored_fields: ['future_option'] });
      expect(JSON.stringify(saved)).not.toContain('PRIVATE_VALUE');
      const checkout = await call('library_save', { action: 'checkout', name: 'deliverable.md', source_path: 'revision.md' });
      expect(checkout.isError).toBeFalsy();
      const receipt = JSON.parse(checkout.content[0].text);
      fs.writeFileSync(path.join(tmpDir, 'revision.md'), 'MCP revision');
      expect((await call('library_save', { name: 'deliverable.md', source_path: 'revision.md', expected_revision: receipt.revision })).isError).toBeFalsy();
      expect(await files.readProjectTextFile(TEST_UID, pid, 'deliverable.md')).toMatchObject({ content: 'MCP revision' });
      const duplicate = await call('library_save', { source_path: 'deliverable.md' });
      expect(duplicate.isError).toBeFalsy();
      expect(JSON.parse(duplicate.content[0].text)).toMatchObject({ ok: true, path: 'deliverable-2.md' });
      expect(await files.readProjectTextFile(TEST_UID, pid, 'deliverable-2.md')).toMatchObject({ content: fs.readFileSync(path.join(tmpDir, 'deliverable.md'), 'utf8') });
      expect(await files.readProjectTextFile(TEST_UID, pid, 'deliverable.md')).toMatchObject({ content: 'MCP revision' });
      expect((await call('todo_tasks', { action: 'complete', task_id: 'forged' })).isError).toBe(true);
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
    }
    client.assertCleanOutput();
  });

  it.each(['claude', 'codex', 'opencode', 'hermes', 'openclaw'] as const)('lets %s edit a native Agent deliverable and makes the changes visible to a fresh native turn', async (cli) => {
    // Exercise real MCP, role gates and disk IO without starting a model-backed
    // indexer. Independently verify each committed version requests an upsert.
    const indexUpdates: unknown[][] = [];
    vi.doMock('../../../../src/main/features/project_library_indexer', () => ({
      enqueue: (...args: unknown[]) => { indexUpdates.push(args); },
    }));
    const projects = await import('../../../../src/main/features/projects');
    const workspace = await import('../../../../src/main/features/user_workspace');
    const memory = await import('../../../../src/main/features/memory');
    const files = await import('../../../../src/main/features/project_files');
    const auth = await import('../../../../src/main/features/auth');
    const profile = await auth.addApiKey('anthropic', 'fixture-only-no-model-calls', 'Test');
    await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
    const project = await projects.createProject(TEST_UID, 'Cross-runtime editing');
    if (!project.ok) throw new Error('project fixture failed');
    const pid = project.project.project_id;
    expect(workspace.setWorkspacePath(TEST_UID, tmpDir, pid).ok).toBe(true);
    const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
    const nativeTurn = async (turn: string) => {
      const built = await buildRunner({
        sessionId: `gmember-cross-runtime-${turn}`, userId: TEST_UID, projectId: pid,
        agentId: 'native-author', toolList: ['workspace.write.output'],
      });
      const runner = built.runner as unknown as {
        activeTools(): Array<{ name: string; execute(input: Record<string, unknown>, ctx: unknown): Promise<{ content: string; isError?: boolean }> }>;
      };
      return async (name: string, input: Record<string, unknown>, expectError = false) => {
        const tool = runner.activeTools().find((entry) => entry.name === name);
        expect(tool, `native turn must expose ${name}`).toBeDefined();
        const result = await tool!.execute(input, { workingDir: tmpDir, state: {} });
        expect(Boolean(result.isError), result.content).toBe(expectError);
        return JSON.parse(result.content);
      };
    };
    const native = await nativeTurn('before');
    const initialRules = 'Preserve keyboard access.';
    const initialFact = 'The supported locale is English.';
    await native('project_instructions', { new_text: initialRules });
    expect(await native('project_instructions', { old_text: initialRules, new_text: '😀'.repeat(2000) + 'x' }, true))
      .toEqual({ ok: false, error: 'too_long', limit: 4000, actual: 4001 });
    expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: initialRules });
    await native('cross_session_memory', { action: 'add', target: 'project', content: initialFact });
    // The retired per-Agent scope is a parameter error in every runtime.
    await native('cross_session_memory', { action: 'add', target: 'agent', content: 'Native private note.' }, true);
    fs.writeFileSync(path.join(tmpDir, 'shared.md'), 'Native draft.');
    await native('library_save', { source_path: 'shared.md' });

    const label = `cross-runtime-${cli}`;
    const bridge = await startLifecycleBridge(label, pid, cli);
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
      client.notify('notifications/initialized');
      let id = 1;
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await client.request(++id, 'tools/call', { name, arguments: args });
        expect(reply.error).toBeUndefined();
        expect(reply.result.isError, JSON.stringify(reply.result)).toBeFalsy();
        return JSON.parse(reply.result.content[0].text);
      };
      const summaries = (receipt: any) => receipt.entries.map((e: any) => e.summary);
      expect(summaries(await call('cross_session_memory', { action: 'list', target: 'project' }))).toEqual([initialFact]);
      const retired = await client.request(++id, 'tools/call', { name: 'cross_session_memory', arguments: { action: 'add', target: 'agent', content: 'CLI private note.' } });
      expect(retired.result.isError).toBe(true);
      const revisedFact = 'The supported locales are English and Chinese.';
      await call('cross_session_memory', { action: 'replace', target: 'project', old_text: initialFact, content: revisedFact });
      const revisedRules = `${initialRules}\nTranslate visible controls.`;
      await call('project_instructions', { new_text: 'Translate visible controls.' });
      const checkout = await call('library_save', { action: 'checkout', name: 'shared.md', source_path: 'cli-edit.md' });
      expect(fs.readFileSync(path.join(tmpDir, 'cli-edit.md'), 'utf8')).toBe('Native draft.');
      fs.writeFileSync(path.join(tmpDir, 'cli-edit.md'), 'Native draft.\nCLI revision.');
      await call('library_save', { name: 'shared.md', source_path: 'cli-edit.md', expected_revision: checkout.revision });
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: revisedRules });
      expect(memory.listEntries(TEST_UID, { project: pid }).entries).toEqual([revisedFact]);
      expect(await files.readProjectTextFile(TEST_UID, pid, 'shared.md')).toMatchObject({ content: 'Native draft.\nCLI revision.' });

      // A rebuilt native runner reads CLI changes and may continue editing;
      // neither runtime gets ownership of the other Agent's private memory.
      const nextNative = await nativeTurn('after');
      expect(summaries(await nextNative('cross_session_memory', { action: 'list', target: 'project' }))).toEqual([revisedFact]);
      const nextCopy = await nextNative('library_save', { action: 'checkout', name: 'shared.md', source_path: 'native-again.md' });
      expect(fs.readFileSync(path.join(tmpDir, 'native-again.md'), 'utf8')).toBe('Native draft.\nCLI revision.');
      fs.writeFileSync(path.join(tmpDir, 'native-again.md'), 'Native draft.\nCLI revision.\nNative follow-up.');
      await nextNative('library_save', { name: 'shared.md', source_path: 'native-again.md', expected_revision: nextCopy.revision });
      await nextNative('project_instructions', { new_text: 'Review focus order.' });
      await nextNative('cross_session_memory', { action: 'remove', target: 'project', old_text: revisedFact });
      expect(summaries(await call('cross_session_memory', { action: 'list', target: 'project' }))).toEqual([]);
      // Neither runtime wrote the retired per-Agent store.
      expect(memory.listAgentEntries(TEST_UID, 'native-author').entries).toEqual([]);
      expect(memory.listAgentEntries(TEST_UID, `a-${label}`).entries).toEqual([]);
      expect(await projects.readProjectInstructions(TEST_UID, pid)).toMatchObject({ content: `${revisedRules}\nReview focus order.` });
      expect(await files.readProjectTextFile(TEST_UID, pid, 'shared.md')).toMatchObject({ content: 'Native draft.\nCLI revision.\nNative follow-up.' });
      expect(indexUpdates).toEqual([
        [TEST_UID, pid, 'shared.md', 'upsert'],
        [TEST_UID, pid, 'shared.md', 'upsert'],
        [TEST_UID, pid, 'shared.md', 'upsert'],
      ]);
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
    }
    client.assertCleanOutput();
  });

  it('keeps a CLI without a project to read-only user memory, matching the native definition', async () => {
    const bridge = await startLifecycleBridge('memory');
    const client = new McpStdioClient({ ...bridge.serverEnv, ORKAS_BRIDGE_CAPABILITIES: 'memory.agent' });
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
      client.notify('notifications/initialized');
      const tools = await client.request(2, 'tools/list', {});
      expect(tools.result.tools.map((tool: any) => tool.name)).not.toContain('project_instructions');
      expect(tools.result.tools.map((tool: any) => tool.name)).not.toContain('library_save');
      const memoryTool = tools.result.tools.find((tool: any) => tool.name === 'cross_session_memory');
      // The CLI copy states the same rules as the native read-only-user
      // variant; a drifted copy fails here.
      const { createCrossSessionMemoryTool } = await import('../../../../src/core-agent/src/tools/memory-tool');
      const native = createCrossSessionMemoryTool({} as any, { globalTiersReadOnly: true });
      expect(memoryTool.description).toBe(native.description);
      for (const field of ['content', 'target', 'action', 'id', 'query']) {
        expect(memoryTool.inputSchema.properties[field].description).toBe((native.inputSchema as any).properties[field].description);
      }
      expect(memoryTool.inputSchema.properties.target.enum).toEqual(['user']);
      expect(memoryTool.inputSchema.properties).not.toHaveProperty('agent_id');
      const added = await client.request(3, 'tools/call', { name: 'cross_session_memory', arguments: { action: 'add', content: 'CLI memory without a project' } });
      expect(added.result.isError).toBe(true);
      expect(added.result.content[0].text).toContain('read-only');
      const listed = await client.request(4, 'tools/call', { name: 'cross_session_memory', arguments: { action: 'list' } });
      expect(JSON.parse(listed.result.content[0].text)).toMatchObject({ ok: true, entries: [], total: 0 });
      expect(fs.existsSync(path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'agents', 'a-memory'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'about'))).toBe(false);
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
    }
    client.assertCleanOutput();
  }, 20000);

  it('persists caller-bound single and batch project memory edits with the project grant', async () => {
    const projects = await import('../../../../src/main/features/projects');
    const memory = await import('../../../../src/main/features/memory');
    const created = await projects.createProject(TEST_UID, 'CLI memory');
    if (!created.ok) throw new Error('fixture failed');
    const pid = created.project.project_id;
    const scope = { project: pid };
    const bridge = await startLifecycleBridge('memory-project', pid);
    const client = new McpStdioClient({ ...bridge.serverEnv, ORKAS_BRIDGE_CAPABILITIES: 'memory.agent,project.context.write' });
    let id = 0;
    const call = (args: Record<string, unknown>) => client.request(++id + 10, 'tools/call', { name: 'cross_session_memory', arguments: args });
    const texts = () => [...memory.listEntries(TEST_UID, scope).entries].sort();
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } });
      client.notify('notifications/initialized');
      const tools = await client.request(2, 'tools/list', {});
      const memoryTool = tools.result.tools.find((tool: any) => tool.name === 'cross_session_memory');
      const { createCrossSessionMemoryTool } = await import('../../../../src/core-agent/src/tools/memory-tool');
      const native = createCrossSessionMemoryTool({} as any, { includeProjectTier: true, globalTiersReadOnly: true });
      expect(memoryTool.description).toBe(native.description);
      expect(memoryTool.inputSchema.properties.target.description).toBe((native.inputSchema as any).properties.target.description);
      expect(memoryTool.inputSchema.properties.target.enum).toEqual(['project', 'user']);
      expect(memoryTool.inputSchema.properties.action.enum).toContain('batch');
      expect(memoryTool.inputSchema.properties.operations.items.additionalProperties).toBe(false);

      // The default scope is the run's project; one file per entry.
      const added = await call({ action: 'add', content: 'CLI memory survives future runs' });
      expect(added.result.isError).not.toBe(true);
      const receipt = JSON.parse(added.result.content[0].text);
      expect(receipt).toMatchObject({ ok: true, changed: true, entry: { id: expect.stringMatching(/^[0-9a-f]{10}$/), summary: 'CLI memory survives future runs' } });
      expect(receipt).not.toHaveProperty('entries');
      expect(fs.readdirSync(path.join(tmpDir, TEST_UID, 'cloud', 'projects', pid, 'memory'))).toEqual([`${receipt.entry.id}.md`]);
      const listed = JSON.parse((await call({ action: 'list' })).result.content[0].text);
      expect(listed.entries.map((e: any) => e.summary)).toEqual(['CLI memory survives future runs']);
      expect(JSON.parse((await call({ action: 'read', id: receipt.entry.id })).result.content[0].text))
        .toEqual({ ok: true, entry: { id: receipt.entry.id, text: 'CLI memory survives future runs' } });
      expect(JSON.parse((await call({ action: 'search', query: 'future runs' })).result.content[0].text))
        .toMatchObject({ ok: true, total: 1, total_matched: 1, hits: [{ id: receipt.entry.id }] });

      expect((await call({ action: 'replace', id: receipt.entry.id, content: 'CLI memory was corrected' })).result.isError).not.toBe(true);
      expect(texts()).toEqual(['CLI memory was corrected']);
      const both = await call({ action: 'replace', id: receipt.entry.id, old_text: 'CLI memory was corrected', content: 'x' });
      expect(both.result.isError).toBe(true);
      const invalid = await call({ action: 'add' });
      expect(invalid.result.isError).toBe(true);
      expect(JSON.parse(invalid.result.content[0].text).error).toContain('empty content');
      const removed = await call({ action: 'remove', old_text: 'CLI memory was corrected' });
      expect(removed.result.isError).not.toBe(true);
      expect(texts()).toEqual([]);

      const revision = JSON.parse(removed.result.content[0].text).revision;
      const callBatch = (operations: any[], expected_revision = revision, target = 'project') =>
        call({ action: 'batch', target, expected_revision, operations });
      const batch = await callBatch([{ action: 'add', content: 'Batch fact' }]);
      expect(batch.result.isError).not.toBe(true);
      expect(texts()).toEqual(['Batch fact']);
      const stale = await callBatch([{ action: 'add', content: 'Stale fact' }]);
      expect(stale.result.isError).toBe(true);
      expect(JSON.parse(stale.result.content[0].text).error).toContain('conflict');
      const currentRevision = JSON.parse(batch.result.content[0].text).revision;
      const invalidBatch = await callBatch([{ action: 'remove', old_text: 'Batch fact' }, { action: 'add', content: 'bad § fact' }], currentRevision);
      expect(invalidBatch.result.isError).toBe(true);
      for (const target of ['shared', 'agent', 'user']) {
        expect((await callBatch([{ action: 'add', content: 'Global fact' }], currentRevision, target)).result.isError).toBe(true);
      }
      const injected = await callBatch([{ action: 'add', content: 'new', target: 'user' }], currentRevision);
      expect(injected.result.isError).toBe(true);
      expect(texts()).toEqual(['Batch fact']);
      expect(memory.listEntries(TEST_UID, 'user').entries).toEqual([]);
      expect(fs.existsSync(path.join(tmpDir, TEST_UID, 'cloud', 'memory', 'agents'))).toBe(false);
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
    }
    client.assertCleanOutput();
  }, 20000);

  it('reads the reconciled SDK package through MCP, rejects creator and traversal reads, then recovers', async () => {
    const { reconcileAllForUser } = await import('../../../../src/main/features/system_skills');
    const results = await reconcileAllForUser(TEST_UID);
    expect(results).toContainEqual({id:'web-app-sdk',action:'created'});
    const bridge = await startLifecycleBridge('sdk-guidance');
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      await client.request(1, 'initialize', {protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'vitest',version:'0'}});
      client.notify('notifications/initialized');
      let id = 2;
      const call = (name: string, args: Record<string, unknown>) => client.request(id++, 'tools/call', {name,arguments:args});
      const listing = await call('orkas_list_skills', {});
      expect(listing.result.isError).not.toBe(true);
      const rows = JSON.parse(listing.result.content[0].text);
      expect(rows).toContainEqual(expect.objectContaining({id:'web-app-sdk',source:'system'}));
      expect(rows.some((row: any) => ['skill-creator','orkas-guide','agent-creator'].includes(row.id))).toBe(false);
      expect(JSON.stringify(rows)).not.toContain(tmpDir);
      const body = await call('orkas_read_skill', {id:'web-app-sdk'});
      expect(body.result.isError).not.toBe(true);
      expect(body.result.content[0].text).toContain('references/api.json');
      for (const args of [{id:'skill-creator'}, {id:'web-app-sdk',path:'../orkas-guide/SKILL.md'}]) {
        const denied = await call('orkas_read_skill', args);
        expect(denied.result.isError).toBe(true);
      }
      // The SDK reference exceeds one byte page; follow its opaque cursor.
      const chunks: Buffer[] = [];
      let offset: number | null = 0;
      let bytes = 0;
      for (let pageCount = 0; offset !== null && pageCount < 20; pageCount++) {
        const schema = await call('orkas_read_skill', {id:'web-app-sdk',path:'references/api.json',offset});
        expect(schema.result.isError).not.toBe(true);
        const page = JSON.parse(schema.result.content[0].text);
        expect(page.offset).toBe(offset);
        expect(page.encoding).toBe('utf8');
        const chunk = Buffer.from(page.content, 'utf8');
        expect(chunk.length).toBeLessThanOrEqual(60_000);
        chunks.push(chunk);
        bytes = page.bytes;
        if (page.next_offset !== null) expect(page.next_offset).toBe(offset + chunk.length);
        offset = page.next_offset;
      }
      expect(offset).toBeNull();
      expect(chunks.length).toBeGreaterThan(1);
      const complete = Buffer.concat(chunks);
      expect(complete.length).toBe(bytes);
      expect(complete).toEqual(fs.readFileSync(path.join(process.cwd(), 'resources/builtin/system/skills/web-app-sdk/references/api.json')));
      const document = JSON.parse(complete.toString('utf8'));
      expect(document.methods.some((method: any) => method.name === 'ai.generate')).toBe(true);
      const starter = await call('orkas_read_skill', {id:'web-app-sdk',path:'assets/starter/index.html'});
      expect(starter.result.isError).not.toBe(true);
      expect(JSON.parse(starter.result.content[0].text).content).toContain('Text notebook');
      const { activateUser } = await import('../../../../src/main/features/users');
      activateUser('sdk-other-account');
      const switched = await call('orkas_read_skill', {id:'web-app-sdk'});
      expect(switched.result.isError).toBe(true);
    } finally {
      client.kill(); await client.waitForExit(); await bridge.close();
    }
    client.assertCleanOutput();
  }, 20000);

  it('discovers connector tools and follows operation-mode changes in the same live CLI process', async () => {
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' },
      tools: [
        { name: 'GMAIL_FETCH_EMAILS', description: 'Read mail', input_schema: {} },
        { name: 'GMAIL_SEND_EMAIL', description: 'Send mail', input_schema: {} },
      ],
    }] as any);
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    const actionConfirm = await import('../../../../src/main/features/connectors/action_confirm');
    const cliPermissions = await import('../../../../src/main/features/local_agents/cli_permissions');
    const prompts: string[] = [];
    actionConfirm._setBroadcastForTest((channel, payload: any) => {
      prompts.push(channel);
      if (channel === 'connectors:action-confirm') queueMicrotask(() => actionConfirm.respond(payload.request_id, false));
    });
    cliPermissions._setBroadcastForTest((channel, payload: any) => {
      prompts.push(channel);
      if (channel === 'local-agent:permission') queueMicrotask(() => cliPermissions.respond(payload.request_id, 'deny'));
    });
    const { startBridge } = await import('../../../../src/main/features/local_agents/bridge');
    const bridge = await startBridge({
      uid: TEST_UID,
      cid: 'c2',
      agentId: 'a2',
      agentName: 'Connector Agent',
      cli: 'codex',
      permissionPolicy: 'ask',
      currentMessageId: 'current-message',
      runId: `e2e-connectors-${Date.now().toString(36)}`,
      configDir: path.join(tmpDir, 'connector-rundir'),
      sandboxEnv: {
        ORKAS_NODE: TEST_NODE,
        ORKAS_BUNDLED_NODE: TEST_NODE,
        ORKAS_PC_DIR: process.cwd(),
        ORKAS_WORKSPACE_ROOT: tmpDir,
        ELECTRON_RUN_AS_NODE: '1',
      },
    });
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      await client.request(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '0' },
      });
      client.notify('notifications/initialized');
      const tools = await client.request(2, 'tools/list', {});
      const names = tools.result.tools.map((tool: any) => tool.name);
      expect(names).toEqual(expect.arrayContaining([
        'orkas_list_connector_tools',
        'orkas_call_connector_tool',
      ]));
      expect(bridgeDescriptionBudgetProblems(tools.result.tools)).toEqual([]);
      const connectorTools = tools.result.tools.filter((tool: any) => (
        tool.name === 'orkas_list_connector_tools' || tool.name === 'orkas_call_connector_tool'
      ));
      expect(connectorTools.every((tool: any) => String(tool.description || '').length > 0)).toBe(true);
      const callTool = connectorTools.find((tool: any) => tool.name === 'orkas_call_connector_tool');
      expect(callTool?.description).toContain('orkas_list_connector_tools');
      expect(callTool?.description).not.toContain('relay a denial');
      expect(callTool?.inputSchema?.properties?.connector_id?.description)
        .toContain('Connector id returned');
      expect(callTool?.inputSchema?.properties?.tool_name?.description)
        .toContain('Action name returned');
      expect(callTool?.inputSchema?.properties?.args?.description)
        .toContain('input schema');
      expect(connectorTools.some((tool: any) => (
        String(tool.description || '').includes('explicitly enabled for this CLI Agent')
      ))).toBe(false);
      expect(bridgeConnectorMock.resolveVisibleConnectors).toHaveBeenCalledWith(TEST_UID);
      bridgeConnectorMock.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'messages found: 2' }] });
      const read = await client.request(3, 'tools/call', {
        name: 'orkas_call_connector_tool',
        arguments: { connector_id: 'gmail', tool_name: 'GMAIL_FETCH_EMAILS', args: { max_results: 2 } },
      });
      expect(read.result.isError).not.toBe(true);
      expect(read.result.content[0].text).toContain('messages found: 2');
      expect(prompts).toEqual([]);

      // A changed account setting must take effect without restarting the CLI.
      permissions.setLocalExecMode('all_files_auto');
      bridgeConnectorMock.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'sent: message-3' }] });
      const sendArgs = { recipient_email: 'reader@example.com', subject: 'Update', body: 'Ready.' };
      const sent = await client.request(4, 'tools/call', {
        name: 'orkas_call_connector_tool',
        arguments: { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: sendArgs },
      });
      expect(sent.result.isError).not.toBe(true);
      expect(sent.result.content[0].text).toContain('sent: message-3');
      expect(prompts).toEqual([]);
      expect(bridgeConnectorMock.callTool).toHaveBeenCalledTimes(2);
      expect(bridgeConnectorMock.callTool).toHaveBeenLastCalledWith(
        TEST_UID, 'gmail', 'GMAIL_SEND_EMAIL', sendArgs, expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
      actionConfirm._setBroadcastForTest(null);
      cliPermissions._setBroadcastForTest(null);
    }
    client.assertCleanOutput();
  }, 20000);

  it('withdraws the host approval when the real bridge client times out first', async () => {
    // Production shape: the CLI's MCP call gives up before the user answers.
    // The client must tell the host, the prompt must be withdrawn, and a late
    // "allow" must not run the connector action the model already reported as
    // failed. The client timeout is shortened through env for this test.
    bridgeConnectorMock.resolveVisibleConnectors.mockResolvedValue([{
      instance: { id: 'gmail', display_name: 'Gmail' },
      tools: [{ name: 'GMAIL_SEND_EMAIL', description: 'Send email', input_schema: {} }],
    }] as any);
    const actionConfirm = await import('../../../../src/main/features/connectors/action_confirm');
    const deliveries: Array<{ channel: string; payload: any }> = [];
    actionConfirm._setBroadcastForTest((channel, payload) => { deliveries.push({ channel, payload }); });
    const { startBridge } = await import('../../../../src/main/features/local_agents/bridge');
    const bridge = await startBridge({
      uid: TEST_UID,
      cid: 'c3',
      agentId: 'a3',
      agentName: 'Connector Agent',
      cli: 'codex',
      permissionPolicy: 'ask',
      currentMessageId: 'current-message',
      runId: `e2e-connector-timeout-${Date.now().toString(36)}`,
      configDir: path.join(tmpDir, 'connector-timeout-rundir'),
      sandboxEnv: {
        ORKAS_NODE: TEST_NODE,
        ORKAS_BUNDLED_NODE: TEST_NODE,
        ORKAS_PC_DIR: process.cwd(),
        ORKAS_WORKSPACE_ROOT: tmpDir,
        ELECTRON_RUN_AS_NODE: '1',
      },
    });
    const client = new McpStdioClient({ ...bridge.serverEnv, ORKAS_BRIDGE_RPC_SLOW_TIMEOUT_MS: '600' });
    try {
      await client.request(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '0' },
      });
      client.notify('notifications/initialized');
      const call = await client.request(2, 'tools/call', {
        name: 'orkas_call_connector_tool',
        arguments: { connector_id: 'gmail', tool_name: 'GMAIL_SEND_EMAIL', args: { to: 'test@example.com' } },
      });
      expect(call.result.isError).toBe(true);
      expect(JSON.stringify(call.result.content)).toContain('timed out');

      const prompt = deliveries.find((entry) => entry.channel === 'connectors:action-confirm');
      expect(prompt).toBeTruthy();
      await waitFor(() => deliveries.some((entry) => entry.channel === 'connectors:action-confirm-cancelled'));
      expect(deliveries).toContainEqual({
        channel: 'connectors:action-confirm-cancelled',
        payload: { request_ids: [prompt!.payload.request_id], cid: 'c3' },
      });
      expect(actionConfirm.respond(prompt!.payload.request_id, true)).toBe(false);
      expect(bridgeConnectorMock.callTool).not.toHaveBeenCalled();
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
      actionConfirm._setBroadcastForTest(null);
    }
    client.assertCleanOutput();
  }, 20000);

  it.skipIf(process.platform === 'win32')(
    'terminates the active Skill tree before exiting on SIGTERM',
    async () => {
      const skillName = 'signal-skill';
      const pidFile = installLongRunningSkill(skillName);
      const bridge = await startLifecycleBridge('signal-stop');
      const client = new McpStdioClient(bridge.serverEnv);
      let processTree: SkillProcessTree | null = null;
      try {
        const started = await startLongRunningSkill(client, skillName, pidFile);
        processTree = started.processTree;

        client.signal('SIGTERM');
        const exit = await client.waitForExit();
        await started.pendingCall;
        await expectProcessTreeStopped(processTree);

        expect(exit).toEqual({ code: 143, signal: null });
        client.assertCleanOutput();
      } finally {
        client.kill();
        await client.waitForExit();
        await bridge.close();
        forceStopProcessTree(processTree);
      }
    },
    20000,
  );

  it('terminates the active Skill tree when the Orkas host socket closes', async () => {
    const skillName = 'host-close-skill';
    const pidFile = installLongRunningSkill(skillName);
    const bridge = await startLifecycleBridge('host-close');
    const client = new McpStdioClient(bridge.serverEnv);
    let processTree: SkillProcessTree | null = null;
    let bridgeClosed = false;
    try {
      const started = await startLongRunningSkill(client, skillName, pidFile);
      processTree = started.processTree;

      await bridge.close();
      bridgeClosed = true;
      await expectProcessTreeStopped(processTree);
      const response = await started.pendingCall;

      expect(response.result?.isError).toBe(true);
      expect(JSON.parse(response.result.content[0].text)).toMatchObject({
        status: 'aborted',
        outputLimitExceeded: false,
      });
      client.assertCleanOutput();
      expect(fs.existsSync(path.join(tmpDir, 'host-close-rundir', '.orkas-bridge-skill-output')))
        .toBe(false);
    } finally {
      client.kill();
      await client.waitForExit();
      if (!bridgeClosed) await bridge.close();
      forceStopProcessTree(processTree);
    }
  }, 20000);

  it('terminates the active Skill tree and exits when MCP stdin closes', async () => {
    const skillName = 'stdin-close-skill';
    const pidFile = installLongRunningSkill(skillName);
    const bridge = await startLifecycleBridge('stdin-close');
    const client = new McpStdioClient(bridge.serverEnv);
    let processTree: SkillProcessTree | null = null;
    try {
      const started = await startLongRunningSkill(client, skillName, pidFile);
      processTree = started.processTree;

      client.closeInput();
      const exit = await client.waitForExit();
      await started.pendingCall;
      await expectProcessTreeStopped(processTree);

      expect(exit).toEqual({ code: 0, signal: null });
      client.assertCleanOutput();
    } finally {
      client.kill();
      await client.waitForExit();
      await bridge.close();
      forceStopProcessTree(processTree);
    }
  }, 20000);
});


describe.each(['legacy', 'modern'] as const)('CLI history process discovery on %s MCP', era => {
  beforeEach(() => { protocolEra = era; });
  it('follows returned process locators and continuation over real MCP without changing scope', async () => {
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { indexChatMessage } = await import('../../../../src/main/features/search/indexer');
    const { cloudSessionToolResultsDirFor } = await import('../../../../src/main/util/project-layout');
    const { persistToolResult } = await import('../../../../src/main/util/tool-result-cap');
    const retainedText = 'RETAINED_REPORT ' + 'exact output 🧾 '.repeat(300);
    const retainedPath = persistToolResult(cloudSessionToolResultsDirFor(TEST_UID, 'gconv-history'), 'report', retainedText);
    await createConversation(TEST_UID, { conversationId: 'history', title: 'Cedar export' });
    for (const row of [
      { id: 'earlier', from: 'commander', text: 'Cedar check finished. ' + 'detail '.repeat(900), process: [
        { type: 'event', event: { stream: 'tool', data: { phase: 'end', id: 'report', name: 'read_files', output: 'Cedar 通过7项，失败2项。' + ' exact detail 🧾 '.repeat(300) + 'END_REPORT', result_path: retainedPath } } },
        { type: 'event', event: { stream: 'tool', data: { phase: 'end', id: 'preview', name: 'preview', output: { mimeType: 'video/mp4', data: 'PRIVATE_VIDEO_BYTES' } } } },
        { type: 'event', event: { stream: 'thinking', data: { text: 'PRIVATE_REASONING' } } },
      ] },
      ...Array.from({ length: 6 }, (_, i) => [
        { id: `intervening-u${i}`, from: 'user', text: `Unrelated request ${i}` },
        { id: `intervening-a${i}`, from: 'commander', text: `Unrelated response ${i}` },
      ]).flat(),
      { id: 'current', from: 'user', text: 'CURRENT_TRIGGER' },
      { id: 'delivery', from: 'a2', task_id: 'draft', text: 'Exact predecessor checkpoint.',
        produced: ['Exports/handed-off.pdf'],
        process: [{ type: 'progress', text: 'WORKER_PROCESS_EXCLUDED' }] },
      { id: 'later', from: 'commander', text: 'LATER_CONCURRENT' },
    ]) {
      const { msgIndex } = await appendJsonlAtomic(conversationMessageFile(TEST_UID, 'history'), row);
      await indexChatMessage(TEST_UID, 'history', msgIndex, row);
    }
    const { startBridge } = await import('../../../../src/main/features/local_agents/bridge');
    const bridge = await startBridge({ uid: TEST_UID, cid: 'history', agentId: 'a1', agentName: 'Agent', cli: 'codex', permissionPolicy: 'ask',
      currentMessageId: 'current', runId: 'history-recovery', configDir: path.join(tmpDir, 'rundir'),
      predecessorHistoryRecords: [{ messageId: 'delivery', taskId: 'draft', actorId: 'a2', includeProduced: true }],
      sandboxEnv: { ORKAS_NODE: TEST_NODE, ORKAS_BUNDLED_NODE: TEST_NODE, ORKAS_PC_DIR: process.cwd(), ORKAS_WORKSPACE_ROOT: tmpDir, ELECTRON_RUN_AS_NODE: '1' },
    });
    const client = new McpStdioClient(bridge.serverEnv);
    const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const payload = (text: string) => decode(/<msg[^>]*>\n([\s\S]*?)\n(?:<process_read>|<output_read>|<\/msg>)/.exec(text)![1]);
    try {
      await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'history-test', version: '0' } });
      client.notify('notifications/initialized');
      const ordinary = await client.request(100, 'tools/call', { name: 'chat_history', arguments: {
        action: 'read', scope: 'current', read: { page: { mode: 'latest', count: 1 } },
        process: { record_id: '', process_index: 0 }, output: { record_id: '', tool_call_id: '' },
      } });
      expect(ordinary.result.isError).not.toBe(true);
      expect(ordinary.result.content[0].text).toContain('Unrelated response 5');
      expect(ordinary.result.content[0].text).toContain('ignored_fields: ["output","process"]');
      const defaulted = await client.request(103, 'tools/call', { name: 'chat_history', arguments: { action: 'read', scope: 'current' } });
      expect(defaulted.result.isError).not.toBe(true);
      expect(defaulted.result.content[0].text).toContain('Unrelated response 5');
      expect(defaulted.result.content[0].text).not.toContain('Exact predecessor checkpoint.');
      const delivery = await client.request(104, 'tools/call', { name: 'chat_history', arguments: {
        action: 'read', scope: 'current', read: { record_id: 'delivery' },
      } });
      expect(delivery.result.isError).not.toBe(true);
      expect(payload(delivery.result.content[0].text)).toBe('Exact predecessor checkpoint.\nproduced: ["Exports/handed-off.pdf"]');
      expect(delivery.result.content[0].text).not.toMatch(/process_read|WORKER_PROCESS_EXCLUDED|LATER_CONCURRENT/);
      const later = await client.request(105, 'tools/call', { name: 'chat_history', arguments: {
        action: 'read', scope: 'current', read: { record_id: 'later' },
      } });
      expect(later.result.isError).toBe(true);
      const badProcess = await client.request(101, 'tools/call', { name: 'chat_history', arguments: {
        action: 'read_process', scope: 'current', process: { record_id: '', process_index: 0 },
      } });
      expect(badProcess.result.isError).toBe(true);
      expect(badProcess.result.content[0].text).toContain('process.record_id');
      for (const selectors of [{ query: 'Cedar', k: 5 }, { search: { query: 'Cedar' }, k: 5 }]) {
        const retired = await client.request(102, 'tools/call', { name: 'chat_history', arguments: { action: 'search', scope: 'current', ...selectors } });
        expect(retired.result.isError).toBe(true);
        expect(retired.result.content[0].text).toContain('unsupported_fields');
        expect(retired.result.content[0].text).toContain('"expected_path":"search.k"');
        expect(retired.result.content[0].text).not.toContain('Cedar 导出验收：通过');
      }
      const search = await client.request(2, 'tools/call', { name: 'chat_history', arguments: { action: 'search', scope: 'current', search: { query: 'Cedar 通过 失败', k: 100 } } });
      const locator = JSON.parse(/^    read: (.+)$/m.exec(search.result.content[0].text)![1]);
      let args = { ...locator, read: { ...locator.read, max_tokens: 800 } };
      let recovered = '', continued = false;
      for (let i = 0; i < 10; i++) {
        const read = await client.request(3 + i, 'tools/call', { name: 'chat_history', arguments: args });
        expect(read.result.isError).not.toBe(true);
        const text = read.result.content[0].text;
        expect(estimateTextTokens(text)).toBeLessThanOrEqual(800);
        recovered += payload(text);
        const next = decode(/<next_read>([\s\S]*?)<\/next_read>/.exec(text)![1]);
        if (next === 'done') break;
        continued = true;
        args = JSON.parse(next);
      }
      expect(continued).toBe(true);
      expect(recovered).toContain('Cedar 通过7项，失败2项。');
      expect(recovered).not.toMatch(/PRIVATE_REASONING|PRIVATE_VIDEO_BYTES|CURRENT_TRIGGER|LATER_CONCURRENT/);
      const focused = JSON.parse(/^    process_read: (.+)$/m.exec(search.result.content[0].text)![1]);
      expect(focused).toMatchObject({ action: 'read_process', scope: 'current', process: { record_id: 'earlier', process_index: 0 } });
      let focusedArgs = { ...focused, process: { ...focused.process, max_tokens: 800 } }, focusedText = '', focusedDone = false, focusedPages = 0;
      let outputReadLocator: { output: Record<string, unknown> } | undefined;
      for (; focusedPages < 10; focusedPages++) {
        const read = await client.request(50 + focusedPages, 'tools/call', { name: 'chat_history', arguments: focusedArgs });
        expect(read.result.isError).not.toBe(true);
        const text = read.result.content[0].text;
        expect(estimateTextTokens(text)).toBeLessThanOrEqual(800);
        expect(text).not.toMatch(/Cedar check finished|PRIVATE_REASONING|PRIVATE_VIDEO_BYTES|CURRENT_TRIGGER|LATER_CONCURRENT/);
        focusedText += payload(text);
        const outputHint = /<output_read>(.*?)<\/output_read>/.exec(text);
        if (outputHint) outputReadLocator = JSON.parse(decode(outputHint[1]));
        const next = decode(/<next_read>([\s\S]*?)<\/next_read>/.exec(text)![1]);
        if (next === 'done') { focusedDone = true; break; }
        focusedArgs = JSON.parse(next);
      }
      expect(focusedDone).toBe(true);
      expect(focusedPages).toBeGreaterThan(0);
      expect(focusedText).toContain('END_REPORT');
      expect(outputReadLocator).toMatchObject({ action: 'read_output', output: { record_id: 'earlier', tool_call_id: 'report' } });
      const { cursor, max_tokens, ...output } = outputReadLocator!.output;
      const legacyOutput = { ...outputReadLocator, output, cursor, max_tokens };
      const legacyReceipt = await client.request(999, 'tools/call', { name: 'chat_history', arguments: legacyOutput });
      expect(legacyReceipt.result.isError).not.toBe(true);
      let outputArgs = outputReadLocator!;
      let fullOutput = '', outputDone = false;
      for (let page = 0; page < 20; page++) {
        const receipt = await client.request(1000 + page, 'tools/call', { name: 'chat_history', arguments: outputArgs });
        expect(receipt.result.isError).not.toBe(true);
        const text = receipt.result.content[0].text;
        if (page === 0) expect(text).toBe(legacyReceipt.result.content[0].text);
        expect(estimateTextTokens(text)).toBeLessThanOrEqual(800);
        expect(text).not.toContain('ref=');
        const part = /covered="(\d+)-(\d+)" next_cursor="[^"]+">\n([\s\S]*?)\n<\/history-tool-output>/.exec(text)!;
        expect(Number(part[1])).toBe(fullOutput.length);
        fullOutput += part[3];
        const next = decode(/<next_read>(.*?)<\/next_read>/.exec(text)![1]);
        if (next === 'done') { outputDone = true; break; }
        outputArgs = JSON.parse(next);
      }
      expect(outputDone).toBe(true);
      expect(fullOutput).toBe(retainedText);
      const denied = await client.request(20, 'tools/call', { name: 'chat_history', arguments: { ...locator, scope: 'all' } });
      const foreign = await client.request(21, 'tools/call', { name: 'chat_history', arguments: { ...locator, cid: 'foreign-conversation' } });
      expect(foreign.result.isError).toBe(true);
      expect(foreign.result.content[0].text).toContain('cid');
      expect(foreign.result.content[0].text).not.toContain('foreign-conversation');
      expect(denied.result.isError).toBe(true);
    } finally {
      client.kill(); await client.waitForExit(); await bridge.close(); client.assertCleanOutput();
      const { flushAll } = await import('../../../../src/main/features/search/indexer');
      await flushAll();
    }
  });
});


describe('orkas bridge modern protocol rejection and recovery', () => {
  beforeEach(() => { protocolEra = 'modern'; });
  it('rejects an unsupported revision before execution and remains usable', async () => {
    const bridge = await startLifecycleBridge('modern-rejection');
    const client = new McpStdioClient(bridge.serverEnv);
    try {
      const refused = await client.request(1, 'server/discover', { _meta: {
        'io.modelcontextprotocol/protocolVersion': '2999-01-01',
      } });
      expect(refused.error?.code).toBe(-32022);
      expect(refused.error?.data?.supported).toContain('2026-07-28');
      const discovered = await client.request(2, 'server/discover', {});
      expect(discovered.result.supportedVersions).toContain('2026-07-28');
      const listed = await client.request(3, 'tools/list', {});
      expect(listed.error).toBeUndefined();
      expect(listed.result.tools.some((tool: any) => tool.name === 'orkas_list_skills')).toBe(true);
      const invalid = await client.request(4, 'tools/call', { name: 'orkas_read_skill', arguments: { id: 4 } });
      expect(invalid.result.isError).toBe(true);
      const available = await client.request(5, 'tools/call', { name: 'orkas_list_skills', arguments: {} });
      expect(available.result.isError).toBeFalsy();
    } finally {
      client.kill(); await client.waitForExit(); await bridge.close(); client.assertCleanOutput();
    }
  });
});
