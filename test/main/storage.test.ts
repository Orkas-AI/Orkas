import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  nowIso, genUserId, genId12, safeId,
  readJson, readJsonSync, writeJson, writeJsonSync, linkWithRetry, retryFileRead,
  writeTextAtomicSync, writeTextAtomicGuardedSync, replaceTextAtomic, appendJsonl, appendJsonlAtomic,
  onAtomicFileCommit,
  invalidateLineCount, rewriteJsonlLine, readJsonl, readJsonlPage, readJsonlPageWithOffsets,
  readJsonlWindow, readJsonlWindowAtMatch, readJsonlAppendRecord, __storageTestHooks,
} from '../../src/main/storage';
import { readEditableText } from '../../src/main/util/text-preview';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-storage-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function eperm(): NodeJS.ErrnoException {
  const err = new Error('locked by another process') as NodeJS.ErrnoException;
  err.code = 'EPERM';
  return err;
}

describe('storage › bounded read retry', () => {
  afterEach(() => vi.useRealTimers());

  it('has no waiting or extra read on the successful path', async () => {
    vi.useFakeTimers();
    const read = vi.fn(() => 'saved bytes');
    await expect(retryFileRead(read)).resolves.toBe('saved bytes');
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits asynchronously for 200 ms and then 1000 ms, retaining the last error on exhaustion', async () => {
    vi.useFakeTimers();
    const failures = ['UNKNOWN', 'EIO', 'EBUSY'].map(code => Object.assign(new Error(code), { code }));
    const read = vi.fn(() => { throw failures[read.mock.calls.length - 1]; });
    const pending = retryFileRead(read);
    const result = expect(pending).rejects.toBe(failures[2]);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(199);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['UNKNOWN', 'EIO', 'EBUSY', 'EAGAIN', 'EINTR', 'EMFILE', 'ENFILE', 'EPERM', 'EACCES'])(
    'allows bounded recovery from %s on any platform', async code => {
      vi.useFakeTimers();
      const read = vi.fn().mockRejectedValueOnce(Object.assign(new Error(code), { code })).mockResolvedValueOnce('recovered');
      const result = retryFileRead(read);
      await vi.advanceTimersByTimeAsync(200);
      await expect(result).resolves.toBe('recovered');
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['ENOENT', 'ENOTDIR', 'EISDIR', 'EINVAL', 'ENOSPC'])('does not retry %s', async code => {
    vi.useFakeTimers();
    const failure = Object.assign(new Error(code), { code });
    const read = vi.fn(() => { throw failure; });
    await expect(retryFileRead(read)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry errors outside the native read boundary even if their code looks retryable', async () => {
    vi.useFakeTimers();
    const failure = Object.assign(new Error('decode failed'), { code: 'EIO' });
    const read = vi.fn(() => { throw failure; });
    await expect(retryFileRead(read, { isReadFailure: () => false })).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('storage › timestamps & ids', () => {
  it('nowIso renders local time as YYYY-MM-DDTHH:MM:SS without TZ', () => {
    expect(nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  });

  it('genUserId returns a lowercase UUID v4 without hyphens', () => {
    for (let i = 0; i < 50; i++) {
      expect(genUserId()).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/);
    }
  });

  it('genId12 returns 12 lowercase hex chars', () => {
    for (let i = 0; i < 50; i++) {
      expect(genId12()).toMatch(/^[0-9a-f]{12}$/);
    }
  });

  it('genId12 is unique across many invocations', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) seen.add(genId12());
    expect(seen.size).toBe(1000);
  });
});

describe('storage › safeId guard', () => {
  it.each([
    ['abc-123_XYZ', true],
    ['simple', true],
    ['a', true],
    ['1234', true],
  ])('accepts %s', (value, expected) => {
    expect(safeId(value)).toBe(expected);
  });

  it.each([
    '../etc/passwd',
    'a/b',
    'name with space',
    '',
    'ñ',
    'sub.dot',
  ])('rejects %s', (value) => {
    expect(safeId(value)).toBe(false);
  });

  it('rejects non-string inputs', () => {
    expect(safeId(undefined)).toBe(false);
    expect(safeId(null)).toBe(false);
    expect(safeId(123)).toBe(false);
    expect(safeId({})).toBe(false);
  });
});

describe('storage › exclusive file publication', () => {
  it('retains both byte sequences when a destination already exists', async () => {
    const source = path.join(tmpDir, 'complete.tmp');
    const target = path.join(tmpDir, 'winner.txt');
    fs.writeFileSync(source, 'new complete bytes');
    fs.writeFileSync(target, 'existing winner');
    await expect(linkWithRetry(source, target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(source, 'utf8')).toBe('new complete bytes');
    expect(fs.readFileSync(target, 'utf8')).toBe('existing winner');
  });

  it('recovers from a transient Windows publication lock without blocking the event loop', async () => {
    const source = path.join(tmpDir, 'complete.tmp');
    const target = path.join(tmpDir, 'published.txt');
    fs.writeFileSync(source, 'complete bytes');
    const originalLink = fs.promises.link;
    let first = true;
    let timerRan = false;
    const timer = setTimeout(() => { timerRan = true; }, 0);
    vi.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
      if (first) { first = false; throw eperm(); }
      await originalLink(from, to);
    });
    syncBuiltinESMExports();
    try {
      await linkWithRetry(source, target);
      expect(timerRan).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe('complete bytes');
      expect(fs.readFileSync(source, 'utf8')).toBe('complete bytes');
    } finally { clearTimeout(timer); vi.restoreAllMocks(); syncBuiltinESMExports(); }
  });
});

describe('storage › JSON IO', () => {
  it.each(['\n', '\r\n'])('reads one leading UTF-8 BOM without changing JSON values or source bytes (%j)', async (newline) => {
    const file = path.join(tmpDir, 'bom.json');
    const data = { name: 'Fixture', text: 'inside\uFEFFvalue', nested: [false, 3] };
    const bytes = Buffer.from('\uFEFF' + JSON.stringify(data, null, 2).replace(/\n/g, newline));
    fs.writeFileSync(file, bytes);
    expect(await readJson(file, { strict: true })).toEqual(data);
    expect(await readJson(file)).toEqual(data);
    expect(readJsonSync(file)).toEqual(data);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('does not repair malformed JSON or consume repeated BOMs', async () => {
    const file = path.join(tmpDir, 'invalid-bom.json');
    for (const text of ['\uFEFF{broken', '\uFEFF\uFEFF{"name":"Fixture"}']) {
      fs.writeFileSync(file, text);
      await expect(readJson(file, { strict: true })).rejects.toBeInstanceOf(SyntaxError);
      expect(await readJson(file)).toEqual({});
      expect(readJsonSync(file)).toEqual({});
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
    }
  });

  it('strict reads preserve read failures and parse failures while tolerant callers retain compatibility', async () => {
    const missing = path.join(tmpDir, 'missing-strict.json');
    await expect(readJson(missing, { strict: true })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readJson(missing)).toEqual({});
    const file = path.join(tmpDir, 'recoverable.json');
    fs.writeFileSync(file, '{broken');
    await expect(readJson(file, { strict: true })).rejects.toBeInstanceOf(SyntaxError);
    expect(await readJson(file)).toEqual({});
    fs.writeFileSync(file, JSON.stringify({ agents: ['kept'] }));
    expect(await readJson(file, { strict: true })).toEqual({ agents: ['kept'] });
  });

  it.each(['EACCES', 'EIO'])('preserves %s on BOM files and reads them after the fault clears', async (code) => {
    const file = path.join(tmpDir, 'denied-bom.json');
    const bytes = Buffer.from('\uFEFF{"name":"Preserved fixture"}');
    fs.writeFileSync(file, bytes);
    const error = Object.assign(new Error('Controlled read failure'), { code });
    const asyncRead = vi.spyOn(nativeFs.promises, 'readFile').mockRejectedValue(error);
    const syncRead = vi.spyOn(nativeFs, 'readFileSync').mockImplementation(() => { throw error; });
    syncBuiltinESMExports();
    try {
      await expect(readJson(file, { strict: true })).rejects.toMatchObject({ code });
      expect(await readJson(file)).toEqual({});
      expect(readJsonSync(file)).toEqual({});
    } finally {
      asyncRead.mockRestore(); syncRead.mockRestore(); syncBuiltinESMExports();
    }
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(await readJson(file, { strict: true })).toEqual({ name: 'Preserved fixture' });
    expect(readJsonSync(file)).toEqual({ name: 'Preserved fixture' });
  });

  it('writeJson + readJson roundtrip preserves UTF-8 and structure', async () => {
    const p = path.join(tmpDir, 'nested', 'a.json');
    const data = { x: 1, 中: '文', arr: [1, 2, 3], nested: { a: true } };
    await writeJson(p, data);
    expect(await readJson(p)).toEqual(data);
  });

  it('preserves committed JSON and removes a partial sibling when a synchronous write runs out of space', () => {
    const target = path.join(tmpDir, 'state.json');
    fs.writeFileSync(target, JSON.stringify({ retained: true }));
    const originalWrite = fs.writeFileSync;
    vi.spyOn(nativeFs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: any, ...args: any[]) => {
      if (typeof file === 'string' && file.startsWith(target + '.') && file.endsWith('.tmp')) {
        originalWrite(file, '{'); throw Object.assign(new Error('Controlled partial JSON write'), { code: 'ENOSPC' });
      }
      return (originalWrite as any)(file, data, ...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      expect(() => writeJsonSync(target, { next: true })).toThrow('Controlled partial JSON write');
      expect(readJsonSync(target)).toEqual({ retained: true });
      expect(fs.readdirSync(tmpDir)).toEqual(['state.json']);
    } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
  });

  it('writeJson is atomic — no .tmp file left behind', async () => {
    const p = path.join(tmpDir, 'a.json');
    await writeJson(p, { ok: true });
    expect(fs.existsSync(p + '.tmp')).toBe(false);
    expect(fs.existsSync(p)).toBe(true);
  });

  it('writeJson retries transient EPERM rename failures', async () => {
    const p = path.join(tmpDir, 'retry.json');
    let calls = 0;
    fs.writeFileSync(`${p}.tmp`, '{"ok":true}', 'utf8');

    await __storageTestHooks.renameWithRetryUsing(`${p}.tmp`, p, async (from, to) => {
      calls += 1;
      if (calls <= 2) throw eperm();
      await fs.promises.rename(from, to);
    });

    expect(await readJson(p)).toEqual({ ok: true });
    expect(calls).toBe(3);
  });

  it.each([false, true])('guarded snapshots respect ownership through rename retries (invalidated=%s)', async (invalidate) => {
    const file = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(file, JSON.stringify({ revision: 2 }));
    const rename = nativeFs.renameSync.bind(nativeFs);
    let owned = true;
    let attempts = 0;
    const spy = vi.spyOn(nativeFs, 'renameSync').mockImplementation((from, to) => {
      attempts += 1;
      if (attempts < 3) {
        if (invalidate) owned = false;
        throw eperm();
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await writeJson(file, { revision: 3 }, { shouldCommit: () => owned });
      expect(readJsonSync(file)).toEqual({ revision: invalidate ? 2 : 3 });
      expect(attempts).toBe(invalidate ? 1 : 3);
      expect(fs.readdirSync(tmpDir)).toEqual(['snapshot.json']);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('readJson returns {} on missing file', async () => {
    expect(await readJson(path.join(tmpDir, 'missing.json'))).toEqual({});
  });

  it('readJson returns {} on malformed JSON', async () => {
    const p = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(p, '{not valid');
    expect(await readJson(p)).toEqual({});
  });

  it('readJsonSync mirrors readJson behavior', () => {
    const p = path.join(tmpDir, 'a.json');
    writeJsonSync(p, { sync: true });
    expect(readJsonSync(p)).toEqual({ sync: true });
    expect(readJsonSync(path.join(tmpDir, 'missing.json'))).toEqual({});
  });

  it('writeTextAtomicSync carries the requested mode onto the target (0600 secrets)', () => {
    const p = path.join(tmpDir, 'secrets.json');
    writeTextAtomicSync(p, '{"s":1}', 'utf8', { mode: 0o600 });
    expect(fs.readFileSync(p, 'utf8')).toBe('{"s":1}');
    // No atomic tmp leftover next to the target.
    expect(fs.readdirSync(tmpDir).filter((n) => n.startsWith('secrets.json.'))).toEqual([]);
    if (process.platform !== 'win32') {
      expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    }
  });

  it('writeJsonSync mkdirs nested parents', () => {
    const p = path.join(tmpDir, 'deeply', 'nested', 'x.json');
    writeJsonSync(p, { ok: 1 });
    expect(fs.existsSync(p)).toBe(true);
  });

  it('writeJsonSync retries transient EPERM rename failures', () => {
    const p = path.join(tmpDir, 'sync-retry.json');
    let calls = 0;
    fs.writeFileSync(`${p}.tmp`, '{"ok":true}', 'utf8');

    __storageTestHooks.renameWithRetrySyncUsing(`${p}.tmp`, p, (from, to) => {
      calls += 1;
      if (calls <= 2) throw eperm();
      fs.renameSync(from, to);
    });

    expect(readJsonSync(p)).toEqual({ ok: true });
    expect(calls).toBe(3);
  });
});

describe('storage › writeTextAtomicSync', () => {
  it('reports only committed writes with the final bytes already visible to subscribers', async () => {
    const asyncPath = path.join(tmpDir, 'agent.json');
    const textPath = path.join(tmpDir, 'SKILL.md');
    const observed: Array<[string, string]> = [];
    const unsubscribe = onAtomicFileCommit(file => observed.push([file, fs.readFileSync(file, 'utf8')]));
    try {
      await writeJson(asyncPath, { saved: true }, { shouldCommit: () => false });
      expect(writeTextAtomicGuardedSync(textPath, 'rejected', () => false)).toBe(false);
      expect(observed).toEqual([]);
      await writeJson(asyncPath, { saved: true });
      writeTextAtomicSync(textPath, 'committed');
      expect(observed).toEqual([[asyncPath, '{\n  "saved": true\n}'], [textPath, 'committed']]);
    } finally { unsubscribe(); }
  });

  it('does not publish a superseded snapshot and cleans its temporary file', () => {
    const file = path.join(tmpDir, 'guarded.md');
    fs.writeFileSync(file, 'newer save');
    expect(writeTextAtomicGuardedSync(file, 'old candidate', () => false)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('newer save');
    expect(fs.readdirSync(tmpDir)).toEqual(['guarded.md']);
    expect(writeTextAtomicGuardedSync(file, 'accepted', () => true)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('accepted');
  });

  it('rechecks ownership after a Windows-style sharing violation', () => {
    let current = 'original';
    let renames = 0;
    const published = __storageTestHooks.renameWithRetrySyncUsing('temporary', 'target', () => {
      renames++;
      current = 'newer save';
      throw eperm();
    }, () => current === 'original');
    expect(published).toBe(false);
    expect(renames).toBe(1);
    expect(current).toBe('newer save');
  });
  it('writes text atomically and removes .tmp', () => {
    const p = path.join(tmpDir, 'text.md');
    writeTextAtomicSync(p, '# hello\n');
    expect(fs.readFileSync(p, 'utf8')).toBe('# hello\n');
    expect(fs.existsSync(p + '.tmp')).toBe(false);
  });

  it('mkdirs nested parents', () => {
    const p = path.join(tmpDir, 'a', 'b', 'text.md');
    writeTextAtomicSync(p, 'x');
    expect(fs.existsSync(p)).toBe(true);
  });

  it('respects encoding parameter (latin1)', () => {
    const p = path.join(tmpDir, 'l.txt');
    writeTextAtomicSync(p, 'café', 'latin1');
    expect(fs.readFileSync(p, 'latin1')).toBe('café');
  });
});

describe('storage › replaceTextAtomic', () => {
  it('counts the original BOM in the saved byte limit and permits a fitting retry', async () => {
    const file = path.join(tmpDir, 'orders.csv');
    const original = Buffer.from('\uFEFFold');
    fs.writeFileSync(file, original);
    const maxBytes = 7;
    const { editRevision } = readEditableText(file, maxBytes);

    await expect(replaceTextAtomic(file, '12345', editRevision, maxBytes)).rejects.toThrow('too_large');
    expect(fs.readFileSync(file)).toEqual(original);
    const saved = await replaceTextAtomic(file, '1234', editRevision, maxBytes);
    expect(fs.readFileSync(file)).toEqual(Buffer.from('\uFEFF1234'));
    expect(readEditableText(file, maxBytes).editRevision).toBe(saved);
    expect(fs.readdirSync(tmpDir)).toEqual(['orders.csv']);
  });

  it.each([false, true])('rechecks the revision after a sharing violation (changed: %s)', async (changed) => {
    const file = path.join(tmpDir, 'note.txt');
    fs.writeFileSync(file, 'original');
    const maxBytes = 1024;
    const { editRevision } = readEditableText(file, maxBytes);
    const rename = vi.spyOn(nativeFs, 'renameSync').mockImplementationOnce(() => { throw eperm(); });
    syncBuiltinESMExports();
    try {
      const saving = replaceTextAtomic(file, 'edited', editRevision, maxBytes);
      if (changed) {
        fs.writeFileSync(file, 'newer edit');
        await expect(saving).rejects.toThrow('file_edit_conflict');
        expect(fs.readFileSync(file, 'utf8')).toBe('newer edit');
        expect(rename).toHaveBeenCalledTimes(1);
      } else {
        const savedRevision = await saving;
        expect(readEditableText(file, maxBytes)).toMatchObject({ text: 'edited', editRevision: savedRevision });
        expect(rename).toHaveBeenCalledTimes(2);
      }
      expect(fs.readdirSync(tmpDir)).toEqual(['note.txt']);
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

describe('storage › JSONL append/read', () => {
  it('appendJsonl + readJsonl roundtrip', async () => {
    const p = path.join(tmpDir, 'log.jsonl');
    for (let i = 0; i < 5; i++) await appendJsonl(p, { i });
    const all = await readJsonl(p);
    expect(all.map((r: any) => r.i)).toEqual([0, 1, 2, 3, 4]);
  });

  it('readJsonl returns last N records', async () => {
    const p = path.join(tmpDir, 'log.jsonl');
    for (let i = 0; i < 10; i++) await appendJsonl(p, { i });
    const last3 = await readJsonl(p, 3);
    expect(last3.map((r: any) => r.i)).toEqual([7, 8, 9]);
  });

  it('reads a bounded tail across disk chunks without parsing an old malformed row', async () => {
    const p = path.join(tmpDir, 'large-log.jsonl');
    const pad = '中'.repeat(12_000);
    const lines = Array.from({ length: 12 }, (_, i) => JSON.stringify({ i, pad }));
    lines.splice(1, 0, '{not json');
    fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');

    const last3 = await readJsonl<{ i: number }>(p, 3);

    expect(last3.map((r) => r.i)).toEqual([9, 10, 11]);
  });

  it('pages backward by byte cursor without rereading or duplicating newer records', async () => {
    const p = path.join(tmpDir, 'paged-log.jsonl');
    const rows = Array.from({ length: 25 }, (_, i) => JSON.stringify({ i, text: `第 ${i} 条` }));
    rows.splice(13, 0, '{malformed');
    fs.writeFileSync(p, rows.join('\n') + '\n', 'utf8');

    const newest = await readJsonlPage<{ i: number }>(p, 10);
    const middle = await readJsonlPage<{ i: number }>(p, 10, newest.nextCursor);
    const oldest = await readJsonlPage<{ i: number }>(p, 10, middle.nextCursor);

    expect(newest.records.map((r) => r.i)).toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);
    expect(middle.records.map((r) => r.i)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(oldest.records.map((r) => r.i)).toEqual([0, 1, 2, 3, 4]);
    expect(oldest.nextCursor).toBeNull();
  });

  it('reports source byte offsets for sparse page projections', async () => {
    const p = path.join(tmpDir, 'offset-log.jsonl');
    const rows = [
      JSON.stringify({ i: 0, text: '短' }),
      JSON.stringify({ i: 1, text: 'longer' }),
      JSON.stringify({ i: 2, text: '尾' }),
    ];
    fs.writeFileSync(p, `${rows.join('\n')}\n`, 'utf8');

    const page = await readJsonlPageWithOffsets<{ i: number }>(p, 2);

    expect(page.entries.map(({ record }) => record.i)).toEqual([1, 2]);
    expect(page.entries.map(({ start }) => start)).toEqual([
      Buffer.byteLength(`${rows[0]}\n`, 'utf8'),
      Buffer.byteLength(`${rows[0]}\n${rows[1]}\n`, 'utf8'),
    ]);
    expect(page.nextCursor).toBe(page.entries[0].start);
  });

  it('pages only the records at or after a record-start offset', async () => {
    const p = path.join(tmpDir, 'appended-log.jsonl');
    // A strict read throws on the broken prefix if it parses any byte before `from`.
    const prefix = `{broken\n${JSON.stringify({ i: 0, pad: 'x'.repeat(300 * 1024) })}\n`;
    const rows = [1, 2, 3].map((i) => JSON.stringify({ i, text: '中'.repeat(i) }));
    fs.writeFileSync(p, `${prefix}${rows.join('\n')}\n`, 'utf8');
    const from = Buffer.byteLength(prefix, 'utf8');
    const project = { fields: new Set(['i']), record: (value: unknown) => value as { i: number } };

    for (const options of [{ strict: true, from }, { strict: true, from, project }]) {
      const all = await readJsonlPageWithOffsets<{ i: number }>(p, 10, undefined, options);
      expect(all.entries.map(({ record }) => record.i)).toEqual([1, 2, 3]);
      expect(all.entries[0].start).toBe(from);
      expect(all.nextCursor).toBeNull();
      const newest = await readJsonlPageWithOffsets<{ i: number }>(p, 2, undefined, options);
      expect(newest.entries.map(({ record }) => record.i)).toEqual([2, 3]);
      const oldest = await readJsonlPageWithOffsets<{ i: number }>(p, 2, newest.nextCursor, options);
      expect(oldest.entries).toEqual([{ record: { i: 1, ...(options.project ? {} : { text: '中' }) }, start: from }]);
      expect(oldest.nextCursor).toBeNull();
    }
    await expect(readJsonlPageWithOffsets(p, 10, undefined, { strict: true })).rejects.toThrow('JSONL record is invalid');
  });

  it('assembles multi-megabyte tail records without repeatedly copying partial prefixes', async () => {
    const p = path.join(tmpDir, 'wide-records.jsonl');
    const pad = 'x'.repeat(2 * 1024 * 1024);
    const rows = Array.from({ length: 3 }, (_, i) => JSON.stringify({ i, pad }));
    fs.writeFileSync(p, `${rows.join('\n')}\n`, 'utf8');
    const concat = vi.spyOn(Buffer, 'concat');
    try {
      const page = await readJsonlPageWithOffsets<{ i: number }>(p, 2);

      expect(page.entries.map(({ record }) => record.i)).toEqual([1, 2]);
      expect(concat.mock.calls.length).toBeLessThanOrEqual(2);

      concat.mockClear();
      const window = await readJsonlWindow<{ i: number }>(p, 1, 2);
      expect(window.records.map((record) => record.i)).toEqual([1, 2]);
      expect(concat.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      concat.mockRestore();
    }
  });

  it('reads the page containing a parsed-record index in one bounded window', async () => {
    const p = path.join(tmpDir, 'indexed-log.jsonl');
    const pad = '中'.repeat(4_000);
    const rows = Array.from({ length: 30 }, (_, i) => JSON.stringify({ i, text: `${i}:${pad}` }));
    rows.splice(7, 0, '{malformed');
    fs.writeFileSync(p, rows.join('\n') + '\n', 'utf8');

    const targetPage = await readJsonlWindow<{ i: number }>(p, 20, 10);
    const previousPage = await readJsonlPage<{ i: number }>(p, 10, targetPage.previousCursor);

    expect(targetPage.records.map((row) => row.i)).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    expect(previousPage.records.map((row) => row.i)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  // A quoted message is located by id. The single pass must land on exactly
  // the page the index reader returns for that record, across malformed and
  // blank lines, CRLF endings, records spanning read chunks, a tombstoned
  // duplicate, page boundaries and an unterminated final record.
  it('finds the page holding the first live matching record in one pass, identical to its index page', async () => {
    const p = path.join(tmpDir, 'quoted.jsonl');
    const pad = '中🙂'.repeat(12_000);
    const lines: string[] = [];
    for (let i = 0; i < 37; i++) {
      lines.push(JSON.stringify({ id: `m${i}`, text: i % 5 === 0 ? pad : `row ${i}` }));
      if (i === 3) lines.push('{malformed');
      if (i === 8) lines.push('   ');
    }
    lines.splice(12, 0, JSON.stringify({ id: 'm30', deleted_at: '2026-10-01T00:00:00Z' }));
    const body = lines.join('\r\n');
    fs.writeFileSync(p, body, 'utf8');
    // Independent oracle: parsed-record indexes in file order.
    const parsed = body.split('\n').map((line) => line.trim()).filter(Boolean)
      .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const live = (id: string) => (record: any) => record?.id === id && !record?.deleted_at;
    for (const limit of [1, 7, 10]) {
      for (const id of ['m0', 'm9', 'm10', 'm30', 'm36']) {
        const index = parsed.findIndex(live(id));
        const start = Math.floor(index / limit) * limit;
        expect(await readJsonlWindowAtMatch<any>(p, live(id), limit))
          .toEqual({ ...await readJsonlWindow<any>(p, start, limit), start, index });
      }
    }
    let projected = 0;
    const page = await readJsonlWindowAtMatch<any>(p, live('m36'), 10, (record) => { projected++; return { id: record.id }; });
    expect(page!.records.map((record) => record.id)).toEqual(['m29', 'm30', 'm31', 'm32', 'm33', 'm34', 'm35', 'm36']);
    expect(projected).toBe(8);
    expect(await readJsonlWindowAtMatch<any>(p, live('missing'), 10)).toBeNull();
    expect(await readJsonlWindowAtMatch<any>(path.join(tmpDir, 'absent.jsonl'), live('m0'), 10)).toBeNull();
  });

  it('continues forward at byte boundaries across large Unicode records and an unterminated tail', async () => {
    const p = path.join(tmpDir, 'forward-log.jsonl');
    const text = '中文🙂'.repeat(20_000);
    fs.writeFileSync(p, JSON.stringify({ i: 0, text }) + '\n{broken\n' +
      JSON.stringify({ i: 1, text }) + '\n' + JSON.stringify({ i: 2, text }));
    const first = await readJsonlWindow<{ i: number; text: string }>(p, 0, 1);
    const second = await readJsonlWindow<{ i: number; text: string }>(p, 0, 1, undefined, first.followingCursor!);
    const third = await readJsonlWindow<{ i: number; text: string }>(p, 0, 1, undefined, second.followingCursor!);
    expect([first.records[0].i, second.records[0].i, third.records[0].i]).toEqual([0, 1, 2]);
    expect(third.records[0].text).toBe(text);
    expect(third.followingCursor).toBeNull();
    expect((await readJsonlPage<{ i: number }>(p, 2, third.previousCursor)).records.map(row => row.i)).toEqual([0, 1]);
  });

  it('reads only the needed tail bytes of a large file, including an older page after new messages arrive', async () => {
    const p = path.join(tmpDir, 'large-paged.jsonl');
    const fd = fs.openSync(p, 'w');
    try {
      for (let i = 0; i < 1024; i++) fs.writeSync(fd, JSON.stringify({ i, text: 'x'.repeat(32768) }) + '\n');
    } finally { fs.closeSync(fd); }
    const size = fs.statSync(p).size;
    expect(size).toBeGreaterThan(32 * 1024 * 1024);
    const open = fs.promises.open.bind(fs.promises);
    const readFile = fs.promises.readFile.bind(fs.promises);
    let bytes = 0;
    let lowestPosition = size;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: any[]) => {
      const handle = await (open as any)(...args);
      if (String(args[0]) !== p) return handle;
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs: any[]) => {
        const [, , length, position] = readArgs;
        expect(length).toBeLessThanOrEqual(1024 * 1024);
        lowestPosition = Math.min(lowestPosition, position);
        const result = await read(...readArgs);
        bytes += result.bytesRead;
        expect(bytes, 'A small page must not scan or allocate the complete conversation').toBeLessThan(1024 * 1024);
        return result;
      };
      handle.readFile = async () => { throw new Error('Whole history read is forbidden'); };
      return handle;
    });
    const fileSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation((...args: any[]) => {
      if (String(args[0]) === p) throw new Error('Whole history read is forbidden');
      return (readFile as any)(...args);
    });
    syncBuiltinESMExports();
    try {
      const latest = await readJsonlPage<{ i: number }>(p, 10);
      expect(latest.records.map(r => r.i)).toEqual([1014, 1015, 1016, 1017, 1018, 1019, 1020, 1021, 1022, 1023]);
      expect(bytes).toBeGreaterThan(0);
      expect(lowestPosition).toBeGreaterThan(size - 1024 * 1024);
      fs.appendFileSync(p, JSON.stringify({ i: 1024, text: 'arrived later' }) + '\n');
      bytes = 0;
      lowestPosition = size;
      const older = await readJsonlPage<{ i: number }>(p, 10, latest.nextCursor);
      expect(older.records.map(r => r.i)).toEqual([1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012, 1013]);
      expect(bytes).toBeGreaterThan(0);
      expect(lowestPosition).toBeGreaterThan(latest.nextCursor! - 1024 * 1024);
      expect(older.nextCursor).toBeLessThan(latest.nextCursor!);
    } finally { openSpy.mockRestore(); fileSpy.mockRestore(); syncBuiltinESMExports(); }
  });

  it('preserves a huge Unicode record across chunks, malformed rows, CRLF and an unterminated tail', async () => {
    const p = path.join(tmpDir, 'unicode-pages.jsonl');
    const text = '开头😀\n\\(x^2\\) ' + '中文🚀'.repeat(200_000) + ' 完整结尾';
    const prefix = JSON.stringify({ i: 0, text: 'first' }) + '\r\n{malformed}\r\n\r\n';
    const wide = JSON.stringify({ i: 1, text });
    fs.writeFileSync(p, prefix + wide + '\r\n' + JSON.stringify({ i: 2, text: 'last' }));
    const tail = await readJsonlPage<{ i: number; text: string }>(p, 1);
    expect(tail.records).toEqual([{ i: 2, text: 'last' }]);
    expect(tail.nextCursor).toBe(Buffer.byteLength(prefix + wide + '\r\n'));
    const middle = await readJsonlPage<{ i: number; text: string }>(p, 1, tail.nextCursor);
    expect(middle.records).toEqual([{ i: 1, text }]);
    expect(middle.nextCursor).toBe(Buffer.byteLength(prefix));
    const first = await readJsonlPage(p, 1, middle.nextCursor);
    expect(first).toEqual({ records: [{ i: 0, text: 'first' }], nextCursor: null });
  });

  it('projects a search tail as it is read rather than retaining the entire raw window first', async () => {
    const p = path.join(tmpDir, 'projected-window.jsonl');
    const fd = fs.openSync(p, 'w');
    try {
      for (let i = 0; i < 100; i++) fs.writeSync(fd, JSON.stringify({ i, text: 'y'.repeat(65536) }) + '\n');
    } finally { fs.closeSync(fd); }
    const size = fs.statSync(p).size;
    const open = fs.promises.open.bind(fs.promises);
    let lastReadEnd = 0;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: any[]) => {
      const handle = await (open as any)(...args);
      if (String(args[0]) !== p) return handle;
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs: any[]) => {
        const result = await read(...readArgs);
        lastReadEnd = readArgs[3] + result.bytesRead;
        return result;
      };
      return handle;
    });
    syncBuiltinESMExports();
    try {
      const projected = await readJsonlWindow<{ i: number; text: string }>(p, 2, Number.MAX_SAFE_INTEGER, record => {
        if (record.i === 2) {
          expect(lastReadEnd).toBeGreaterThan(0);
          expect(lastReadEnd, 'Projection must begin before reading the rest of the source').toBeLessThan(size / 2);
        }
        return { i: record.i, text: 'preview' };
      });
      expect(projected.records).toEqual(Array.from({ length: 98 }, (_, i) => ({ i: i + 2, text: 'preview' })));
      expect(projected.previousCursor).toBeGreaterThan(0);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  });

  it('readJsonl skips malformed lines silently', async () => {
    const p = path.join(tmpDir, 'log.jsonl');
    fs.writeFileSync(p, '{"i":1}\n{not json\n{"i":2}\n\n{"i":3}\n');
    const all = await readJsonl(p);
    expect(all.map((r: any) => r.i)).toEqual([1, 2, 3]);
  });

  it('readJsonl returns [] on missing file', async () => {
    expect(await readJsonl(path.join(tmpDir, 'missing.jsonl'))).toEqual([]);
  });
});

describe('storage › appendJsonlAtomic', () => {
  it('returns durable UTF-8 byte ranges in append order without retaining message bodies', async () => {
    const p = path.join(tmpDir, 'receipts.jsonl');
    const messages = [{ text: '你好 🌊' }, { text: 'second' }, { text: '尾部' }];
    const results = await Promise.all(messages.map(message => appendJsonlAtomic(p, message, true)));
    results.sort((a, b) => a.msgIndex - b.msgIndex);
    const bytes = fs.readFileSync(p);
    const stat = fs.statSync(p);
    expect(results.map(result => result.msgIndex)).toEqual([0, 1, 2]);
    for (const [i, result] of results.entries()) {
      const source = result.source!;
      expect(JSON.parse(bytes.subarray(source.offset, source.offset + source.bytes).toString('utf8'))).toEqual(result.record);
      expect(source).toMatchObject({ kind: 'jsonl-append', dev: stat.dev, ino: stat.ino });
      expect(source.offset).toBe(i ? results[i - 1].source!.size : 0);
      expect(source.size).toBe(source.offset + source.bytes);
      expect(JSON.stringify(source)).not.toContain(result.record.text);
    }
  });
  it('returns monotonic msgIndex starting from 0 on fresh file', async () => {
    const p = path.join(tmpDir, 'log.jsonl');
    invalidateLineCount(p);
    const r0 = await appendJsonlAtomic(p, { i: 0 });
    const r1 = await appendJsonlAtomic(p, { i: 1 });
    const r2 = await appendJsonlAtomic(p, { i: 2 });
    expect(r0.msgIndex).toBe(0);
    expect(r1.msgIndex).toBe(1);
    expect(r2.msgIndex).toBe(2);
  });

  it('continues from existing file line count', async () => {
    const p = path.join(tmpDir, 'log.jsonl');
    fs.writeFileSync(p, '{"x":1}\n{"x":2}\n');
    invalidateLineCount(p);
    const r = await appendJsonlAtomic(p, { x: 3 });
    expect(r.msgIndex).toBe(2);
  });

  it('serializes concurrent appends — no duplicate indices', async () => {
    const p = path.join(tmpDir, 'log.jsonl');
    invalidateLineCount(p);
    const N = 50;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) => appendJsonlAtomic(p, { i }))
    );
    const indices = results.map((r) => r.msgIndex).sort((a, b) => a - b);
    expect(indices).toEqual(Array.from({ length: N }, (_, i) => i));
  });

  it('starts on a clean line after a crash left a partial row, keeping valid-record numbering', async () => {
    const p = path.join(tmpDir, 'torn.jsonl');
    fs.writeFileSync(p, '{"i":0}\n{"i":1,"text":"half a re');
    invalidateLineCount(p);
    const appended = await appendJsonlAtomic(p, { i: 2 }, true);
    expect(await readJsonl(p, 0)).toEqual([{ i: 0 }, { i: 2 }]);
    // The next read of this index must land on the same record it just wrote.
    expect(appended.msgIndex).toBe(1);
    expect((await readJsonlWindow(p, appended.msgIndex, 1)).records).toEqual([{ i: 2 }]);
    const bytes = fs.readFileSync(p);
    const source = appended.source!;
    expect(JSON.parse(bytes.subarray(source.offset, source.offset + source.bytes).toString('utf8'))).toEqual({ i: 2 });
    expect((await appendJsonlAtomic(p, { i: 3 })).msgIndex).toBe(2);
    expect(await readJsonl(p, 0)).toEqual([{ i: 0 }, { i: 2 }, { i: 3 }]);
  });

  it('keeps recovered message indexes stable after a cold reopen', async () => {
    const p = path.join(tmpDir, 'reopened-torn.jsonl');
    fs.writeFileSync(p, '{"i":0}\n{"i":1,"text":"partial');
    expect((await appendJsonlAtomic(p, { i: 2 })).msgIndex).toBe(1);
    // Restart and sync invalidate this cache; the preserved damaged row must
    // never become a message slot on the next cold append.
    for (const i of [3, 4]) {
      invalidateLineCount(p);
      const appended = await appendJsonlAtomic(p, { i }, true);
      expect(appended.msgIndex).toBe(i - 1);
      expect((await readJsonlWindow(p, appended.msgIndex, 1)).records).toEqual([{ i }]);
    }
    expect(await readJsonl(p, 0)).toEqual([{ i: 0 }, { i: 2 }, { i: 3 }, { i: 4 }]);
  });

  it('edits a recovered message by the same index used to read it', async () => {
    const p = path.join(tmpDir, 'edit-recovered.jsonl');
    const prefix = '{"i":0}\n{"i":1,"text":"partial';
    fs.writeFileSync(p, prefix);
    const appended = await appendJsonlAtomic(p, { i: 2 });
    expect(await rewriteJsonlLine<{ i: number; edited?: boolean }>(p, appended.msgIndex,
      record => record.i === 2 ? { ...record, edited: true } : null))
      .toEqual({ ok: true, record: { i: 2, edited: true } });
    expect(await readJsonl(p, 0)).toEqual([{ i: 0 }, { i: 2, edited: true }]);
    expect(fs.readFileSync(p, 'utf8').startsWith(prefix + '\n')).toBe(true);
  });

  it('counts only readable records across already terminated corruption and blank lines', async () => {
    const p = path.join(tmpDir, 'existing-corruption.jsonl');
    fs.writeFileSync(p, '\n{"i":0}\ninvalid\n  \n{"i":1}\n');
    const appended = await appendJsonlAtomic(p, { i: 2 });
    expect(appended.msgIndex).toBe(2);
    expect((await readJsonlWindow(p, appended.msgIndex, 1)).records).toEqual([{ i: 2 }]);
    expect(await rewriteJsonlLine(p, 3, record => record)).toMatchObject({ ok: false });
    expect(await readJsonl(p, 0)).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }]);
  });

  it('keeps a complete record that only lost its newline', async () => {
    const p = path.join(tmpDir, 'unterminated.jsonl');
    fs.writeFileSync(p, '{"i":0}\n{"i":1}');
    invalidateLineCount(p);
    expect((await appendJsonlAtomic(p, { i: 2 })).msgIndex).toBe(2);
    expect(await readJsonl(p, 0)).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }]);
    const blankTail = path.join(tmpDir, 'blank-tail.jsonl');
    fs.writeFileSync(blankTail, '{"i":0}\n   ');
    invalidateLineCount(blankTail);
    expect((await appendJsonlAtomic(blankTail, { i: 1 })).msgIndex).toBe(1);
    expect(await readJsonl(blankTail, 0)).toEqual([{ i: 0 }, { i: 1 }]);
  });

  it('does not touch a file that already ends cleanly or holds nothing', async () => {
    const clean = path.join(tmpDir, 'clean.jsonl');
    fs.writeFileSync(clean, '{"i":0}\n');
    invalidateLineCount(clean);
    await appendJsonlAtomic(clean, { i: 1 });
    expect(fs.readFileSync(clean, 'utf8')).toBe('{"i":0}\n{"i":1}\n');
    const empty = path.join(tmpDir, 'empty.jsonl');
    fs.writeFileSync(empty, '');
    invalidateLineCount(empty);
    await appendJsonlAtomic(empty, { i: 0 });
    expect(fs.readFileSync(empty, 'utf8')).toBe('{"i":0}\n');
  });

  it.each([false, true])('recovers the next append after a write failed part way (withSource=%s)', async withSource => {
    const p = path.join(tmpDir, `enospc-${withSource}.jsonl`);
    invalidateLineCount(p);
    expect((await appendJsonlAtomic(p, { i: 0 }, withSource)).msgIndex).toBe(0);
    const enospc = Object.assign(new Error('controlled disk full'), { code: 'ENOSPC' });
    const fail = async () => { fs.appendFileSync(p, '{"i":1,"text":"half'); throw enospc; };
    const open = fs.promises.open.bind(fs.promises);
    const spy = withSource
      ? vi.spyOn(fs.promises, 'open').mockImplementationOnce((async (...args: any[]) => {
        const handle = await (open as any)(...args);
        handle.writeFile = fail;
        return handle;
      }) as any)
      : vi.spyOn(fs.promises, 'appendFile').mockImplementationOnce(fail as any);
    syncBuiltinESMExports();
    try { await expect(appendJsonlAtomic(p, { i: 1 }, withSource)).rejects.toMatchObject({ code: 'ENOSPC' }); }
    finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect((await appendJsonlAtomic(p, { i: 2 }, withSource)).msgIndex).toBe(1);
    expect(await readJsonl(p, 0)).toEqual([{ i: 0 }, { i: 2 }]);
  });

  it('invalidateLineCount forces recount from disk', async () => {
    const p = path.join(tmpDir, 'log.jsonl');
    invalidateLineCount(p);
    await appendJsonlAtomic(p, { i: 0 });
    // External truncation (e.g. file was rotated)
    fs.writeFileSync(p, '');
    invalidateLineCount(p);
    const r = await appendJsonlAtomic(p, { i: 1 });
    expect(r.msgIndex).toBe(0);
  });
});

describe('storage › immutable append receipt reads', () => {
  it('reads the exact Unicode/formula record after later appends without substituting the next row', async () => {
    const file = path.join(tmpDir, 'receipt-read.jsonl');
    const first = { id: 'first', text: '完整记录 $x^2$\n🌊'.repeat(256) };
    const second = { id: 'second', text: 'unrelated later task' };
    const one = await appendJsonlAtomic(file, first, true);
    const two = await appendJsonlAtomic(file, second, true);
    expect(await readJsonlAppendRecord(one.source!)).toEqual(first);
    expect(await readJsonlAppendRecord(two.source!)).toEqual(second);
  });

  it.each(['replace', 'truncate', 'delete', 'same-inode edit'])(
    'rejects a receipt after %s instead of reading another task', async failure => {
      const file = path.join(tmpDir, 'receipt-stale.jsonl');
      const original = { id: 'message', text: 'original' };
      const replacement = { id: 'message', text: 'changed!' };
      const { source } = await appendJsonlAtomic(file, original, true);
      if (failure === 'replace') {
        fs.writeFileSync(`${file}.new`, JSON.stringify(replacement) + '\n');
        fs.renameSync(`${file}.new`, file);
      } else if (failure === 'truncate') {
        fs.truncateSync(file, 0);
      } else if (failure === 'delete') {
        fs.unlinkSync(file);
      } else {
        const inode = fs.statSync(file).ino;
        fs.writeFileSync(file, JSON.stringify(replacement) + '\n');
        fs.utimesSync(file, new Date(), new Date(source!.mtime + 5000));
        expect(fs.statSync(file).ino).toBe(inode);
        expect(fs.statSync(file).size).toBe(source!.size);
      }
      await expect(readJsonlAppendRecord(source!)).rejects.toThrow();
    },
  );

  it.each([
    { label: 'negative offset', override: { offset: -1 } },
    { label: 'unsafe offset', override: { offset: Number.MAX_SAFE_INTEGER + 1 } },
    { label: 'empty range', override: { bytes: 0 } },
    { label: 'mismatched end', override: { size: 1 } },
  ])('rejects a corrupt $label without returning stored content', async ({ override }) => {
    const file = path.join(tmpDir, 'receipt-corrupt.jsonl');
    const { source } = await appendJsonlAtomic(file, { text: 'private fixture body' }, true);
    await expect(readJsonlAppendRecord({ ...source!, ...override })).rejects.toThrow();
  });
});
