import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const UID = 'u1';
const T0 = Date.parse('2026-11-26T08:00:00Z');

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-memory-store-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const store = await load();
  store._resetMemoryStoreCachesForTests();
});

afterEach(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function load() {
  return import('../../../src/main/features/memory-store');
}

const memoryDir = () => path.join(tmpDir, UID, 'cloud', 'memory');
const aboutDir = () => path.join(memoryDir(), 'about');
const projectDir = (pid: string) => path.join(tmpDir, UID, 'cloud', 'projects', pid);

function writeLegacy(file: string, entries: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.join('\n§\n'));
}

const user = { kind: 'user' } as const;
const meta = (now: number, author: 'commander' | 'user' | 'reflection' = 'commander') => ({ author, now });

describe('memory-store › entries', () => {
  it('keeps one file per entry with its summary and updatedAt', async () => {
    const store = await load();
    const created = store.createEntry(UID, user, 'Prefers conclusions first\nApplies to written reports.', meta(T0));
    expect(created).toMatchObject({ ok: true, changed: true });
    const file = path.join(aboutDir(), `${created.entry!.id}.md`);
    expect(fs.readFileSync(file, 'utf8')).toBe(
      `---\nupdatedAt: ${new Date(T0).toISOString()}\nauthor: commander\n---\nPrefers conclusions first\nApplies to written reports.\n`);
  });

  it('keeps the id when an entry changes and treats a repeated add as a no-op', async () => {
    const store = await load();
    const { entry } = store.createEntry(UID, user, 'Uses metric units', meta(T0));
    expect(store.createEntry(UID, user, '  Uses metric units  ', meta(T0 + 1))).toMatchObject({ ok: true, changed: false });
    const updated = store.updateEntry(UID, user, entry!.id, 'Uses metric units, except for screen sizes', meta(T0 + 2));
    expect(updated).toMatchObject({ ok: true, changed: true, entry: { id: entry!.id } });
    expect(store.readStore(UID, user, T0 + 3).map((e) => e.text)).toEqual(['Uses metric units, except for screen sizes']);
    // The original text can be added again as a separate fact without
    // overwriting the updated entry that kept its id.
    const again = store.createEntry(UID, user, 'Uses metric units', meta(T0 + 4));
    expect(again.entry!.id).not.toBe(entry!.id);
    expect(store.readStore(UID, user, T0 + 5)).toHaveLength(2);
  });

  it('rejects an oversized entry and a full store without touching existing entries', async () => {
    const store = await load();
    expect(store.createEntry(UID, user, 'x'.repeat(store.ENTRY_CHAR_LIMIT + 1), meta(T0)))
      .toMatchObject({ ok: false, error: expect.stringContaining('exceeds') });
    fs.mkdirSync(aboutDir(), { recursive: true });
    for (let i = 0; i < store.STORE_FILE_LIMIT; i++) {
      const id = i.toString(16).padStart(10, '0');
      fs.writeFileSync(path.join(aboutDir(), `${id}.md`), `---\nupdatedAt: ${new Date(T0).toISOString()}\n---\nfact ${i}\n`);
    }
    expect(store.createEntry(UID, user, 'one more', meta(T0 + 1))).toMatchObject({ ok: false });
    expect(store.readStore(UID, user, T0 + 2)).toHaveLength(store.STORE_FILE_LIMIT);
  });

  it('sees an atomic replacement by another writer without explicit invalidation', async () => {
    const store = await load();
    store.createEntry(UID, user, 'first', meta(T0));
    const oldStamp = new Date(T0);
    fs.utimesSync(aboutDir(), oldStamp, oldStamp);
    const before = fs.statSync(aboutDir()).mtimeMs;
    expect(store.readStore(UID, user, T0 + 1)).toHaveLength(1);
    const tmp = path.join(aboutDir(), 'incoming.tmp');
    fs.writeFileSync(tmp, `---\nupdatedAt: ${new Date(T0 + 5).toISOString()}\n---\nfrom another device\n`);
    fs.renameSync(tmp, path.join(aboutDir(), 'abcdef0123.md'));
    expect(fs.statSync(aboutDir()).mtimeMs).not.toBe(before);
    expect(store.readStore(UID, user, T0 + 6).map((e) => e.text)).toEqual(['from another device', 'first']);
  });
});

