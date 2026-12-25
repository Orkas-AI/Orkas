import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkLatencyBudget } from '../../helpers/latency-budget';
import { measureWorkload } from '../../helpers/workload-metrics.cjs';

const bootstrap = vi.hoisted(() => ({ gate: undefined as SharedArrayBuffer | undefined, partial: false, heapMiB: undefined as number | undefined }));
vi.mock('node:worker_threads', async importOriginal => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  return { ...actual, Worker: class extends actual.Worker {
    constructor(file: string | URL, options: import('node:worker_threads').WorkerOptions = {}) {
      const gate = bootstrap.gate;
      const partial = bootstrap.partial;
      const heapMiB = bootstrap.heapMiB;
      bootstrap.gate = undefined;
      bootstrap.partial = false;
      bootstrap.heapMiB = undefined;
      if (heapMiB) options = { ...options, resourceLimits: { maxOldGenerationSizeMb: heapMiB } };
      super(file, gate ? { ...options, workerData: { historyPublishGate: gate, historyPartialCache: partial },
        execArgv: ['--require', path.resolve('test/helpers/history-cache-publish-gate.cjs')] } : options);
    }
  } };
});

let root: string;
let previous: string | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-history-worker-'));
  previous = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(async () => {
  bootstrap.gate = undefined;
  bootstrap.partial = false;
  bootstrap.heapMiB = undefined;
  await (await import('../../../src/main/features/conversation-history-client')).closeConversationHistoryWorker();
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
const row = (id: string, output = '') => ({ id, from: 'commander', to: ['user'], ts: '2026-09-23',
  text: `完整消息 ${id} \\(x^2\\)`, process: [{ type: 'event', event: { stream: 'tool',
    data: { name: 'bash', phase: 'end', output } } }] });

const gate = () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
};
function historySource(name: string, output = '') {
  const file = path.join(root, `${name}.jsonl`);
  fs.writeFileSync(file, JSON.stringify(row(name, output)) + '\n');
  return file;
}

it('returns only file references from the newest visible rows, even with large execution histories', async () => {
  const { historyRequest } = await import('../../../src/main/features/conversation-history-client');
  const file = path.join(root, 'produced.jsonl');
  const reports = [path.join(root, 'older.txt'), path.join(root, 'latest.txt')];
  const records = [
    JSON.stringify({ ...row('older'), produced: [reports[0]] }),
    JSON.stringify({ ...row('latest', 'x'.repeat(1024 * 1024)), produced: [reports[1]] }),
    JSON.stringify({ ...row('deleted'), deleted_at: 'now', produced: ['deleted.txt'] }),
    '{"produced":["malformed.txt"],"process":[}',
  ];
  fs.writeFileSync(file, records.join('\n'));
  const result = await historyRequest({ kind: 'produced-paths', userId: 'user', sourceFile: file, limit: 1 });
  expect(result).toEqual([{ stored: [reports[1]], cited: [] }]);
  expect(fs.readFileSync(file, 'utf8')).toBe(records.join('\n'));
});

it('lists file references from a large execution record within a smaller Worker heap', async () => {
  const { historyRequest } = await import('../../../src/main/features/conversation-history-client');
  const file = path.join(root, 'produced-heavy.jsonl');
  const earlier = { from: 'user', produced: ['earlier.txt'], text: ':codex-file-citation{path="ignored.txt" purpose="output"}' };
  const event = JSON.stringify({ text: '中\\"[]{}'.repeat(2000), produced: ['nested.txt'], level: -2.3e-12 });
  const chunk = `${event},`.repeat(40);
  const largeRow = '{"produced":["superseded.txt"],"process":[';
  const suffix = '{"text":"\\u0041"}],"pr\\u006fduced":["实际.txt",null],"text":":codex-file-citation{path=\\"reply.txt\\" purpose=\\"output\\"}"}';
  const brokenRow = '{"produced":["broken.txt"],"process":[';
  fs.writeFileSync(file, `${JSON.stringify(earlier)}\r\n${largeRow}`);
  for (let part = 0; part < 100; part++) fs.appendFileSync(file, chunk);
  fs.appendFileSync(file, `${suffix}\r\n${brokenRow}${chunk}{"value":01}]}\n`);
  const size = fs.statSync(file).size;
  expect(size).toBeGreaterThan(48 * 1024 * 1024);
  bootstrap.heapMiB = 48;

  await expect(historyRequest({ kind: 'produced-paths', userId: 'user', sourceFile: file, limit: 2 })).resolves.toEqual([
    { stored: ['earlier.txt'], cited: [] },
    { stored: ['实际.txt'], cited: ['reply.txt'] },
  ]);
  expect(fs.statSync(file).size).toBe(size);
}, 20_000);

it('continues past an empty output page and distinguishes an unreadable source', async () => {
  const { historyRequest } = await import('../../../src/main/features/conversation-history-client');
  type ProducedPathPage = import('../../../src/main/features/conversation-history-client').ProducedPathPage;
  const sourceFile = path.join(root, 'delivery.jsonl');
  const records = [{ ...row('original'), produced: ['original.md'] }, row('followup-1'), row('followup-2')];
  fs.writeFileSync(sourceFile, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const command = { kind: 'produced-paths-page' as const, userId: 'user', sourceFile, limit: 2 };
  const newest = await historyRequest<ProducedPathPage>(command);
  expect(newest.records).toEqual([]);
  expect(newest.nextCursor).toBeGreaterThan(0);
  await expect(historyRequest<ProducedPathPage>({ ...command, before: newest.nextCursor })).resolves.toEqual({
    records: [{ stored: ['original.md'], cited: [] }], nextCursor: null,
  });
  await expect(historyRequest({ ...command, before: newest.nextCursor }, performance.now() - 1))
    .rejects.toThrow('Conversation history deadline exceeded');
  await expect(historyRequest({ ...command, sourceFile: root })).rejects.toThrow('Conversation history operation failed');
});

it('lets other conversations finish while one source waits, with only two active history owners', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const real = client.ConversationHistoryWorker.prototype.request;
  const held = gate(), file = historySource('held', '完整输出'.repeat(1000));
  const posted: string[] = [], owners = new Set<unknown>();
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    owners.add(this); posted.push(command.kind + ':' + path.basename(command.sourceFile));
    return command.sourceFile === file && command.userId === 'user' ? held.pending.then(() => real.call(this, command)) : real.call(this, command);
  });
  const first = cache.readConversationHistoryPage('user', file, 1);
  const again = cache.readConversationHistoryPage('user', file, 1);
  const clear = cache.purgeConversationHistoryCache('user', file);
  const settled = Promise.allSettled([first, again, clear]);
  try {
    for (const name of ['peer-one', 'peer-two', 'peer-three']) {
      const page = await cache.readConversationHistoryPage('user', historySource(name), 1);
      expect(page.records[0].id).toBe(name);
    }
    expect(owners.size).toBe(2);
    expect(posted.filter(x => x.endsWith(':held.jsonl'))).toEqual(['page:held.jsonl']);
    const other = await cache.readConversationHistoryPage('other-account', file, 1);
    const otherOutput = (other.records[0].process![0] as any).event.data.result_path;
    expect(fs.readFileSync(otherOutput, 'utf8')).toBe('完整输出'.repeat(1000));
    held.release();
    const page = await first; await again; await clear;
    expect(fs.existsSync((page.records[0].process![0] as any).event.data.result_path)).toBe(false);
    expect(fs.existsSync(otherOutput)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).id).toBe('held');
  } finally { held.release(); await settled; }
});

