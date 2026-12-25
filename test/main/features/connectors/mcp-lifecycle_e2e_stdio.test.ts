import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureMainLogWorkers } from '../../../helpers/capture-main-log-workers';

const uid = 'mcp-lifecycle-test';
let root: string;
let previousRoot: string | undefined;
let closeLogs: () => Promise<void>;
let manager: typeof import('../../../../src/main/features/connectors/manager');

// Count actual requests at the peer. A successful reconnect must not replay
// the operation that preceded EOF or spawn once per concurrent caller.
const peer = String.raw`
const fs = require('node:fs');
const [trace, mode] = process.argv.slice(2);
const send = (value, done) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n', done);
const notify = () => send({ method: 'notifications/tools/list_changed' });
const tool = name => ({ name, inputSchema: { type: 'object', properties: {} } });
let revision = 0;
let resume;
const firstLaunch = !fs.existsSync(trace);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result, done) => send({ id, result }, done);
  fs.appendFileSync(trace, (params?.name || params?.cursor || method) + '\n');
  if (method === 'initialize') reply({
    protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true } },
    serverInfo: { name: 'lifecycle', version: '1' },
  });
  if (method === 'tools/list') {
    if (mode === 'boot' && firstLaunch) return reply({ tools: [] });
    if ((mode === 'late' || mode === 'boot') && !revision) {
      revision++;
      for (let i = 0; i < 50; i++) notify();
      return reply({ tools: [] });
    }
    if (!revision) return reply({ tools: [tool('read'), tool('change'), tool('exit')] });
    if (!params?.cursor) {
      const firstPage = () => reply({ tools: [tool('read')], nextCursor: 'page2' });
      if (mode === 'fail' && revision === 2) { resume = firstPage; return; }
      return firstPage();
    }
    if (mode === 'fail' && revision === 1) {
      revision++;
      notify();
      return send({ id, error: { code: -32603, message: 'fixture page failure' } });
    }
    reply({ tools: [tool('scene')] });
  }
  if (method === 'tools/call') {
    if (params.name === 'change') { revision++; notify(); }
    if (params.name === 'read' && resume) { resume(); resume = undefined; }
    reply({ content: [{ type: 'text', text: params.name }] }, () => {
      if (params.name === 'exit') process.exit(0);
    });
  }
});
`;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-mcp-life-'));
  previousRoot = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
  closeLogs = await captureMainLogWorkers();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  manager = await import('../../../../src/main/features/connectors/manager');
  fs.writeFileSync(path.join(root, 'peer.cjs'), peer);
});

afterEach(async () => {
  try {
    await manager?.shutdownAll();
    await closeLogs?.();
  } finally {
    if (previousRoot === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
    else process.env.ORKAS_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

const trace = () => fs.readFileSync(path.join(root, 'trace'), 'utf8').trim().split('\n');
const cached = (id: string) => manager.getInstance(uid, id)!.tools_cache.map(t => t.name);
async function add(mode: string) {
  const entry = await manager.addCustomInstance(uid, {
    display_name: 'Local lifecycle',
    transport: { kind: 'stdio', command: process.env.ORKAS_TEST_NODE!,
      args: [path.join(root, 'peer.cjs'), path.join(root, 'trace'), mode] },
  });
  expect(entry.status.kind).toBe('connected');
  return entry.id;
}

it('marks idle EOF unverified and reconnects once for two new reads without replaying the previous call', async () => {
  const id = await add('idle');
  await manager.callTool(uid, id, 'exit', {});
  await vi.waitFor(() => expect(manager.listInstances(uid)[0].status.kind).toBe('degraded'), { timeout: 3000 });
  expect(cached(id)).toContain('read');
  expect(trace().filter(s => s === 'initialize')).toHaveLength(1);
  const read = () => manager.callTool(uid, id, 'read', {});
  const result = { content: [{ type: 'text', text: 'read' }] };
  await expect(Promise.all([read(), read()])).resolves.toEqual([result, result]);
  expect(manager.getInstance(uid, id)?.status.kind).toBe('connected');
  expect(trace().filter(s => ['initialize', 'exit', 'read'].includes(s))).toEqual(['initialize', 'exit', 'initialize', 'read', 'read']);
});

it('coalesces a burst during initial discovery and exposes the last page on the original connection', async () => {
  const id = await add('late');
  expect(cached(id)).toEqual([]);
  const { resolveVisibleConnectors } = await import('../../../../src/main/features/connectors/tools-adapter');
  await vi.waitFor(async () => expect((await resolveVisibleConnectors(uid))[0].tools.map(t => t.name))
    .toEqual(['read', 'scene']), { timeout: 3000 });
  await expect(manager.callTool(uid, id, 'scene', {})).resolves.toEqual({ content: [{ type: 'text', text: 'scene' }] });
  expect(trace()).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'page2', 'scene']);
});

it('keeps the last complete catalog on page failure and handles a change arriving during refresh', async () => {
  const id = await add('fail');
  await manager.setEnabledSubtools(uid, id, ['read']);
  await manager.callTool(uid, id, 'change', {});
  // The peer holds the follow-up until the read. Inspect the previous
  // catalog after the failure, without depending on the debounce duration.
  await vi.waitFor(() => expect(trace().slice(-2)).toEqual(['page2', 'tools/list']), { timeout: 3000 });
  expect(cached(id)).toEqual(['read', 'change', 'exit']);
  await manager.callTool(uid, id, 'read', {});
  await vi.waitFor(() => expect(cached(id)).toEqual(['read', 'scene']), { timeout: 3000 });
  const { resolveVisibleConnectors } = await import('../../../../src/main/features/connectors/tools-adapter');
  expect((await resolveVisibleConnectors(uid))[0].tools.map(t => t.name)).toEqual(['read']);
  expect(trace().filter(s => s === 'page2')).toHaveLength(2);
  expect(trace().filter(s => s === 'initialize')).toHaveLength(1);
});

it('keeps intentional shutdown distinct from EOF and refreshes a cold empty catalog after bootstrap', async () => {
  const id = await add('boot');
  await manager.shutdownAll();
  expect(manager.getInstance(uid, id)?.status.kind).toBe('connected');
  expect(cached(id)).toEqual([]);
  await manager.bootstrap(uid);
  await vi.waitFor(() => expect(cached(id)).toEqual(['read', 'scene']), { timeout: 3000 });
  expect(trace().filter(s => s === 'initialize')).toHaveLength(2);
  expect(trace().filter(s => s === 'page2')).toHaveLength(1);
});