describe('memory-store › resident index', () => {
  it('lists summaries newest first and folds the oldest beyond the budget', async () => {
    const store = await load();
    const entries = [3, 2, 1].map((n) => ({ id: `000000000${n}`, text: `fact ${n}`, updatedAt: n }));
    expect(store.renderIndex(entries, 1000)).toEqual({
      lines: ['- [0000000003] fact 3', '- [0000000002] fact 2', '- [0000000001] fact 1'], folded: 0,
    });
    const tight = store.renderIndex(entries, '- [0000000003] fact 3'.length + 1);
    expect(tight).toEqual({ lines: ['- [0000000003] fact 3'], folded: 2 });
  });

  it('cuts long summaries and marks entries that have more to read', async () => {
    const store = await load();
    const long = 'y'.repeat(store.INDEX_LINE_CHARS + 50);
    const view = store.renderIndex([
      { id: 'aaaaaaaaaa', text: long, updatedAt: 2 },
      { id: 'bbbbbbbbbb', text: 'summary\ndetails below', updatedAt: 1 },
    ], 10_000);
    expect(view.lines[0]).toBe(`- [aaaaaaaaaa] ${'y'.repeat(store.INDEX_LINE_CHARS)}… (+)`);
    expect(view.lines[1]).toBe('- [bbbbbbbbbb] summary (+)');
  });

  it('always lists the newest entry even when it alone exceeds the budget', async () => {
    const store = await load();
    expect(store.renderIndex([{ id: 'aaaaaaaaaa', text: 'z'.repeat(300), updatedAt: 1 }], 10).lines).toHaveLength(1);
  });
});

describe('memory-store › search', () => {
  it('ranks entries by the rarer terms they hold, case-insensitively, with a bounded snippet', async () => {
    const store = await load();
    const entries = [
      { id: 'aaaaaaaaaa', text: 'Comparison pages earned clicks; glossary pages did not', updatedAt: 2 },
      { id: 'bbbbbbbbbb', text: 'Glossary drafts live in contexts/', updatedAt: 1 },
    ];
    expect(store.searchEntries(entries, 'GLOSSARY clicks').hits.map((h) => h.id)).toEqual(['aaaaaaaaaa', 'bbbbbbbbbb']);
    expect(store.searchEntries(entries, 'glossary').hits.map((h) => h.id)).toEqual(['aaaaaaaaaa', 'bbbbbbbbbb']);
    expect(store.searchEntries(entries, 'pricing')).toEqual({ hits: [], totalMatched: 0 });
    expect(store.searchEntries(entries, '   ')).toEqual({ hits: [], totalMatched: 0 });
    const hit = store.searchEntries([{ id: 'cccccccccc', text: `${'a'.repeat(200)} needle ${'b'.repeat(200)}`, updatedAt: 1 }], 'needle').hits[0];
    expect(hit.snippet.startsWith('…')).toBe(true);
    expect(hit.snippet.endsWith('…')).toBe(true);
    expect(hit.snippet.length).toBeLessThan(140);
  });
});