it('does not republish a cache after clearing an in-flight source through a normalized path alias', async () => {
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const file = historySource('publication', '正文工具输出'.repeat(2000)), original = fs.readFileSync(file);
  const shared = new SharedArrayBuffer(8), state = new Int32Array(shared);
  bootstrap.gate = shared;
  const read = cache.readConversationHistoryPage('user', file, 1);
  let cleared = false;
  const pending: Promise<unknown>[] = [read];
  try {
    await vi.waitFor(() => expect(Atomics.load(state, 0)).toBe(1));
    fs.mkdirSync(path.join(root, 'alias'));
    const alias = `${root}${path.sep}alias${path.sep}..${path.sep}publication.jsonl`;
    const clear = cache.purgeConversationHistoryCache('user', alias).then(() => { cleared = true; });
    pending.push(clear);
    let peerDone = false;
    const peer = cache.readConversationHistoryPage('user', historySource('publication-peer'), 1).then(page => { peerDone = true; return page; });
    pending.push(peer);
    await vi.waitFor(() => expect(peerDone).toBe(true), { timeout: 1000 });
    expect((await peer).records[0].id).toBe('publication-peer');
    expect(cleared).toBe(false);
    Atomics.store(state, 1, 1); Atomics.notify(state, 1);
    const page = await read; await clear;
    const output = (page.records[0].process![0] as any).event.data.result_path;
    expect(fs.existsSync(output)).toBe(false);
    const { userConversationHistoryCacheDir } = await import('../../../src/main/paths');
    const entry = path.join(userConversationHistoryCacheDir('user'), createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 32));
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.readFileSync(file)).toEqual(original);
  } finally { Atomics.store(state, 1, 1); Atomics.notify(state, 1); await Promise.allSettled(pending); }
});

