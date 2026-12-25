import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const gate = vi.hoisted(() => ({ wait: null as Promise<void> | null, entered: null as (() => void) | null }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
let root: string;
let oldRoot: string | undefined;
let realBatch: import('../../../../src/main/features/search/chat-rebuild').ChatRebuildWorker['rebuildBatch'];
function write(cid: string, text: string) {
  const file = path.join(root, 'u1/cloud/chats', `${cid}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ role: 'user', content: text, time: 't' }) + '\n');
}
function hold() {
  let release!: () => void;
  gate.wait = new Promise<void>(r => { release = r; });
  const entered = new Promise<void>(r => { gate.entered = r; });
  return { release, entered };
}
beforeEach(async () => {
  oldRoot = process.env.ORKAS_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-migration-probe-'));
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
  gate.wait = null;
  gate.entered = null;
  (await import('../../../../src/main/features/users')).activateUser('u1');
  const { ChatRebuildWorker } = await import('../../../../src/main/features/search/chat-rebuild');
  const real = ChatRebuildWorker.prototype.rebuildBatch;
  realBatch = real;
  vi.spyOn(ChatRebuildWorker.prototype, 'rebuildBatch').mockImplementation(async function(file) {
    if (file.fileKey === 'c2' && gate.wait) { gate.entered?.(); await gate.wait; }
    return real.call(this, file);
  });
});
afterEach(async () => {
  const search = await import('../../../../src/main/features/search');
  search.__searchTestHooks.cancelChatRepair('u1');
  (await import('../../../../src/main/util/boot_init'))._resetForTests();
  await search.flushAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env.ORKAS_WORKSPACE_ROOT = oldRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function legacySnapshot() {
  const file = path.join(root, 'u1/local/search/chats.idx.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}');
  fs.writeFileSync(`${file}.tmp`, 'interrupted old flush');
  return file;
}

it('keeps the old files on interruption and resumes a large conversation after restart', async () => {
  const messages = Array.from({ length: 70 }, (_, i) => ({ role: 'user', content: `record${i}`, time: 't' }));
  write('c1', 'placeholder');
  fs.writeFileSync(path.join(root, 'u1/cloud/chats/c1.jsonl'), messages.map(m => JSON.stringify(m)).join('\n') + '\n');
  const legacy = legacySnapshot();
  const search = await import('../../../../src/main/features/search');
  const ix = await import('../../../../src/main/features/search/indexer');
  const store = await import('../../../../src/main/features/search/chat_store');
  const controller = new AbortController();
  const { ChatRebuildWorker } = await import('../../../../src/main/features/search/chat-rebuild');
  const spy = vi.spyOn(ChatRebuildWorker.prototype, 'rebuildBatch').mockImplementation(async function(file) {
    const batch = await realBatch.call(this, file); controller.abort(); return batch;
  });
  expect((await ix.reconcileChatsIndex('u1', controller.signal)).complete).toBe(false);
  expect(store.docCount('u1')).toBe(16);
  expect(store.readFileWatermark('u1', 'c1')).toBeUndefined();
  expect(store.readRebuildCursor('u1', 'c1')?.next).toBe(16);
  expect(fs.existsSync(legacy)).toBe(true);
  expect(fs.existsSync(`${legacy}.tmp`)).toBe(true);
  const prefixId = store._allDocsForTests('u1')[0].id;
  spy.mockRestore();
  await search.flushAll();
  vi.resetModules();
  const resumedStore = await import('../../../../src/main/features/search/chat_store');
  const resumedIx = await import('../../../../src/main/features/search/indexer');
  expect((await resumedIx.reconcileChatsIndex('u1')).complete).toBe(true);
  expect(resumedStore._allDocsForTests('u1')[0].id, 'keep the committed prefix, not a fresh rebuild').toBe(prefixId);
  expect(resumedStore.docCount('u1')).toBe(70);
  expect(resumedStore.postingsFor('u1', 'record0')).toHaveLength(1);
  expect(resumedStore.postingsFor('u1', 'record69')).toHaveLength(1);
  expect(fs.existsSync(legacy)).toBe(false);
  expect(fs.existsSync(`${legacy}.tmp`)).toBe(false);
  expect(resumedStore.hasCompletedRebuild('u1')).toBe(true);
});

it('defers new messages without blocking search and catches them up before marking ready', async () => {
  write('c1', 'oldmarker'); write('c2', 'historymarker');
  const legacy = legacySnapshot();
  const search = await import('../../../../src/main/features/search');
  const ix = await import('../../../../src/main/features/search/indexer');
  const store = await import('../../../../src/main/features/search/chat_store');
  const h = hold();
  const migrating = ix.reconcileChatsIndex('u1');
  await h.entered;
  const msg = { role: 'user', content: 'freshmarker', time: 't2' };
  fs.appendFileSync(path.join(root, 'u1/cloud/chats/c1.jsonl'), JSON.stringify(msg) + '\n');
  ix.indexChatMessageDeferred('u1', 'c1', 1, msg);
  try {
    // These promises must settle while the source read is still parked.
    await ix.drainDeferredChatWrites();
    expect(store.postingsFor('u1', 'freshmarker')).toHaveLength(0);
    expect(await search.searchChatsWithStatus('u1', 'freshmarker'))
      .toEqual({ results: [], indexComplete: false, indexBuilding: true });
    expect((await search.searchChatsWithStatus('u1', 'oldmarker')).results).toHaveLength(1);
    expect(fs.existsSync(legacy)).toBe(true);
  } finally { h.release(); }
  expect((await migrating).complete).toBe(false);
  expect(store.hasCompletedRebuild('u1')).toBe(false);
  expect((await ix.reconcileChatsIndex('u1')).complete).toBe(true);
  expect((await search.searchChatsWithStatus('u1', 'freshmarker')).results).toHaveLength(1);
  expect(fs.existsSync(legacy)).toBe(false);
  const live = { role: 'user', content: 'livemarker', time: 't3' };
  fs.appendFileSync(path.join(root, 'u1/cloud/chats/c1.jsonl'), JSON.stringify(live) + '\n');
  ix.indexChatMessageDeferred('u1', 'c1', 2, live);
  expect((await search.searchChatsWithStatus('u1', 'livemarker')).indexComplete).toBe(true);
  expect(store.postingsFor('u1', 'livemarker')).toHaveLength(1);
});

it('defers an append before startup migration even when it targets an unindexed old conversation', async () => {
  write('c1', 'oldmarker'); legacySnapshot();
  const ix = await import('../../../../src/main/features/search/indexer');
  const store = await import('../../../../src/main/features/search/chat_store');
  const msg = { role: 'user', content: 'newmarker', time: 't2' };
  fs.appendFileSync(path.join(root, 'u1/cloud/chats/c1.jsonl'), JSON.stringify(msg) + '\n');
  await ix.indexChatMessage('u1', 'c1', 1, msg);
  expect(store.docCount('u1')).toBe(0);
  expect(ix.hasPendingChatRepair('u1')).toBe(true);
  await ix.reconcileChatsIndex('u1');
  expect(store.docCount('u1')).toBe(2);
});

it('does not rebuild a cold index on the search path and returns coverage to global search', async () => {
  write('c1', 'coldmarker');
  const boot = await import('../../../../src/main/util/boot_init');
  boot.configureBootAdmission({ isRuntimeBusy: () => true });
  const search = await import('../../../../src/main/features/search');
  const store = await import('../../../../src/main/features/search/chat_store');
  const page = await search.searchAll('u1', 'coldmarker', { scope: 'chat' });
  expect(page).toMatchObject({ results: [], chat_index_complete: false });
  expect(store.docCount('u1')).toBe(0);
  expect(search.__searchTestHooks.hasPendingChatRepair('u1')).toBe(true);
});

it('announces a first build and starts its repair from the status check alone', async () => {
  write('c1', 'firstbuildmarker');
  const boot = await import('../../../../src/main/util/boot_init');
  boot.configureBootAdmission({ isRuntimeBusy: () => true });
  const search = await import('../../../../src/main/features/search');
  // Opening search reads status only; it must not wait for a typed query.
  expect(await search.searchIndexStatus('u1')).toEqual({ chat_index_complete: false, chat_index_building: true });
  expect(search.__searchTestHooks.hasPendingChatRepair('u1')).toBe(true);
});

it('keeps a once-built index unannounced after a restart and catches it up from the status check', async () => {
  write('c1', 'keptmarker');
  let search = await import('../../../../src/main/features/search');
  const ix = await import('../../../../src/main/features/search/indexer');
  expect((await ix.reconcileChatsIndex('u1')).complete).toBe(true);
  expect(await search.searchIndexStatus('u1')).toEqual({ chat_index_complete: true, chat_index_building: false });
  await search.flushAll();
  // A conversation arrives while no process trusts the index (a relaunch that
  // skipped the quit work, a crash, a sync): the next start cannot verify it.
  write('c2', 'catchupmarker');
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser('u1');
  const boot = await import('../../../../src/main/util/boot_init');
  boot.configureBootAdmission({ isRuntimeBusy: () => true });
  search = await import('../../../../src/main/features/search');
  expect(await search.searchIndexStatus('u1')).toEqual({ chat_index_complete: false, chat_index_building: false });
  expect(search.__searchTestHooks.hasPendingChatRepair('u1')).toBe(true);
  // The kept index still answers while the catch-up waits for an idle runtime.
  expect((await search.searchChats('u1', 'keptmarker')).map(r => r.cid)).toEqual(['c1']);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 5_000);
  boot.configureBootAdmission({ isRuntimeBusy: () => false });
  await vi.waitFor(async () => expect((await search.searchIndexStatus('u1')).chat_index_complete).toBe(true),
    { timeout: 4_000 });
  expect((await search.searchChats('u1', 'catchupmarker')).map(r => r.cid)).toEqual(['c2']);
});

it('automatically resumes an interrupted startup slice only after the runtime becomes idle', async () => {
  write('c1', 'firstmarker'); write('c2', 'lastmarker'); legacySnapshot();
  const search = await import('../../../../src/main/features/search');
  const store = await import('../../../../src/main/features/search/chat_store');
  const boot = await import('../../../../src/main/util/boot_init');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 5_000);
  let busy = false;
  boot.configureBootAdmission({ isRuntimeBusy: () => busy });
  const controller = new AbortController();
  const { ChatRebuildWorker } = await import('../../../../src/main/features/search/chat-rebuild');
  const spy = vi.spyOn(ChatRebuildWorker.prototype, 'rebuildBatch').mockImplementationOnce(async function(file) {
    const batch = await realBatch.call(this, file); controller.abort(); busy = true; return batch;
  });
  await search.reconcileActive(controller.signal);
  expect(store.hasCompletedRebuild('u1')).toBe(false);
  expect(search.__searchTestHooks.hasPendingChatRepair('u1')).toBe(true);
  await new Promise(r => setTimeout(r, 1_100));
  expect(store.hasCompletedRebuild('u1')).toBe(false);
  busy = false;
  await vi.waitFor(() => expect(store.hasCompletedRebuild('u1')).toBe(true), { timeout: 4_000 });
  expect(store.postingsFor('u1', 'lastmarker')).toHaveLength(1);
  spy.mockRestore();
});

it('rechecks a sync replacement and deletion that arrive while another file is migrating', async () => {
  write('c1', 'obsoleteword'); write('c2', 'deletedword'); legacySnapshot();
  const ix = await import('../../../../src/main/features/search/indexer');
  const search = await import('../../../../src/main/features/search');
  const store = await import('../../../../src/main/features/search/chat_store');
  const h = hold();
  const run = ix.reconcileChatsIndex('u1');
  await h.entered;
  write('c1', 'synchronizedword');
  fs.unlinkSync(path.join(root, 'u1/cloud/chats/c2.jsonl'));
  search.invalidateChatsIndex('u1');
  await ix.dropChatConversation('u1', 'c2');
  h.release();
  expect((await run).complete).toBe(false);
  expect((await ix.reconcileChatsIndex('u1')).complete).toBe(true);
  expect(store.postingsFor('u1', 'obsoleteword')).toHaveLength(0);
  expect(store.postingsFor('u1', 'deletedword')).toHaveLength(0);
  expect(store.postingsFor('u1', 'synchronizedword')).toHaveLength(1);
});

it('preserves old files and retries after a failed batch instead of declaring success', async () => {
  write('c1', 'recoverymarker');
  const legacy = legacySnapshot();
  const search = await import('../../../../src/main/features/search');
  const store = await import('../../../../src/main/features/search/chat_store');
  const { ChatRebuildWorker } = await import('../../../../src/main/features/search/chat-rebuild');
  vi.spyOn(ChatRebuildWorker.prototype, 'rebuildBatch').mockRejectedValueOnce(new Error('injected worker failure'));
  await search.reconcileActive();
  expect(store.hasCompletedRebuild('u1')).toBe(false);
  expect(fs.existsSync(legacy)).toBe(true);
  expect(search.__searchTestHooks.hasPendingChatRepair('u1')).toBe(true);
  await search.reconcileActive();
  expect(store.hasCompletedRebuild('u1')).toBe(true);
  expect(store.postingsFor('u1', 'recoverymarker')).toHaveLength(1);
  expect(fs.existsSync(legacy)).toBe(false);
});

it('schedules local catch-up after sync without requiring a search', async () => {
  write('c1', 'originalword');
  const ix = await import('../../../../src/main/features/search/indexer');
  const search = await import('../../../../src/main/features/search');
  const store = await import('../../../../src/main/features/search/chat_store');
  const boot = await import('../../../../src/main/util/boot_init');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 5_000);
  await ix.reconcileChatsIndex('u1');
  write('c1', 'pulledword');
  search.invalidateChatsIndex('u1');
  expect(ix.isChatsIndexTrusted('u1')).toBe(false);
  await vi.waitFor(() => expect(store.postingsFor('u1', 'pulledword')).toHaveLength(1), { timeout: 4_000 });
  expect(store.postingsFor('u1', 'originalword')).toHaveLength(0);
});

it('does not certify a source replaced after its read but before its final batch settles', async () => {
  write('c1', 'oldsourceword');
  const legacy = legacySnapshot();
  const ix = await import('../../../../src/main/features/search/indexer');
  const store = await import('../../../../src/main/features/search/chat_store');
  const { ChatRebuildWorker } = await import('../../../../src/main/features/search/chat-rebuild');
  vi.spyOn(ChatRebuildWorker.prototype, 'rebuildBatch').mockImplementationOnce(async function(file) {
    const batch = await realBatch.call(this, file);
    // A sync file write can precede the end-of-pass invalidation event.
    write('c1', 'replacementword');
    return batch;
  });
  expect((await ix.reconcileChatsIndex('u1')).complete).toBe(false);
  expect(fs.existsSync(legacy)).toBe(true);
  expect((await ix.reconcileChatsIndex('u1')).complete).toBe(true);
  expect(store.postingsFor('u1', 'oldsourceword')).toHaveLength(0);
  expect(store.postingsFor('u1', 'replacementword')).toHaveLength(1);
});

it('defers cleanup while busy, preserves search trust and resumes after a clean restart', async () => {
  const { default: Database } = await import('better-sqlite3');
  const ix = await import('../../../../src/main/features/search/indexer');
  const search = await import('../../../../src/main/features/search');
  const store = await import('../../../../src/main/features/search/chat_store');
  const boot = await import('../../../../src/main/util/boot_init');
  let busy = true;
  boot.configureBootAdmission({ isRuntimeBusy: () => busy });
  write('keep', 'sharedmarker');
  write('remove', 'sharedmarker orphanmarker');
  await ix.reconcileChatsIndex('u1');
  fs.unlinkSync(path.join(root, 'u1/cloud/chats/remove.jsonl'));
  await ix.dropChatConversation('u1', 'remove');
  const db = new Database(store.chatStorePath('u1'));
  const terms = () => db.prepare('SELECT term FROM chat_terms ORDER BY term').pluck().all();
  try {
    expect(terms()).toEqual(['orphanmarker', 'sharedmarker']);
    const before = await search.searchChatsWithStatus('u1', 'sharedmarker');
    expect(before.indexComplete).toBe(true);
    expect(before.results.map(row => row.cid)).toEqual(['keep']);
    await search.flushAll();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await search.reconcileActive();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(terms()).toEqual(['orphanmarker', 'sharedmarker']);
    busy = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(terms()).toEqual(['sharedmarker']), { timeout: 5000 });
    expect(await search.searchChatsWithStatus('u1', 'sharedmarker')).toEqual(before);
  } finally { db.close(); }
});

it('yields between cleanup batches to a live search and an append that reuses a retired term', async () => {
  const { default: Database } = await import('better-sqlite3');
  const ix = await import('../../../../src/main/features/search/indexer');
  const store = await import('../../../../src/main/features/search/chat_store');
  const { ChatRebuildWorker } = await import('../../../../src/main/features/search/chat-rebuild');
  write('keep', 'liveword');
  write('gone', Array.from({ length: 3000 }, (_, i) => 'word' + i).join(' '));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await ix.reconcileChatsIndex('u1');
  fs.unlinkSync(path.join(root, 'u1/cloud/chats/gone.jsonl'));
  await ix.dropChatConversation('u1', 'gone');
  const db = new Database(store.chatStorePath('u1'));
  const count = () => db.prepare('SELECT COUNT(*) FROM chat_terms').pluck().get() as number;
  const real = ChatRebuildWorker.prototype.maintain;
  let finish: () => void;
  let ready: () => void;
  const admitted = new Promise<void>(resolve => { ready = resolve; });
  vi.spyOn(ChatRebuildWorker.prototype, 'maintain').mockImplementationOnce(async function() {
    const more = await real.call(this);
    finish = ix.beginChatSearch();
    ready();
    return more;
  });
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    await admitted;
    const partial = count();
    expect(partial).toBeGreaterThan(1);
    expect(partial).toBeLessThan(3001);
    write('new', 'word2999');
    await ix.indexChatMessage('u1', 'new', 0, { role: 'user', content: 'word2999', time: 't' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count()).toBe(partial);
    finish();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(count()).toBe(2), { timeout: 5000 });
    expect(store.postingsFor('u1', 'word2999')).toHaveLength(1);
    expect(ix.isChatsIndexTrusted('u1')).toBe(true);
  } finally { db.close(); }
});
