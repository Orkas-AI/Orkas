import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Pass-through by default. One case needs to hold a single `stat` so two
// deferred upserts would reach the index out of order; the namespace of a
// built-in cannot be spied, so the seam lives here.
const statHook = vi.hoisted(() => ({ holdNextChatStat: false, holdNextCatalogStat: false, holdMs: 40, appendClose: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = (async (target: unknown, ...rest: unknown[]) => {
    if (statHook.holdNextCatalogStat && String(target).endsWith(`${path.sep}cloud${path.sep}chats`)) {
      statHook.holdNextCatalogStat = false;
      await new Promise((resolve) => setTimeout(resolve, statHook.holdMs));
    }
    if (statHook.holdNextChatStat && String(target).endsWith('c1.jsonl')) {
      statHook.holdNextChatStat = false;
      await new Promise((resolve) => setTimeout(resolve, statHook.holdMs));
    }
    return (actual.stat as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof actual.stat;
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    if (args[1] === 'a' && statHook.appendClose) {
      const close = handle.close.bind(handle);
      const afterClose = statHook.appendClose;
      statHook.appendClose = undefined;
      handle.close = async () => { await close(); afterClose(); };
    }
    return handle;
  };
  return { ...actual, default: { ...actual, stat, open }, stat, open };
});

const searchDiagnosticLog = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => searchDiagnosticLog }));

// indexer.ts pulls path constants from paths.ts at module load. Each test sets
// ORKAS_WORKSPACE_ROOT before resetting the module graph so a fresh tmp WS
// is in effect. Flush the previous indexer before resetting its module graph;
// resetModules alone does not cancel its delayed writes.

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  searchDiagnosticLog.info.mockClear(); searchDiagnosticLog.warn.mockClear();
  statHook.holdNextCatalogStat = false;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-indexer-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await (await loadIndexer()).flushAll();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadIndexer() {
  return import('../../../../src/main/features/search/indexer');
}

it('keeps both app execution lifetimes out of live indexing while ordinary app-named conversations remain searchable', async () => {
  const ix = await loadIndexer();
  await ix.reconcileChatsIndex(TEST_UID);
  const storage = await import('../../../../src/main/storage');
  const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
  const cids = ['app_notes', ...['once', 'retain'].map(mode => `app_${'a'.repeat(64)}_${mode}_${'b'.repeat(32)}`)];
  const sources: string[] = [];
  for (const cid of cids) {
    const file = conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = await storage.appendJsonlAtomic(file, { role: 'user', content: 'appindexmarker', time: 't' }, true);
    sources.push(file);
    ix.indexChatMessageDeferred(TEST_UID, cid, row.msgIndex, row.source!);
  }
  await ix.drainDeferredChatWrites(TEST_UID);
  expect((await loadChatStore()).indexedConversationIds(TEST_UID)).toEqual(new Set(['app_notes']));
  expect((await (await import('../../../../src/main/features/search')).searchChats(TEST_UID, 'appindexmarker')).map(row => row.cid))
    .toEqual(['app_notes']);
  for (const file of sources) expect(fs.readFileSync(file, 'utf8')).toContain('appindexmarker');
});

// The chat index moved from a JSON snapshot to `chat_store`; these read the
// same facts the cases used to read off `entry.idx`.
async function loadChatStore() {
  return import('../../../../src/main/features/search/chat_store');
}
async function chatDocIds(uid = 'u1'): Promise<string[]> {
  return (await loadChatStore())._allDocsForTests(uid).map((d) => d.docId);
}
async function chatDoc(uid: string, cid: string, msgIndex: number) {
  return (await loadChatStore())._allDocsForTests(uid)
    .find((d) => d.cid === cid && d.msgIndex === msgIndex);
}
async function chatTermIsIndexed(uid: string, term: string): Promise<boolean> {
  return (await loadChatStore()).postingsFor(uid, term).length > 0;
}