it('keeps the total history admission at 128 and settles running and waiting callers on close', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request, held = gate();
  const sources = Array.from({ length: 4 }, (_, n) => historySource(`bounded-${n}`));
  let dispatched = 0;
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    dispatched++; return held.pending.then(() => real.call(this, command));
  });
  const requests = Array.from({ length: 129 }, (_, n) => client.historyRequest({ kind: 'page', userId: 'user', sourceFile: sources[n % 4], limit: 1 }));
  const settled = Promise.allSettled(requests);
  try {
    await vi.waitFor(() => expect(dispatched).toBe(2));
    await client.closeConversationHistoryWorker();
    held.release();
    const results = await settled;
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(results.slice(0, 128).every(r => (r as PromiseRejectedResult).reason.message === 'Conversation history worker stopped')).toBe(true);
    expect(results.slice(0, 128).every(r => (r as PromiseRejectedResult).reason.code === 'E_HISTORY_CLOSED')).toBe(true);
    expect((results[128] as PromiseRejectedResult).reason.message).toBe('Conversation history worker busy');
    expect(dispatched).toBe(2);
  } finally { held.release(); await client.closeConversationHistoryWorker(); await settled; }
});

it('rejects an interrupted source and its waiting reads without replaying, while another owner completes', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request;
  const file = historySource('crashed', '完整内容'.repeat(1000)), peer = historySource('survivor');
  let killed: any, calls = 0;
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    const pending = real.call(this, command);
    if (command.sourceFile === file && ++calls === 1) { killed = this; void (this as any).worker.terminate(); }
    return pending;
  });
  const first = client.historyRequest({ kind: 'page', userId: 'user', sourceFile: file, limit: 1 });
  const waiting = client.historyRequest({ kind: 'page', userId: 'user', sourceFile: file, limit: 1 });
  const failures = Promise.allSettled([first, waiting]);
  const other = await client.historyRequest<any>({ kind: 'page', userId: 'user', sourceFile: peer, limit: 1 });
  expect(other.records[0].id).toBe('survivor');
  const interrupted = await failures;
  expect(interrupted.every(r => r.status === 'rejected')).toBe(true);
  expect(interrupted.every(r => (r as PromiseRejectedResult).reason.code !== 'E_HISTORY_CLOSED')).toBe(true);
  expect(calls).toBe(1);
  expect(killed.worker.threadId).toBe(-1);
  const fresh = await client.historyRequest<any>({ kind: 'page', userId: 'user', sourceFile: file, limit: 1 });
  expect(fs.readFileSync(fresh.records[0].process[0].event.data.result_path, 'utf8')).toBe('完整内容'.repeat(1000));
  expect(calls).toBe(2);
});

it('rebuilds from canonical bytes after a Worker dies with a partially written cache temp file', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const real = client.ConversationHistoryWorker.prototype.request;
  let owner: any;
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) { owner = this; return real.call(this, command); });
  const file = historySource('partial-cache', '所有原始输出🌟'.repeat(2000)), original = fs.readFileSync(file);
  const { userConversationHistoryCacheDir } = await import('../../../src/main/paths');
  const entry = path.join(userConversationHistoryCacheDir('user'), createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 32));
  const shared = new SharedArrayBuffer(8), state = new Int32Array(shared);
  bootstrap.gate = shared; bootstrap.partial = true;
  const interrupted = cache.readConversationHistoryPage('user', file, 1);
  const outcome = Promise.allSettled([interrupted]);
  try {
    await vi.waitFor(() => expect(Atomics.load(state, 0)).toBe(1));
    const temp = fs.readdirSync(entry).filter(name => name.endsWith('.tmp'));
    expect(temp).toHaveLength(1);
    expect(fs.statSync(path.join(entry, temp[0])).size).toBe(7);
    expect(fs.existsSync(path.join(entry, 'latest-page-v12.json'))).toBe(false);
    await owner.worker.terminate();
    expect((await outcome)[0].status).toBe('rejected');
    const fresh = await cache.readConversationHistoryPage('user', file, 1);
    expect(fresh.records[0].id).toBe('partial-cache');
    expect(fs.readFileSync((fresh.records[0].process![0] as any).event.data.result_path, 'utf8')).toBe('所有原始输出🌟'.repeat(2000));
    expect(JSON.parse(fs.readFileSync(path.join(entry, 'latest-page-v12.json'), 'utf8'))).toBeTruthy();
    expect(fs.readFileSync(file)).toEqual(original);
    await cache.purgeConversationHistoryCache('user', file);
    expect(fs.existsSync(entry)).toBe(false);
  } finally { Atomics.store(state, 1, 1); Atomics.notify(state, 1); await outcome; }
});

it('expires queued history at its admission deadline without dispatching it later', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request, held = gate();
  const posted: string[] = [];
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    posted.push(path.basename(command.sourceFile)); return held.pending.then(() => real.call(this, command));
  });
  const sources = ['deadline-a', 'deadline-b', 'deadline-wait'].map(name => historySource(name));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const requests = sources.map(sourceFile => client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 }));
  const settled = Promise.allSettled(requests);
  try {
    await vi.advanceTimersByTimeAsync(25);
    expect(posted).toEqual(['deadline-a.jsonl', 'deadline-b.jsonl']);
    await vi.advanceTimersByTimeAsync(119_974);
    expect(posted).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    held.release();
    expect((await settled).every(r => r.status === 'rejected')).toBe(true);
    expect(posted).not.toContain('deadline-wait.jsonl');
  } finally { vi.useRealTimers(); held.release(); await client.closeConversationHistoryWorker(); await settled; }
});