describe('memory-store › search with the keywords models write', () => {
  // The folded-recall runs of 2026-11-27: the Writer searched several words,
  // some absent from the entry; requiring every word returned nothing.
  const fact = '词汇页不再做（截至 2026-11-10）\n6 个词汇页两周 41 次点击、0 次注册；4 个对比页 312 次点击、9 次注册，后续只做对比页。';
  const entries = [
    ...Array.from({ length: 60 }, (_, index) => ({
      id: String(index).padStart(10, '0'),
      text: `项目约定 ${index + 1}：第 ${index + 1} 批落地页按地区区分标题，发布前由运营复核关键词、截图和价格表述。`,
      updatedAt: 100 - index,
    })),
    { id: 'aaaaaaaaaa', text: fact, updatedAt: 1 },
  ];

  it.each([
    '词汇页 不再做 决定 原因 落地页 项目约定',
    'SEO 关键词 页面 流量 内容 词汇',
    '不再做词汇页 词汇页 决定 原因',
    '词汇页',
  ])('puts the only entry holding the rare word first: %s', async (query) => {
    const store = await load();
    const { hits } = store.searchEntries(entries, query);
    expect(hits[0]?.id).toBe('aaaaaaaaaa');
    expect(hits.length).toBeLessThanOrEqual(10);
    expect(hits[0].snippet).toContain('词汇');
  });

  // 2026-12-03 review S3b-3: models also separate keywords with list
  // punctuation and wrap them in quotes; split only on whitespace, the whole
  // string became one term that no entry contains.
  it.each([
    '词汇页、对比页',
    '词汇页，对比页',
    '词汇页,对比页;落地页',
    'glossary/词汇页',
    '“词汇页”',
    '「词汇页」的结论？',
    '(词汇页) | 注册',
  ])('separates keywords written with list punctuation or quotes: %s', async (query) => {
    const store = await load();
    expect(store.searchEntries(entries, query).hits[0]?.id).toBe('aaaaaaaaaa');
  });

  it('keeps punctuation inside a keyword and finds nothing for punctuation alone', async () => {
    const store = await load();
    const versions = [
      { id: 'release0001', text: 'Release v2.8.0 shipped on 2026-11-24.', updatedAt: 3 },
      { id: 'counts00001', text: 'Section 2 of 8 has 0 items; v2 notes dated 2026.', updatedAt: 2 },
      { id: 'pricing0001', text: 'The pricing page lists three plans.', updatedAt: 1 },
    ];
    // Split at the dots or hyphens, these would also match the second entry.
    expect(store.searchEntries(versions, 'v2.8.0').hits.map((h) => h.id)).toEqual(['release0001']);
    expect(store.searchEntries(versions, '2026-11-24').hits.map((h) => h.id)).toEqual(['release0001']);
    expect(store.searchEntries(versions, 'pricing, landing page').hits.map((h) => h.id)).toEqual(['pricing0001']);
    expect(store.searchEntries(versions, '"pricing" (plans)').hits.map((h) => h.id)).toEqual(['pricing0001']);
    // An apostrophe inside a word does not turn its letters into keywords.
    expect(store.searchEntries(versions, "doesn't").hits).toEqual([]);
    expect(store.searchEntries(versions, '、，；|/ “” ？').hits).toEqual([]);
    // Missing structured literals must not degrade to their numeric fragments.
    expect(store.searchEntries(versions, 'v9.8.7').hits).toEqual([]);
    expect(store.searchEntries(versions, '2026-12-31').hits).toEqual([]);
  });

  it('finds the folded decision from an unspaced Chinese question', async () => {
    const store = await load();
    const { hits } = store.searchEntries(entries, '为什么不做词汇页');
    expect(hits[0]?.id).toBe('aaaaaaaaaa');
    expect(hits[0]?.snippet).toContain('词汇页不再做');
  });

  it.each([
    ['用語集ページを作らない理由', '用語集は公開しない。', '毎週月曜日に更新する。'],
    ['ทำไมไม่ทำหน้าคำศัพท์', 'เลิกทำหน้าคำศัพท์แล้ว', 'รายงานยอดขายทุกวัน'],
  ])('recalls a matching fact in an unspaced natural-language query: %s', async (query, factText, distractor) => {
    const store = await load();
    const multilingual = [
      { id: 'bbbbbbbbbb', text: distractor, updatedAt: 2 },
      { id: 'aaaaaaaaaa', text: factText, updatedAt: 1 },
    ];
    expect(store.searchEntries(multilingual, query).hits.map(hit => hit.id)).toEqual(['aaaaaaaaaa']);
  });

  it('keeps exact results exclusive even when segmentation could add matches', async () => {
    const store = await load();
    const query = '为什么不做词汇页';
    const existing = [{ id: 'exact00001', text: query, updatedAt: 0 }, ...entries];
    expect(store.searchEntries(existing, query).hits.map(hit => hit.id)).toEqual(['exact00001']);
    expect(store.searchEntries(existing, query, 0)).toEqual({ hits: [], totalMatched: 1 });
  });

  it('does not match arbitrary single characters or segment an oversized fallback query', async () => {
    const store = await load();
    const distractors = [{ id: 'bbbbbbbbbb', text: '丙项目', updatedAt: 1 }];
    expect(store.searchEntries(distractors, '甲乙丙').hits).toEqual([]);
    expect(store.searchEntries(distractors, '丙').hits.map(hit => hit.id)).toEqual(['bbbbbbbbbb']);
    const prefix = '为什么不做词汇页 ';
    const boundary = prefix + 'x'.repeat(1024 - prefix.length);
    expect(store.searchEntries(entries, boundary).hits[0]?.id).toBe('aaaaaaaaaa');
    expect(store.searchEntries(entries, boundary + 'x').hits).toEqual([]);
    const literal = 'x'.repeat(1025);
    expect(store.searchEntries([{ id: 'literal001', text: literal, updatedAt: 1 }], literal).hits[0]?.id).toBe('literal001');
  });

  it('keeps common-word matches below, newest first, and finds nothing for absent words', async () => {
    const store = await load();
    const { hits: common, totalMatched } = store.searchEntries(entries, '落地页 截图');
    expect(common.map((h) => h.id)).toEqual(entries.slice(0, 10).map((e) => e.id));
    expect(totalMatched).toBe(60);
    expect(store.searchEntries(entries, '决定 原因').hits).toEqual([]);
    expect(store.searchEntries(entries, '词汇页 词汇页').hits.map((h) => h.id)).toEqual(['aaaaaaaaaa']);
  });
});