function writeContext(rel: string, body: string): void {
  const full = path.join(tmpDir, TEST_UID, 'cloud', 'contexts', rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

function writeChat(uid: string, cid: string, messages: unknown[]): void {
  const dir = path.join(tmpDir, uid, 'cloud', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${cid}.jsonl`);
  fs.writeFileSync(file, messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
}

function appendChat(uid: string, cid: string, message: unknown): void {
  const file = path.join(tmpDir, uid, 'cloud', 'chats', `${cid}.jsonl`);
  fs.appendFileSync(file, JSON.stringify(message) + '\n');
}

it.each(['finalized', 'replaced', 'missing'] as const)(
  'indexes the latest message when Windows closes its writer (%s)',
  async outcome => {
    const ix = await loadIndexer();
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const cid = 'closing-receipt';
    const file = conversationMessageFile(TEST_UID, cid);
    const text = 'closingstampmark';
    const replacement = 'differentmsgmark';
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    statHook.appendClose = () => {
      if (outcome === 'finalized') fs.utimesSync(file, 1600000000, 1600000000);
      if (outcome === 'missing') fs.unlinkSync(file);
      if (outcome === 'replaced') {
        const bytes = fs.readFileSync(file, 'utf8');
        const edited = bytes.replace(text, replacement);
        expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(bytes));
        fs.writeFileSync(file + '.new', edited);
        fs.renameSync(file + '.new', file);
      }
    };
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const result = await appendJsonlAtomic(file, { role: 'assistant', content: text }, true).finally(() => {
      Object.defineProperty(process, 'platform', platform);
      statHook.appendClose = undefined;
    });

    expect(result.msgIndex).toBe(0);
    expect(result.source).toBeDefined();
    await ix.indexChatMessage(TEST_UID, cid, result.msgIndex, result.source!);
    if (outcome === 'finalized') {
      expect(await chatTermIsIndexed(TEST_UID, text)).toBe(true);
      expect(await chatDoc(TEST_UID, cid, 0)).toBeDefined();
    } else {
      expect(await chatDocIds()).toEqual([]);
      await ix.reconcileChatsIndex(TEST_UID);
      expect(await chatTermIsIndexed(TEST_UID, text)).toBe(false);
      expect(await chatTermIsIndexed(TEST_UID, replacement)).toBe(outcome === 'replaced');
    }
  },
);

describe('search/indexer › reconcileContextsIndex', () => {
  it('returns silently when CONTEXTS_DIR is missing', async () => {
    const ix = await loadIndexer();
    await expect(ix.reconcileContextsIndex()).resolves.toEqual({ scanned: 0, updated: 0, deleted: 0 });
  });

  it('indexes files by relPath (directory + filename), not body content', async () => {
    writeContext('notes.md', '# Hello World\n\nSome body text with keyword foobar.');
    writeContext('sub/recipe.md', '# Second\n\nmore content');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();

    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    expect(Object.keys(entry.idx.files).sort()).toEqual(['notes.md', 'sub/recipe.md']);
    // title is basename — no body read, no first-heading lookup
    expect(entry.idx.docs['notes.md']?.title).toBe('notes.md');
    expect(entry.idx.docs['sub/recipe.md']?.title).toBe('recipe.md');
    // path tokens are indexed (directory + filename stem)
    expect(entry.idx.postings['notes']).toBeDefined();
    expect(entry.idx.postings['sub']).toBeDefined();
    expect(entry.idx.postings['recipe']).toBeDefined();
    // body tokens are NOT indexed
    expect(entry.idx.postings['foobar']).toBeUndefined();
    expect(entry.idx.postings['hello']).toBeUndefined();
  });

  it('includes non-markdown files (pdf/docx/images) by filename', async () => {
    writeContext('annual-report.pdf', 'BINARY');
    writeContext('slides/q4.docx', 'BINARY');
    writeContext('photo.jpg', 'BINARY');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();
    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    expect(Object.keys(entry.idx.files).sort()).toEqual(['annual-report.pdf', 'photo.jpg', 'slides/q4.docx']);
    expect(entry.idx.postings['annual']).toBeDefined();
    expect(entry.idx.postings['report']).toBeDefined();
    expect(entry.idx.postings['slides']).toBeDefined();
    expect(entry.idx.postings['photo']).toBeDefined();
  });

  it('drops docs whose source file disappeared', async () => {
    writeContext('a.md', '# A\nbody alpha');
    writeContext('b.md', '# B\nbody beta');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();
    fs.rmSync(path.join(tmpDir, TEST_UID, 'cloud', 'contexts', 'b.md'));
    await ix.reconcileContextsIndex();
    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    expect(entry.idx.files['b.md']).toBeUndefined();
    expect(entry.idx.docs['b.md']).toBeUndefined();
  });

  it('skips files whose mtime+size matches a prior run', async () => {
    writeContext('a.md', '# A\nunchanged');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();
    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    const firstTokens = Object.keys(entry.idx.postings).length;
    // Second reconcile shouldn't duplicate postings
    await ix.reconcileContextsIndex();
    const secondTokens = Object.keys(entry.idx.postings).length;
    expect(secondTokens).toBe(firstTokens);
    // posting list for any token should still only have one entry for this doc
    for (const list of Object.values(entry.idx.postings)) {
      expect(list.filter((e) => e[0] === 'a.md').length).toBeLessThanOrEqual(1);
    }
  });

  it('ignores dotfiles and _INDEX.md', async () => {
    writeContext('_INDEX.md', '# index');
    writeContext('.hidden.md', '# hidden');
    writeContext('visible.md', '# visible');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();
    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    expect(Object.keys(entry.idx.files)).toEqual(['visible.md']);
  });

  it('does not delete context docs from a cancelled partial scan', async () => {
    writeContext('a.md', '# A');
    writeContext('b.md', '# B');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();
    fs.rmSync(path.join(tmpDir, TEST_UID, 'cloud', 'contexts', 'b.md'));
    const controller = new AbortController();
    controller.abort();

    const result = await ix.reconcileContextsIndex(TEST_UID, controller.signal);
    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    expect(result.cancelled).toBe(true);
    expect(entry.idx.docs['b.md']).toBeDefined();
  });
});

describe('search/indexer › reconcileChatsIndex', () => {
  it('returns silently when user has no chats dir', async () => {
    const ix = await loadIndexer();
    await expect(ix.reconcileChatsIndex('u1')).resolves.toEqual({ scanned: 0, updated: 0, deleted: 0, complete: true });
  });

  it('indexes each jsonl message as a separate doc', async () => {
    writeChat('u1', 'c1', [
      { role: 'user', content: 'tell me about foobar', time: 't1' },
      { role: 'assistant', content: 'foobar is great', time: 't2' },
    ]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    expect((await chatDocIds()).sort()).toEqual(['chat:c1:0', 'chat:c1:1']);
    expect((await loadChatStore()).postingsFor('u1', 'foobar')).toHaveLength(2);  // two docs
  });

  it('does not reindex tombstoned root or project files after a restart', async () => {
    const projectDir = path.join(tmpDir, TEST_UID, 'cloud', 'projects', 'p1');
    fs.mkdirSync(path.join(projectDir, 'chats'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify({ project_id: 'p1', name: 'Project' }));
    for (const [root, cid] of [[path.join(tmpDir, TEST_UID, 'cloud', 'chats'), 'removed-root'],
      [path.join(projectDir, 'chats'), 'removed-project']] as const) {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, `${cid}.jsonl`), JSON.stringify({ role: 'user', content: 'deletedpayload', time: 't' }) + '\n');
      fs.writeFileSync(path.join(root, '_index.json'), JSON.stringify([
        { conversation_id: cid, title: 'Removed', deleted_at: '2026-10-29T00:00:00Z' },
      ]));
    }
    writeChat(TEST_UID, 'legacy', [{ role: 'user', content: 'retainedpayload', time: 't' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex(TEST_UID);
    expect(await chatDocIds()).toEqual(['chat:legacy:0']);
    expect(await chatTermIsIndexed(TEST_UID, 'deletedpayload')).toBe(false);
    expect(await chatTermIsIndexed(TEST_UID, 'retainedpayload')).toBe(true);
  });

  it('does not migrate legacy global transcripts whose owning project is unavailable', async () => {
    const dir = path.join(tmpDir, TEST_UID, 'cloud', 'projects', 'old-project', 'chats');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '_index.json'), JSON.stringify([
      { conversation_id: 'orphan', project_id: 'old-project', title: 'Old project history' },
    ]));
    writeChat(TEST_UID, 'orphan', [{ role: 'user', content: 'orphanprojectpayload', time: 't' }]);
    writeChat(TEST_UID, 'legacy', [{ role: 'user', content: 'retainedpayload', time: 't' }]);
    await (await loadIndexer()).reconcileChatsIndex(TEST_UID);
    expect(await chatDocIds()).toEqual(['chat:legacy:0']);
    expect(await chatTermIsIndexed(TEST_UID, 'orphanprojectpayload')).toBe(false);
  });

  it('revalidates a persisted source stamp from before lifecycle eligibility was enforced', async () => {
    writeChat(TEST_UID, 'legacy', [{ role: 'user', content: 'retainedpayload', time: 't' }]);
    let ix = await loadIndexer();
    await ix.reconcileChatsIndex(TEST_UID);
    await ix.flushAll();
    const store = await loadChatStore();
    const current = store.readSourceStamp(TEST_UID)!;
    store.writeSourceStamp(TEST_UID, current.replace(/^v\d+\|/, 'v1|'));
    store.closeAllChatStores();
    vi.resetModules();
    ix = await loadIndexer();
    expect(await ix.isChatsIndexCurrent(TEST_UID)).toBe(false);
    await ix.reconcileChatsIndex(TEST_UID);
    expect(await ix.isChatsIndexCurrent(TEST_UID)).toBe(true);
    expect(await chatDocIds()).toEqual(['chat:legacy:0']);
  });

  it('uses the compact conversation catalog to validate a reconciled snapshot', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'catalog marker', time: 't' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');

    expect(await ix.isChatsIndexCurrent('u1')).toBe(true);

    // Normal app writes and sync pulls update the aggregate index. That
    // lightweight change must make the query path choose a full reconcile.
    fs.writeFileSync(path.join(tmpDir, 'u1', 'cloud', 'chats', '_index.json'), JSON.stringify([
      { conversation_id: 'c1', title: 'renamed by sync' },
    ]));
    expect(await ix.isChatsIndexCurrent('u1')).toBe(false);
  });

  it('skips messages with empty or non-string content', async () => {
    writeChat('u1', 'c1', [
      { role: 'user', content: '', time: 't1' },
      { role: 'system', content: 42, time: 't2' },
      { role: 'user', content: 'real text here', time: 't3' },
    ]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    expect(await chatDocIds()).toEqual(['chat:c1:2']);
  });

  it('does not let an in-flight coverage check re-trust a concurrently invalidated index', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'catalogmarker', time: 't' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    statHook.holdNextCatalogStat = true;
    const coverage = ix.isChatsIndexCurrent('u1');
    // Sync can invalidate an existing JSONL without changing the chat-root
    // stat. An old pending catalog read must not undo that explicit signal.
    ix.invalidateChatsIndex('u1');
    expect(await coverage).toBe(false);
    expect(ix.isChatsIndexTrusted('u1')).toBe(false);
  });

  it('does not delete chat docs from a cancelled partial scan', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'one', time: 't' }]);
    writeChat('u1', 'c2', [{ role: 'user', content: 'two', time: 't' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    fs.rmSync(path.join(tmpDir, 'u1', 'cloud', 'chats', 'c2.jsonl'));
    const controller = new AbortController();
    controller.abort();

    const result = await ix.reconcileChatsIndex('u1', controller.signal);
    expect(result.cancelled).toBe(true);
    expect(await chatDocIds()).toContain('chat:c2:0');
  });
});

// A conversation is only searchable if every message in it was read at least
// once. The incremental writer sees one message but records the whole file's
// mtime+size, which is also the only thing `reconcileChatsIndex` looks at to
// decide "already indexed" — so a file the reconciler never finished can be
// certified complete by the next message the user sends, and the rest of that
// conversation stops being searchable with no error anywhere. Observed in the
// field as a 260-message conversation with only its last 16 messages indexed.
describe('search/indexer › chat index completeness across incremental appends', () => {
  it('keeps history the index never read reachable after a later message arrives', async () => {
    // History exists on disk but no reconcile ever covered this file.
    writeChat('u1', 'c1', [
      { from: 'user', ts: 't1', text: 'quokka research notes' },
      { from: 'commander', ts: 't2', text: 'quokka habitat summary' },
    ]);
    const ix = await loadIndexer();

    // The user sends one more message; only the hot path sees it.
    appendChat('u1', 'c1', { from: 'user', ts: 't3', text: 'unrelated followup' });
    await ix.indexChatMessage('u1', 'c1', 2, { from: 'user', ts: 't3', text: 'unrelated followup' });
    await ix.reconcileChatsIndex('u1');

    const s = await import('../../../../src/main/features/search/index');
    const hits = await s.searchChats('u1', 'quokka');
    expect(hits.map((hit) => hit.msg_index).sort()).toEqual([0, 1]);
  });

  it('leaves a contiguous append certified so reconcile does not re-read the file', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'first message' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');

    appendChat('u1', 'c1', { from: 'commander', ts: 't2', text: 'second message' });
    await ix.indexChatMessage('u1', 'c1', 1, { from: 'commander', ts: 't2', text: 'second message' });

    // Re-tokenizing a multi-megabyte conversation on every search is exactly
    // what the incremental writer exists to avoid; the fix must not cost that.
    await expect(ix.reconcileChatsIndex('u1')).resolves.toMatchObject({ updated: 0 });
  });

  it('hands the file back to the reconciler when an append skips a position', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'first message' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');

    // Message 1 never reached the index (failed write, crash, foreign writer);
    // message 2 must not certify the file over that hole.
    appendChat('u1', 'c1', { from: 'commander', ts: 't2', text: 'lost porcupine message' });
    appendChat('u1', 'c1', { from: 'user', ts: 't3', text: 'later message' });
    await ix.indexChatMessage('u1', 'c1', 2, { from: 'user', ts: 't3', text: 'later message' });

    expect(await ix.isChatsIndexCurrent('u1')).toBe(false);
    await expect(ix.reconcileChatsIndex('u1')).resolves.toMatchObject({ updated: 1 });
    const s = await import('../../../../src/main/features/search/index');
    expect(await s.searchChats('u1', 'porcupine')).toHaveLength(1);
  });
});

describe('search/indexer › indexChatMessage (hot path)', () => {
  it('adds a doc for the appended message without re-reading the jsonl', async () => {
    writeChat('u1', 'c1', [{ role: 'user', content: 'existing', time: 't1' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');

    // Append index 1 directly — simulates the chats.appendMessage hook
    await ix.indexChatMessage('u1', 'c1', 1, {
      role: 'assistant',
      content: 'fresh keyword',
      time: 't2',
    });
    expect(await chatDocIds()).toContain('chat:c1:1');
    expect(await chatTermIsIndexed('u1', 'fresh')).toBe(true);
  });

  it('is a no-op for empty content', async () => {
    const ix = await loadIndexer();
    await ix.indexChatMessage('u1', 'c1', 0, { role: 'user', content: '', time: 't' });
    expect(await chatDocIds()).toEqual([]);
  });
});

describe('search/indexer › indexChatMessageDeferred', () => {
  // A message append is what paints the sender's own chat bubble, so the
  // index must not sit in front of it: loading a large snapshot measured
  // ~950ms on a real profile. The write still has to happen, in order, and
  // still has to be visible to whoever reads next.
  it('hands the caller back before the upsert lands, then applies it on drain', async () => {
    const ix = await loadIndexer();

    ix.indexChatMessageDeferred('u1', 'c1', 0, { role: 'user', content: 'deferred keyword', time: 't1' });
    // Synchronous return: nothing is in the index yet.
    expect(await chatDocIds()).toEqual([]);

    await ix.drainDeferredChatWrites();
    expect(await chatDocIds()).toEqual(['chat:c1:0']);
    expect(await chatTermIsIndexed('u1', 'deferred')).toBe(true);
  });

  it('keeps appends contiguous so the file is not handed back to the reconciler', async () => {
    // Each upsert stats the file before taking the index lock, so writes
    // started together can reach the index out of order. A gap in the
    // watermark drops the file's entry and forces a whole-history re-read.
    writeChat('u1', 'c1', [
      { role: 'user', content: 'first', time: 't1' },
      { role: 'assistant', content: 'second', time: 't2' },
      { role: 'user', content: 'third', time: 't3' },
    ]);
    const ix = await loadIndexer();

    // Hold the first upsert's stat so a later one would overtake it unless the
    // deferred writes are chained. Without the delay both orders look alike
    // and the case cannot fail.
    statHook.holdNextChatStat = true;

    for (const [i, content] of ['first', 'second', 'third'].entries()) {
      ix.indexChatMessageDeferred('u1', 'c1', i, { role: 'user', content, time: `t${i}` });
    }
    await ix.drainDeferredChatWrites();
    expect(statHook.holdNextChatStat, 'the stat delay must have been exercised').toBe(false);

    const store = await loadChatStore();
    const watermark = store.readFileWatermark('u1', 'c1');
    expect(watermark, 'a released file means the writes landed out of order').toBeDefined();
    expect(watermark!.next).toBe(3);
    for (const term of ['first', 'second', 'third']) {
      expect(await chatTermIsIndexed('u1', term), `${term} must be indexed`).toBe(true);
    }
  });

  it('lets a search see a message whose index write has not run yet', async () => {
    // Deferring the write only moves the cost; it must not make a just-sent
    // message unsearchable. The reader settles the chain before it looks.
    writeChat('u1', 'c1', [{ role: 'user', content: 'pangolin sighting', time: 't1' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');

    // Park the upsert so it is provably still pending when the search starts;
    // otherwise the write would land first and the case could not fail.
    statHook.holdNextChatStat = true;
    statHook.holdMs = 400;
    appendChat('u1', 'c1', { role: 'assistant', content: 'quokka reply', time: 't2' });
    ix.indexChatMessageDeferred('u1', 'c1', 1, { role: 'assistant', content: 'quokka reply', time: 't2' });
    const search = await import('../../../../src/main/features/search/index');
    const results = await search.searchChats('u1', 'quokka');
    statHook.holdMs = 40;
    expect(statHook.holdNextChatStat, 'the upsert must have been parked').toBe(false);
    expect(results.length, 'the reader must drain pending index writes').toBeGreaterThan(0);
    expect(results[0].snippet).toContain('quokka');
  });

  it('drains to completion even when an upsert fails', async () => {
    const ix = await loadIndexer();
    // A failed worker command must not poison the per-account queue.
    const { ChatRebuildWorker } = await import('../../../../src/main/features/search/chat-rebuild');
    const realUpsert = ChatRebuildWorker.prototype.indexMessage;
    let failed = false;
    vi.spyOn(ChatRebuildWorker.prototype, 'indexMessage').mockImplementation(function(message) {
      if (!failed) { failed = true; return Promise.reject(new Error('injected storage failure')); }
      return realUpsert.call(this, message);
    });

    ix.indexChatMessageDeferred('u1', 'c1', 0, { role: 'user', content: 'alpha', time: 't1' });
    ix.indexChatMessageDeferred('u1', 'c1', 1, { role: 'user', content: 'beta', time: 't2' });
    await expect(ix.drainDeferredChatWrites()).resolves.toBeUndefined();

    expect(failed, 'the first upsert must have failed').toBe(true);
    expect(await chatTermIsIndexed('u1', 'beta'),
      'a failed neighbour must not strand later appends').toBe(true);
  });
});

// Persistence shape changed during the bus refactor: legacy `<cid>.jsonl`
// stored `{ role, content, time }`; current group-chat jsonl stores
// `{ id, ts, from, to, mentions, text, ... }` (GroupMessage). The chat
// indexer must read both — without the fallback, every post-refactor
// conversation gets `_msgText() === ''` and is silently skipped, surfacing
// to the user as "conversation messages can't be searched". This describe
// pins both shapes so the fallback in `_msgText` / `_msgRole` / `_msgTime`
// can't regress unnoticed.
describe('search/indexer › chat message shapes (legacy + group-chat)', () => {
  it('reconcileChatsIndex indexes group-chat shape (`{from, ts, text, ...}`)', async () => {
    writeChat('u1', 'c1', [
      { id: 'm0', ts: '2026-01-01T00:00:00Z', from: 'user',      to: ['commander'], mentions: [], text: 'pangolin sighting' },
      { id: 'm1', ts: '2026-01-01T00:00:01Z', from: 'commander', to: ['user'],      text: 'noted' },
    ]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    // Both messages indexed — `from` becomes role, `ts` becomes time, `text` is the body.
    expect(await chatDoc('u1', 'c1', 0)).toMatchObject({ role: 'user', time: '2026-01-01T00:00:00Z' });
    expect(await chatDoc('u1', 'c1', 1)).toMatchObject({ role: 'commander', time: '2026-01-01T00:00:01Z' });
    // Body tokens reachable via the postings list.
    expect(await chatTermIsIndexed('u1', 'pangolin')).toBe(true);
    expect(await chatTermIsIndexed('u1', 'noted')).toBe(true);
  });

  it('indexChatMessage hot-path accepts group-chat shape', async () => {
    const ix = await loadIndexer();
    await ix.indexChatMessage('u1', 'c1', 0, {
      from: 'user', ts: 't', text: 'fresh group message',
    } as any);
    expect(await chatDoc('u1', 'c1', 0)).toMatchObject({ role: 'user', time: 't' });
    expect(await chatTermIsIndexed('u1', 'fresh')).toBe(true);
  });

  it('legacy shape still works (regression guard for `{role, content, time}`)', async () => {
    // Old conversations written before the bus refactor stay searchable.
    writeChat('u1', 'c2', [
      { role: 'user',      content: 'legacy alpha', time: 't1' },
      { role: 'assistant', content: 'legacy beta',  time: 't2' },
    ]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    expect(await chatDoc('u1', 'c2', 0)).toMatchObject({ role: 'user', time: 't1' });
    expect(await chatTermIsIndexed('u1', 'legacy')).toBe(true);
  });
});

describe('search/indexer › a leftover JSON snapshot cannot suppress the store', () => {
  it('ignores chats.idx.json claiming the file is indexed and rebuilds from jsonl', async () => {
    // Every existing profile still has the retired snapshot on disk, and some
    // of them claim a conversation was indexed while holding no documents for
    // it (the old `_msgText` returned '' for group-chat shape). Whatever that
    // file says, the store decides what is indexed — otherwise the migration
    // would inherit exactly the gaps it is meant to repair.
    writeChat('u1', 'cstale', [
      { id: 'm0', ts: 't', from: 'user', to: ['commander'], text: 'searchable token zebrafish' },
    ]);
    const paths = await import('../../../../src/main/paths');
    const idxPath = paths.userChatsIndexPath('u1');
    fs.mkdirSync(path.dirname(idxPath), { recursive: true });
    fs.writeFileSync(idxPath, JSON.stringify({
      version: 3, kind: 'chat',
      files: { cstale: { mtime: 0, size: 0, next: 1 } },  // claims indexed
      docs: {}, postings: {},                              // but holds nothing
    }));

    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');

    expect(await chatDocIds()).toEqual(['chat:cstale:0']);
    expect(await chatTermIsIndexed('u1', 'zebrafish')).toBe(true);
  });
});

describe('search/indexer › dropChatConversation', () => {
  it('removes every doc under the conversation id', async () => {
    writeChat('u1', 'c1', [
      { role: 'user', content: 'alpha', time: 't1' },
      { role: 'assistant', content: 'beta', time: 't2' },
    ]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    await ix.dropChatConversation('u1', 'c1');
    const store = await loadChatStore();
    expect(store.readFileWatermark('u1', 'c1')).toBeUndefined();
    expect(await chatDocIds()).toEqual([]);
  });
});

describe('search/indexer › upsertContext / dropContext', () => {
  it('upsert indexes path tokens, not body tokens', async () => {
    writeContext('notes/squirrel.md', '# A\nkeyword unrelatedbodyword');
    const ix = await loadIndexer();
    ix.upsertContext(TEST_UID, 'notes/squirrel.md');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    expect(entry.idx.files['notes/squirrel.md']).toBeDefined();
    expect(entry.idx.postings['squirrel']).toBeDefined();
    expect(entry.idx.postings['notes']).toBeDefined();
    expect(entry.idx.postings['unrelatedbodyword']).toBeUndefined();
  });

  it('drop removes the doc', async () => {
    writeContext('a.md', '# A\nsome body');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();
    ix.dropContext(TEST_UID, 'a.md');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const paths = await import('../../../../src/main/paths');
    const entry = await ix.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    expect(entry.idx.files['a.md']).toBeUndefined();
  });
});

// 锁住 `9529d52c` 改的 spec:技能编辑 / 智能体编辑会话**不**进 search 索引。
// 之前老版本有 reconcileSkillChatsIndex / reconcileAgentChatsIndex 会按 skill_id
// 建索引,现在被剔除——search 只索引 contexts + 主对话 + agent/skill 本体规格。
// 下次如有人把这两条索引函数复活,或者新人改 reconcileAll 时不小心把 skill_chats
// 加回扫描列表,这里负责拦截。
describe('search/indexer › skill / agent edit chats are out of search scope', () => {
  it('does not expose `reconcileSkillChatsIndex` / `reconcileAgentChatsIndex`', async () => {
    const ix = await loadIndexer();
    expect((ix as Record<string, unknown>).reconcileSkillChatsIndex).toBeUndefined();
    expect((ix as Record<string, unknown>).reconcileAgentChatsIndex).toBeUndefined();
    expect((ix as Record<string, unknown>).indexSkillChatMessage).toBeUndefined();
    expect((ix as Record<string, unknown>).indexAgentChatMessage).toBeUndefined();
  });
});

describe('search/indexer › flushAll', () => {
  it('persists dirty indexes to disk', async () => {
    writeContext('a.md', '# A\nbody');
    const ix = await loadIndexer();
    await ix.reconcileContextsIndex();
    await ix.flushAll();
    const paths = await import('../../../../src/main/paths');
    const idxPath = paths.userContextsIndexPath(TEST_UID);
    expect(fs.existsSync(idxPath)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    expect(raw.kind).toBe('context');
    expect(raw.files['a.md']).toBeDefined();
  });
});

describe('partial chat index deletion', () => {
  it.each(['direct', 'reconcile'] as const)('removes all stale hits after a watermark gap and %s deletion', async (mode) => {
    writeChat('u1', 'removed', [{ from: 'user', text: 'initial message' }]);
    writeChat('u1', 'retained', [{ from: 'user', text: 'retained quokka' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    appendChat('u1', 'removed', { from: 'user', text: 'unobserved row' });
    const latest = { from: 'user', text: 'deleted quokka' };
    appendChat('u1', 'removed', latest);
    await ix.indexChatMessage('u1', 'removed', 2, latest);
    fs.unlinkSync(path.join(tmpDir, 'u1', 'cloud', 'chats', 'removed.jsonl'));
    if (mode === 'direct') {
      await ix.dropChatConversation('u1', 'removed');
      const paths = await import('../../../../src/main/paths');
      const { idx } = await ix.getEntry(paths.userChatsIndexPath('u1'), 'chat');
      expect(Object.values(idx.docs).some(doc => doc.fileKey === 'removed')).toBe(false);
    }
    await ix.reconcileChatsIndex('u1');
    const search = await import('../../../../src/main/features/search/index');
    expect((await search.searchChats('u1', 'quokka')).map(hit => hit.cid)).toEqual(['retained']);
    const paths = await import('../../../../src/main/paths');
    const { idx } = await ix.getEntry(paths.userChatsIndexPath('u1'), 'chat');
    expect(Object.values(idx.docs).some(doc => doc.fileKey === 'removed')).toBe(false);
  });
});

// Scenario: the user searches after restarting the app. Ordinary use moves the
// conversation catalog (activity bumps rewrite _index.json) while the process
// keeps a verified index current through incremental writes. A clean quit must
// carry that trust into the next start instead of showing "still preparing"
// until an idle full repair runs. Anything the quitting process could not
// vouch for must still send the next start down the repair path.
describe('search/indexer › chat index trust across a clean restart', () => {
  const catalog = () => path.join(tmpDir, 'u1', 'cloud', 'chats', '_index.json');
  const moveCatalog = (title: string) => {
    fs.writeFileSync(catalog(), JSON.stringify([{ conversation_id: 'c1', title }]));
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(catalog(), later, later);
  };
  async function restart() {
    await (await loadIndexer()).flushAll();
    vi.resetModules();
    return loadIndexer();
  }

  it('trusts the index on the next start after normal writes and a clean quit', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'first message' }]);
    let ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    expect(await ix.isChatsIndexCurrent('u1')).toBe(true);

    const reply = { from: 'commander', ts: 't2', text: 'wombat migration plan' };
    appendChat('u1', 'c1', reply);
    await ix.indexChatMessage('u1', 'c1', 1, reply);
    moveCatalog('activity bumped');
    expect(ix.isChatsIndexTrusted('u1')).toBe(true);

    ix = await restart();
    expect(ix.isChatsIndexTrusted('u1')).toBe(false);
    expect(await ix.isChatsIndexCurrent('u1')).toBe(true);
    const search = await import('../../../../src/main/features/search/index');
    const page = await search.searchChatsWithStatus('u1', 'wombat');
    expect(page.indexComplete).toBe(true);
    expect(page.results.map((hit) => hit.msg_index)).toEqual([1]);
  });

  it('keeps an index the quitting process no longer trusted on the repair path', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'first message' }]);
    let ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    // Message 1 never reached the index, so message 2 cannot certify the file.
    appendChat('u1', 'c1', { from: 'commander', ts: 't2', text: 'lost porcupine message' });
    appendChat('u1', 'c1', { from: 'user', ts: 't3', text: 'later message' });
    await ix.indexChatMessage('u1', 'c1', 2, { from: 'user', ts: 't3', text: 'later message' });
    moveCatalog('activity bumped');
    expect(ix.isChatsIndexTrusted('u1')).toBe(false);

    ix = await restart();
    expect(await ix.isChatsIndexCurrent('u1')).toBe(false);
    await expect(ix.reconcileChatsIndex('u1')).resolves.toMatchObject({ complete: true, updated: 1 });
    expect(await ix.isChatsIndexCurrent('u1')).toBe(true);
  });

  it('distrusts the index when the catalog moved after the clean quit', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'first message' }]);
    let ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    moveCatalog('before quit');
    ix = await restart();
    expect(await ix.isChatsIndexCurrent('u1')).toBe(true);

    // A sync pull or another writer changed history while the app was closed.
    await ix.flushAll();
    vi.resetModules();
    const later = new Date(Date.now() + 10_000);
    fs.writeFileSync(catalog(), JSON.stringify([{ conversation_id: 'c1', title: 'synced while closed' }]));
    fs.utimesSync(catalog(), later, later);
    ix = await loadIndexer();
    expect(await ix.isChatsIndexCurrent('u1')).toBe(false);
  });

  it('does not carry trust for an account whose index was never verified this run', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'first message' }]);
    let ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    moveCatalog('activity before restart');
    ix = await restart();
    // This run never checked the index; quitting must not certify the moved catalog.
    expect(ix.isChatsIndexTrusted('u1')).toBe(false);
    moveCatalog('activity in unverified run');
    ix = await restart();
    expect(await ix.isChatsIndexCurrent('u1')).toBe(false);
  });

  it('keeps trust across a clean restart after a conversation is deleted in the session', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'kept conversation' }]);
    writeChat('u1', 'c2', [{ from: 'user', ts: 't1', text: 'deleted conversation' }]);
    let ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    expect(await ix.isChatsIndexCurrent('u1')).toBe(true);
    fs.rmSync(path.join(tmpDir, 'u1', 'cloud', 'chats', 'c2.jsonl'));
    moveCatalog('conversation removed');
    await ix.dropChatConversation('u1', 'c2');

    ix = await restart();
    expect(await ix.isChatsIndexCurrent('u1')).toBe(true);
    const search = await import('../../../../src/main/features/search/index');
    expect(await search.searchChats('u1', 'deleted')).toEqual([]);
  });

  it('falls back to invalidation and repair when a rewritten conversation cannot be re-read', async () => {
    writeChat('u1', 'c1', [{ from: 'user', ts: 't1', text: 'present' }]);
    const ix = await loadIndexer();
    await ix.reconcileChatsIndex('u1');
    expect(ix.isChatsIndexTrusted('u1')).toBe(true);
    await ix.reindexChatConversation('u1', 'missing-conversation');
    expect(ix.isChatsIndexTrusted('u1')).toBe(false);
    expect(ix.hasPendingChatRepair('u1')).toBe(true);
  });
});


async function publishedSearchDiagnostics(calls: unknown[][]): Promise<string> {
  // Exercise the actual final logger redactor too: boundary tests must not
  // report a leak that the real logger already removes.
  const logger = await vi.importActual<typeof import('../../../../src/main/logger')>('../../../../src/main/logger');
  return JSON.stringify(logger.redact(calls));
}
function privateReadFailure(): Error {
  try { fs.readFileSync(path.join(tmpDir, "owner's-PRIVATE_SEARCH_DETAIL.txt")); }
  catch (error) { return error as Error; }
  throw new Error('Expected the private fixture file to be absent');
}


describe('context mutation diagnostic privacy', () => {
  it('shares one cold snapshot between concurrent readers so a late load cannot replace a writer entry', async () => {
    writeContext('private.md', 'source body');
    const indexer = await loadIndexer();
    const storage = await import('../../../../src/main/features/search/storage');
    const paths = await import('../../../../src/main/paths');
    const original = storage.loadIndex;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const load = vi.spyOn(storage, 'loadIndex').mockImplementation(async (...args) => {
      const snapshot = await original(...args); await gate; return snapshot;
    });
    const first = indexer.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    const second = indexer.getEntry(paths.userContextsIndexPath(TEST_UID), 'context');
    try {
      await vi.waitFor(() => expect(load).toHaveBeenCalled());
      expect(load).toHaveBeenCalledTimes(1);
    } finally { release(); load.mockRestore(); }
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    indexer.upsertContext(TEST_UID, 'private.md');
    await vi.waitFor(() => expect(a.idx.docs['private.md']).toBeDefined());
    await indexer.flushAll();
    expect((await original(paths.userContextsIndexPath(TEST_UID), 'context')).docs['private.md']).toBeDefined();
  });

  it.each(['upsert', 'drop'] as const)('keeps an unexpected %s storage failure private and permits a later retry', async operation => {
    writeContext('private.md', 'unchanged source body');
    const indexer = await loadIndexer(); const storage = await import('../../../../src/main/features/search/storage');
    const loadFailure = vi.spyOn(storage, 'loadIndex').mockRejectedValueOnce(privateReadFailure());
    try {
      if (operation === 'upsert') indexer.upsertContext(TEST_UID, 'private.md');
      else indexer.dropContext(TEST_UID, 'private.md');
      await vi.waitFor(() => expect(searchDiagnosticLog.warn.mock.calls.some(call => String(call[0]).startsWith(operation + 'Context failed'))).toBe(true));
      const records = searchDiagnosticLog.warn.mock.calls.filter(call => String(call[0]).startsWith(operation + 'Context failed'));
      expect(await publishedSearchDiagnostics(records)).not.toContain('PRIVATE_SEARCH_DETAIL');
    } finally { loadFailure.mockRestore(); }
    expect(fs.readFileSync(path.join(tmpDir, TEST_UID, 'cloud', 'contexts', 'private.md'), 'utf8')).toBe('unchanged source body');
    indexer.upsertContext(TEST_UID, 'private.md');
    const paths = await import('../../../../src/main/paths');
    await vi.waitFor(async () => expect((await indexer.getEntry(paths.userContextsIndexPath(TEST_UID), 'context')).idx.docs['private.md']).toBeDefined());
  });
});