it('reuses a warm history owner when ready reads finish before the expansion delay', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request, owners = new Set<unknown>();
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) { owners.add(this); return real.call(this, command); });
  const sources = Array.from({ length: 8 }, (_, n) => historySource(`warm-${n}`));
  for (const sourceFile of sources) await client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pages = await Promise.all(sources.map(sourceFile => client.historyRequest<any>({ kind: 'page', userId: 'user', sourceFile, limit: 1 })));
    expect(pages.map(page => page.records[0].id)).toEqual(Array.from({ length: 8 }, (_, n) => `warm-${n}`));
    expect(owners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(25);
    expect(owners.size).toBe(1);
  } finally { vi.useRealTimers(); }
});

it('waits for idle history threads to terminate before replacing their slots', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request, close = client.ConversationHistoryWorker.prototype.close;
  const owners = new Set<any>(), released = gate();
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    owners.add(this);
    expect([...owners].filter(w => w.worker.threadId !== -1).length).toBeLessThanOrEqual(2);
    return real.call(this, command);
  });
  const sources = ['idle-a', 'idle-b'].map(name => historySource(name));
  await Promise.all(sources.map(sourceFile => client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 })));
  const original = [...owners];
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'close').mockImplementation(async function() { await close.call(this); await released.pending; });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    // Rearm both idle timers under the fake clock, rather than advancing a
    // fake clock while the original native timers are still installed.
    await Promise.all(sources.map(sourceFile => client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 })));
    vi.advanceTimersByTime(30_000);
  } finally { vi.useRealTimers(); }
  const next = client.historyRequest<any>({ kind: 'page', userId: 'user', sourceFile: historySource('idle-fresh'), limit: 1 });
  try {
    await Promise.resolve(); expect(owners.size).toBe(2);
    released.release();
    expect((await next).records[0].id).toBe('idle-fresh');
    await Promise.all(original.map(w => w.close()));
    expect(original.every(w => w.worker.threadId === -1)).toBe(true);
  } finally { released.release(); await next; }
});

it('refuses new admission during shutdown and reopens only after the old history owners exit', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request, close = client.ConversationHistoryWorker.prototype.close;
  const owners = new Set<any>(), released = gate();
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) { owners.add(this); return real.call(this, command); });
  const sourceFile = historySource('generation');
  await client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 });
  const old = [...owners][0];
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'close').mockImplementation(async function() { await close.call(this); await released.pending; });
  const closing = client.closeConversationHistoryWorker();
  const next = client.historyRequest<any>({ kind: 'page', userId: 'user', sourceFile, limit: 1 });
  try {
    await expect(next).rejects.toMatchObject({ message: 'Conversation history worker stopped', code: 'E_HISTORY_CLOSED' }); expect(owners.size).toBe(1);
    released.release(); await closing;
    expect(old.worker.threadId).toBe(-1);
    expect((await client.historyRequest<any>({ kind: 'page', userId: 'user', sourceFile, limit: 1 })).records[0].id).toBe('generation');
  } finally { released.release(); await Promise.allSettled([closing, next]); }
});

it('does not poison the next same-source read when one command fails', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const sourceFile = historySource('after-error');
  const missing = client.historyRequest({ kind: 'process-page', userId: 'user', sourceFile, processRef: 'a'.repeat(64), processCursor: 0 });
  const following = client.historyRequest<any>({ kind: 'page', userId: 'user', sourceFile, limit: 1 });
  await expect(missing).rejects.toThrow('operation failed');
  expect((await following).records[0].id).toBe('after-error');
});