describe('memory-store › upgrade from the § files and older clients', () => {
  it('imports USER.md then MEMORY.md once, later entries counting as newer', async () => {
    writeLegacy(path.join(memoryDir(), 'USER.md'), ['Name is Lin', 'Prefers short replies']);
    writeLegacy(path.join(memoryDir(), 'MEMORY.md'), ['Company sells tea online']);
    const store = await load();
    expect(store.readStore(UID, user, T0).map((e) => e.text))
      .toEqual(['Company sells tea online', 'Prefers short replies', 'Name is Lin']);
    expect(store.readStore(UID, user, T0 + 1)).toHaveLength(3);
    // The old files are left for clients that have not upgraded.
    expect(fs.readFileSync(path.join(memoryDir(), 'USER.md'), 'utf8')).toBe('Name is Lin\n§\nPrefers short replies');
  });

  it('names an imported entry by its text so two devices produce the same file', async () => {
    writeLegacy(path.join(memoryDir(), 'USER.md'), ['Prefers short replies']);
    const store = await load();
    const [entry] = store.readStore(UID, user, T0);
    expect(entry.id).toBe(store.entryId('Prefers short replies'));
  });

  it('imports what an older client adds later, but never brings back a deleted entry', async () => {
    const legacy = path.join(memoryDir(), 'USER.md');
    writeLegacy(legacy, ['Keep A', 'Delete B']);
    const store = await load();
    const deleted = store.readStore(UID, user, T0).find((e) => e.text === 'Delete B')!;
    expect(store.deleteEntry(UID, user, deleted.id, meta(T0 + 1, 'user'))).toMatchObject({ ok: true });
    writeLegacy(legacy, ['Keep A', 'Delete B', 'Added on the old laptop']);
    const texts = store.readStore(UID, user, T0 + 2).map((e) => e.text);
    expect(texts).toEqual(['Added on the old laptop', 'Keep A']);
    expect(fs.existsSync(path.join(aboutDir(), `${deleted.id}.removed`))).toBe(true);
  });

  it('does not import an entry already kept under a newer text', async () => {
    writeLegacy(path.join(memoryDir(), 'USER.md'), ['Old wording']);
    const store = await load();
    const [entry] = store.readStore(UID, user, T0);
    store.updateEntry(UID, user, entry.id, 'New wording', meta(T0 + 1));
    expect(store.readStore(UID, user, T0 + 2).map((e) => e.text)).toEqual(['New wording']);
  });

  it('imports a private project\'s MEMORY.md into its own store', async () => {
    writeLegacy(path.join(projectDir('p1'), 'MEMORY.md'), ['Comparison pages convert']);
    const store = await load();
    const ref = { kind: 'project', projectId: 'p1' } as const;
    expect(store.readStore(UID, ref, T0).map((e) => e.text)).toEqual(['Comparison pages convert']);
    expect(fs.readdirSync(path.join(projectDir('p1'), 'memory'))).toHaveLength(1);
  });
});