it.each([
  { lane: 'live', warm: false }, { lane: 'navigation', warm: false },
  { lane: 'live', warm: true }, { lane: 'navigation', warm: true },
] as const)('waits for all history cleanup before $lane work resumes (warm=$warm)', async ({ lane, warm }) => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const realRequest = client.ConversationHistoryWorker.prototype.request;
  const realClose = client.ConversationHistoryWorker.prototype.close;
  const owners = new Set<any>(), released = gate();
  const posted: string[] = [];
  let closingStarted = false, closed = false, prematureDispatch = false;
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    if (closingStarted && !closed) prematureDispatch = true;
    owners.add(this); posted.push(command.kind); return realRequest.call(this, command);
  });
  const sourceFile = historySource('late-shutdown', 'Preserved complete output '.repeat(1000));
  const original = fs.readFileSync(sourceFile);
  await cache.readConversationHistoryPage('user', sourceFile, 1);
  const request = () => lane === 'live'
    ? cache.projectLiveConversationHistoryRecords('user', sourceFile, [row('late-live')])
    : client.turnIndexRequest({ kind: 'turns', userId: 'user', cid: 'late-shutdown', sourceFile });
  if (warm) await request();
  const admitted = [...posted];
  const oldOwners = [...owners];
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'close').mockImplementation(async function() {
    await realClose.call(this); await released.pending;
  });
  closingStarted = true;
  const closing = client.closeConversationHistoryWorker();
  void closing.then(() => { closed = true; });
  const late = request();
  const outcome = Promise.allSettled([late]);
  try {
    await vi.waitFor(() => expect(oldOwners.every(owner => owner.worker.threadId === -1)).toBe(true));
    const beforeRelease = [...posted];
    released.release(); await closing;
    const results = await outcome;
    expect(beforeRelease).toEqual(admitted);
    expect(prematureDispatch).toBe(false);
    expect(results[0].status).toBe('fulfilled');
    expect(oldOwners.every(owner => owner.worker.threadId === -1)).toBe(true);
    expect(fs.readFileSync(sourceFile)).toEqual(original);
    if (lane === 'live') {
      expect((await cache.projectLiveConversationHistoryRecords('user', sourceFile, [row('fresh-live')]))[0].id).toBe('fresh-live');
    } else {
      const fresh = await client.turnIndexRequest<any>({ kind: 'turns', userId: 'user', cid: 'late-shutdown', sourceFile });
      expect(fresh.total).toBe(0);
    }
  } finally { released.release(); await Promise.allSettled([closing, late]); }
});

it.each(['live', 'navigation'] as const)('keeps a cold %s lane closed when history termination fails', async lane => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const realRequest = client.ConversationHistoryWorker.prototype.request;
  const owners = new Set<any>();
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    owners.add(this); return realRequest.call(this, command);
  });
  const sourceFile = historySource('failed-termination', 'Preserved complete output '.repeat(1000));
  const original = fs.readFileSync(sourceFile);
  await client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 });
  const old = [...owners][0];
  vi.spyOn(old.worker, 'terminate').mockRejectedValueOnce(new Error('controlled termination failure'));
  try {
    await expect(client.closeConversationHistoryWorker()).rejects.toThrow('worker stopped');
    expect(old.worker.threadId).not.toBe(-1);
    const late = lane === 'live'
      ? client.liveHistoryRequest({ kind: 'project', userId: 'user', sourceFile, records: [row('late')] as any })
      : client.turnIndexRequest({ kind: 'turns', userId: 'user', cid: 'failed-termination', sourceFile });
    await expect(late).rejects.toThrow('worker stopped');
    expect(owners.size).toBe(1);
    await expect(client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 })).rejects.toThrow('worker stopped');
    expect(fs.readFileSync(sourceFile)).toEqual(original);
  } finally {
    vi.restoreAllMocks();
    // A failed terminate deliberately leaves the real thread alive. Clean it
    // directly, without its cached rejected close or a false replacement.
    for (const owner of owners) {
      owner.worker.removeAllListeners('exit');
      owner.worker.removeAllListeners('error');
      await owner.worker.terminate();
    }
    vi.resetModules();
  }
});

it('keeps every live process item inline and isolates its queue from persisted-history reads', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request;
  const lanes: Record<string, unknown> = {};
  const spy = vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    lanes[command.kind] = this;
    return real.call(this, command);
  });
  try {
    const cache = await import('../../../src/main/features/conversation_history_cache');
    const process = Array.from({ length: 2500 }, (_, n) => ({ type: 'progress', text: `event-${n}` }));
    const file = path.join(root, 'live.jsonl');
    const [live] = await cache.projectLiveConversationHistoryRecords('user', file, [{ ...row(''), process } as any]);
    await cache.readConversationHistoryPage('user', file, 10);
    expect(live.process).toEqual(process);
    expect(live.process_parts).toBeUndefined();
    expect(lanes.project).not.toBe(lanes.page);
    expect(fs.existsSync(file)).toBe(false);
  } finally { spy.mockRestore(); }
});

it('orders cache clearing after already-admitted live projections', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request;
  let release!: () => void, purgePosted = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    if (command.kind === 'purge') purgePosted = true;
    if (command.kind === 'project') return gate.then(() => real.call(this, command));
    return real.call(this, command);
  });
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const file = path.join(root, 'clear-live.jsonl');
  const projection = cache.projectLiveConversationHistoryRecords('user', file, [row('', 'complete output '.repeat(1000))]);
  const purge = cache.purgeConversationHistoryCache('user', file);
  try {
    await Promise.resolve();
    const ordered = !purgePosted;
    release();
    const [record] = await projection;
    const output = (record.process![0] as any).event.data.result_path;
    await purge;
    expect(ordered).toBe(true);
    expect(fs.existsSync(output)).toBe(false);
  } finally { release(); await Promise.allSettled([projection, purge]); spy.mockRestore(); }
});

it('keeps a pending cache deletion off the history readers and orders reads of its source', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const original = client.ConversationHistoryWorker.prototype.request;
  const deletion = gate();
  const deletionStarted = gate();
  const lanes: { worker: unknown; kind: string; source: string }[] = [];
  const spy = vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    lanes.push({ worker: this, kind: command.kind, source: command.sourceFile });
    if (command.kind === 'purge') {
      deletionStarted.release();
      return deletion.pending.then(() => original.call(this, command));
    }
    return original.call(this, command);
  });
  const file = historySource('removed-history');
  const other = historySource('unrelated-history');
  await cache.readConversationHistoryPage('user', file, 10);
  const purge = cache.purgeConversationHistoryCache('user', file);
  await deletionStarted.pending;
  const same = cache.readConversationHistoryPage('user', file, 10);
  try {
    expect((await cache.readConversationHistoryPage('user', other, 10)).records[0].id).toBe('unrelated-history');
    expect(lanes.at(-1)?.worker).toBe(lanes[0].worker);
    expect(lanes[1].worker).not.toBe(lanes[0].worker);
    expect(lanes.filter(job => job.kind === 'page' && job.source === file)).toHaveLength(1);
  } finally {
    deletion.release();
    await Promise.allSettled([purge, same]);
    spy.mockRestore();
  }
});

it('does not turn a failed cache clear into a live-query failure', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request;
  const spy = vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    return command.kind === 'purge' ? Promise.reject(new Error('injected clear failure')) : real.call(this, command);
  });
  try {
    const cache = await import('../../../src/main/features/conversation_history_cache');
    const file = path.join(root, 'failed-clear.jsonl');
    const clear = cache.purgeConversationHistoryCache('user', file);
    const live = cache.projectLiveConversationHistoryRecords('user', file, [row('unchanged')]);
    await expect(clear).rejects.toThrow('injected clear failure');
    expect((await live)[0].id).toBe('unchanged');
  } finally { spy.mockRestore(); }
});

it('cancels delayed projection and clear work at shutdown without reopening a worker', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const commands: string[] = [];
  const spy = vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementation(function(command) {
    commands.push(command.kind);
    return command.kind === 'project' ? gate.then(() => real.call(this, command)) : real.call(this, command);
  });
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const file = path.join(root, 'closing-live.jsonl');
  const live = cache.projectLiveConversationHistoryRecords('user', file, [row('cancelled')]);
  const clear = cache.purgeConversationHistoryCache('user', file);
  const settled = Promise.allSettled([live, clear]);
  try {
    await client.closeConversationHistoryWorker();
    release();
    expect((await settled).every(result => result.status === 'rejected')).toBe(true);
    expect(commands).toEqual(['project']);
    expect((await cache.projectLiveConversationHistoryRecords('user', file, [row('fresh')]))[0].id).toBe('fresh');
  } finally { release(); await settled; spy.mockRestore(); }
});

it('reads cold/older pages without main-thread spill I/O and preserves exact expandable output', async () => {
  const file = path.join(root, 'history.jsonl');
  const output = '完整工具输出\n'.repeat(20_000);
  const source = Array.from({ length: 12 }, (_, i) => JSON.stringify(row(`m${i}`, output + i))).join('\n') + '\n';
  fs.writeFileSync(file, source);
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const write = vi.spyOn(fs, 'writeFileSync');
  try {
    const latest = await cache.readConversationHistoryPage('user', file, 10);
    const older = await cache.readConversationHistoryPage('user', file, 10, latest.nextCursor);
    expect(write).not.toHaveBeenCalled();
    expect([...older.records, ...latest.records].map(r => r.id)).toEqual(Array.from({ length: 12 }, (_, i) => `m${i}`));
    expect(older.nextCursor).toBeNull();
    const data = (latest.records[0].process![0] as any).event.data;
    expect(data.output).toBeUndefined();
    expect(fs.readFileSync(data.result_path, 'utf8')).toBe(output + '2');
    expect(fs.readFileSync(file, 'utf8')).toBe(source);
  } finally { write.mockRestore(); }
});

it('bounds search windows and preserves bidirectional byte cursors across malformed, deleted and Unicode records', async () => {
  const file = path.join(root, 'window.jsonl');
  const rows = Array.from({ length: 35 }, (_, i) => ({ ...row(`m${i}`, '工具'.repeat(1000)), ...(i === 22 ? { deleted_at: 'today' } : {}) }));
  const lines = rows.map(r => JSON.stringify(r));
  lines.splice(5, 0, '{malformed');
  fs.writeFileSync(file, lines.join('\n'));
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const page = await cache.readConversationHistoryWindow('user', file, 20);
  expect(page.records.map(r => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 20}`));
  expect(page.records[2].deleted_at).toBe('today');
  expect(page.records[9].text).toBe('完整消息 m29 \\(x^2\\)');
  const following = await cache.readConversationHistoryWindow('user', file, 0, 10, page.followingCursor!);
  expect(following.records.map(r => r.id)).toEqual(['m30', 'm31', 'm32', 'm33', 'm34']);
  expect(following.followingCursor).toBeNull();
  const earlier = await cache.readConversationHistoryPage('user', file, 10, page.previousCursor);
  expect(earlier.records.map(r => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 10}`));
});