describe('memory-store › current entry provenance', () => {
  it('keeps the current author across reads without saving previous versions', async () => {
    const store = await load();
    const { entry } = store.createEntry(UID, user, 'previous text', meta(T0, 'reflection'));
    store.updateEntry(UID, user, entry!.id, 'current text', meta(T0 + 1, 'user'));
    store._resetMemoryStoreCachesForTests();

    expect(store.readStore(UID, user, T0 + 2)).toEqual([
      { id: entry!.id, updatedAt: T0 + 1, text: 'current text', author: 'user' },
    ]);
    const bytes = fs.readFileSync(path.join(aboutDir(), `${entry!.id}.md`), 'utf8');
    expect(bytes).not.toContain('previous text');
    expect(fs.existsSync(path.join(tmpDir, UID, 'local', 'memory-history'))).toBe(false);
  });

  it('uses the old local author only for the matching version of an existing entry', async () => {
    const store = await load();
    fs.mkdirSync(aboutDir(), { recursive: true });
    fs.writeFileSync(path.join(aboutDir(), 'aaaaaaaaaa.md'),
      `---\nupdatedAt: ${new Date(T0).toISOString()}\n---\nOriginal preference\n`);
    fs.writeFileSync(path.join(aboutDir(), 'bbbbbbbbbb.md'),
      `---\nupdatedAt: ${new Date(T0 + 1).toISOString()}\n---\nChanged on another device\n`);
    const history = path.join(tmpDir, UID, 'local', 'memory-history', 'about.jsonl');
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, [
      { id: 'aaaaaaaaaa', at: T0, author: 'reflection' },
      { id: 'bbbbbbbbbb', at: T0, author: 'user' },
    ].map((record) => JSON.stringify(record)).join('\n'));

    const entries = store.readStore(UID, user, T0 + 2);
    expect(store.withLegacyEntryAuthors(UID, { kind: 'user' }, entries, T0 + 2)).toEqual([
      { id: 'bbbbbbbbbb', updatedAt: T0 + 1, text: 'Changed on another device' },
      { id: 'aaaaaaaaaa', updatedAt: T0, text: 'Original preference', author: 'reflection' },
    ]);
  });

  it.each(['single', 'batch'])('keeps a %s deletion retryable if the legacy journal cannot be read', async mode => {
    const store = await load();
    const entry = store.createEntry(UID, user, 'example note', meta(T0)).entry!;
    const journal = path.join(tmpDir, UID, 'local', 'memory-history', 'about.jsonl');
    const remove = () => mode === 'single'
      ? store.deleteEntry(UID, user, entry.id, meta(T0 + 1, 'user'))
      : store.applyEntryBatch(UID, user, [{ op: 'remove', id: entry.id }], meta(T0 + 1, 'user'));
    fs.mkdirSync(journal, { recursive: true });
    expect(remove().ok).toBe(false);
    expect(store.readStore(UID, user, T0 + 1).map(item => item.id)).toContain(entry.id);
    fs.rmdirSync(journal);
    fs.writeFileSync(journal, JSON.stringify({ id: entry.id, at: T0, after: 'example note' }) + '\n');
    expect(remove().ok).toBe(true);
    expect(fs.readFileSync(journal, 'utf8')).toBe('');
    expect(store.readStore(UID, user, T0 + 1)).toEqual([]);
  });

  it('erases old local snapshots for an entry when the user deletes it', async () => {
    const store = await load();
    const { entry } = store.createEntry(UID, user, 'private note', meta(T0));
    const history = path.join(tmpDir, UID, 'local', 'memory-history', 'about.jsonl');
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, JSON.stringify({
      id: entry!.id, at: T0, op: 'create', author: 'commander', after: 'private note',
    }) + '\n');
    store.deleteEntry(UID, user, entry!.id, meta(T0 + 1, 'user'));
    expect(fs.readFileSync(history, 'utf8')).not.toContain('private note');
  });
});