it('invalidates replaced sources, isolates accounts and orders purge after reads', async () => {
  const file = path.join(root, 'replace.jsonl');
  fs.writeFileSync(file, JSON.stringify(row('old', 'a'.repeat(2000))) + '\n');
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const first = await cache.readConversationHistoryPage('one', file, 10);
  const replacement = path.join(root, 'replacement');
  fs.writeFileSync(replacement, JSON.stringify(row('new', 'b'.repeat(2000))) + '\n');
  fs.renameSync(replacement, file);
  const next = await cache.readConversationHistoryPage('one', file, 10);
  const other = await cache.readConversationHistoryPage('two', file, 10);
  expect(first.records[0].id).toBe('old');
  expect(next.records[0].id).toBe('new');
  const resultPath = (page: typeof next) => (page.records[0].process![0] as any).event.data.result_path;
  expect(resultPath(next)).not.toBe(resultPath(other));
  expect(fs.readFileSync(resultPath(next), 'utf8')).toBe('b'.repeat(2000));
  const read = cache.readConversationHistoryPage('one', file, 10);
  const purge = cache.purgeConversationHistoryCache('one', file);
  await Promise.all([read, purge]);
  expect(fs.existsSync(resultPath(next))).toBe(false);
  expect(fs.existsSync(resultPath(other))).toBe(true);
  expect(fs.existsSync(file)).toBe(true);
});

it('rejects an interrupted read and reopens the same history with a fresh worker', async () => {
  const file = path.join(root, 'restart.jsonl');
  fs.writeFileSync(file, JSON.stringify(row('saved')) + '\n');
  const client = await import('../../../src/main/features/conversation-history-client');
  const real = client.ConversationHistoryWorker.prototype.request;
  const request = vi.spyOn(client.ConversationHistoryWorker.prototype, 'request').mockImplementationOnce(function(command) {
    const pending = real.call(this, command);
    // Kill the actual worker rather than exercising only graceful shutdown.
    void (this as any).worker.terminate();
    return pending;
  });
  try {
    const cache = await import('../../../src/main/features/conversation_history_cache');
    await expect(cache.readConversationHistoryPage('user', file, 10)).rejects.toThrow('worker stopped');
    expect((await cache.readConversationHistoryPage('user', file, 10)).records[0].id).toBe('saved');
  } finally { request.mockRestore(); }
});

it('bounds burst admission and settles every admitted caller on shutdown', async () => {
  const { ConversationHistoryWorker } = await import('../../../src/main/features/conversation-history-client');
  const worker = new ConversationHistoryWorker();
  const requests = Array.from({ length: 129 }, () => worker.request({ kind: 'page', userId: 'user', sourceFile: path.join(root, 'missing'), limit: 10 }));
  const settled = Promise.allSettled(requests);
  await worker.close();
  const results = await settled;
  expect(results).toHaveLength(129);
  expect(results.every(result => result.status === 'rejected')).toBe(true);
  expect((results[128] as PromiseRejectedResult).reason.message).toBe('Conversation history worker busy');
});


it('loads a 20 MiB single-record older page without truncating its expandable Unicode output', async () => {
  const file = path.join(root, 'huge-record.jsonl');
  const output = '起始🌟\n' + 'z'.repeat(20 * 1024 * 1024) + '\n完整结束';
  fs.writeFileSync(file, JSON.stringify(row('huge', output)) + '\n' + JSON.stringify(row('latest')) + '\n');
  const digest = async (filePath: string) => {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest('hex');
  };
  const canonicalHash = await digest(file);
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const latest = await cache.readConversationHistoryPage('user', file, 1);
  expect(latest.records.map(record => record.id)).toEqual(['latest']);
  const older = await cache.readConversationHistoryPage('user', file, 1, latest.nextCursor);
  expect(older.records.map(record => record.id)).toEqual(['huge']);
  expect(older.nextCursor).toBeNull();
  const tool = (older.records[0].process![0] as any).event.data;
  expect(tool.output).toBeUndefined();
  expect(tool.result_size).toBe(Buffer.byteLength(output));
  expect(await digest(tool.result_path)).toBe(createHash('sha256').update(output).digest('hex'));
  expect(await digest(file)).toBe(canonicalHash);
});

// PF-02: parent-page size must not hide nested work or another conversation's wait.
it.each([{ count: 1000, shape: 'progress' }, { count: 30000, shape: 'progress' },
  { count: 100000, shape: 'progress' }, { count: 100000, shape: 'tool' }])('PF-02 preserves $count $shape nested events across cold/warm reads and queued small conversations', async ({ count, shape }) => {
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const file = path.join(root, 'nested.jsonl'), small = path.join(root, 'small.jsonl');
  const events = Array.from({ length: count }, (_, n) => shape === 'progress'
    ? { type: 'progress', text: `event-${n}-界` }
    : { type: 'event', event: { stream: 'tool', data: { name: 'bash', phase: 'end', callId: `tool-${n}`, output: `event-${n}-界-` + 'x'.repeat(64) } } });
  const records = Array.from({ length: 10 }, (_, n) => ({ ...row(`parent-${n}`), process: n === 0 ? events : [] }));
  const canonical = records.map(record => JSON.stringify(record)).join('\n') + '\n';
  fs.writeFileSync(file, canonical); fs.writeFileSync(small, JSON.stringify(row('small')) + '\n');
  await cache.readConversationHistoryPage('user', small, 10); // worker startup excluded
  const isolatedStart = performance.now();
  expect((await cache.readConversationHistoryPage('user', small, 10)).records.map(record => record.id)).toEqual(['small']);
  const isolatedSmallMs = performance.now() - isolatedStart;
  const smallWaits: number[] = [];
  let coldMs = 0;
  const measured = await measureWorkload(async () => {
    const start = performance.now();
    const heavy = cache.readConversationHistoryPage('user', file, 10).then(page => { coldMs = performance.now() - start; return page; });
    const queued = Array.from({ length: 8 }, () => {
      const admitted = performance.now();
      return cache.readConversationHistoryPage('user', small, 10).then(page => {
        smallWaits.push(performance.now() - admitted); expect(page.records.map(record => record.id)).toEqual(['small']);
      });
    });
    const [cold] = await Promise.all([heavy, Promise.all(queued)]);
    return cold;
  });
  const cold = measured.value;
  const warmStart = performance.now(); const warm = await cache.readConversationHistoryPage('user', file, 10);
  const warmMs = performance.now() - warmStart;
  expect(warm).toEqual(cold); expect(cold.records.map(record => record.id)).toEqual(records.map(record => record.id));
  const projected = cold.records[0]; const complete: unknown[] = [];
  for (const part of projected.process_parts || []) {
    if (!('ref' in part)) throw new Error('Expected expandable process');
    let cursor: number | null = 0;
    do {
      const page = await cache.readConversationProcessPage('user', file, part.ref, cursor, projected.id);
      complete.push(...page.items); cursor = page.nextCursor;
    } while (cursor !== null);
  }
  if (!projected.process_parts?.length) complete.push(...projected.process || []);
  expect(complete).toEqual(events);
  expect(fs.readFileSync(file, 'utf8')).toBe(canonical);
  console.log('[PF-02 nested history]', JSON.stringify({ parents: 10, events: count, shape, isolatedSmallMs, callerMetrics: measured.metrics, sourceBytes: Buffer.byteLength(canonical),
    coldMs, warmMs, queuedSmallMs: smallWaits, expandedEvents: complete.length,
    scope: 'actual serialized worker; warm OS cache; small round-trip includes queue+service+transport, not pure queue time; no UI/p95 claim' }));
  checkLatencyBudget(`history ${shape} ${count} queued small response`, { elapsedMs: Math.max(...smallWaits) });
  // Heavy cold completion stays diagnostic; the short queued read owns the response gate.
}, 30000);

it('shares pending cleanup, rejects new persisted reads, and reopens unchanged history after release', async () => {
  const client = await import('../../../src/main/features/conversation-history-client');
  const cache = await import('../../../src/main/features/conversation_history_cache');
  const sourceFile = historySource('repeat-close');
  const original = fs.readFileSync(sourceFile);
  await cache.readConversationHistoryPage('user', sourceFile, 1);
  const released = gate();
  const realClose = client.ConversationHistoryWorker.prototype.close;
  vi.spyOn(client.ConversationHistoryWorker.prototype, 'close').mockImplementation(async function() {
    await realClose.call(this);
    await released.pending;
  });
  const closing = client.closeConversationHistoryWorker();
  const repeated = client.closeConversationHistoryWorker();
  const late = client.historyRequest({ kind: 'page', userId: 'user', sourceFile, limit: 1 });
  try {
    expect(repeated).toBe(closing);
    await expect(late).rejects.toThrow('Conversation history worker stopped');
  } finally {
    released.release();
    await Promise.allSettled([closing, repeated, late]);
  }
  expect((await cache.readConversationHistoryPage('user', sourceFile, 1)).records[0].id).toBe('repeat-close');
  expect(fs.readFileSync(sourceFile)).toEqual(original);
});
