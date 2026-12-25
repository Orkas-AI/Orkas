import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import fsDefault, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';

import { makeMinimalPdf } from '../../fixtures/make-minimal-pdf';
import { makeMinimalDocx } from '../../fixtures/make-minimal-docx';
import { makeMinimalXlsx, makeMinimalPptx } from '../../fixtures/make-minimal-office';

const loggerMocks = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: loggerMocks.info,
    warn: loggerMocks.warn,
    error: vi.fn(),
  }),
}));

const UID = 'u-fi-001';

let tmpDir: string;
let prevWs: string | undefined;
let prevHome: string | undefined;
let prevGuard: string | undefined;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-file-indexer-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  prevHome = process.env.HOME;
  prevGuard = process.env.ORKAS_TCC_GUARD_FORCE;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  delete process.env.ORKAS_TCC_GUARD_FORCE;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevGuard === undefined) delete process.env.ORKAS_TCC_GUARD_FORCE;
  else process.env.ORKAS_TCC_GUARD_FORCE = prevGuard;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadMod() {
  return import('../../../src/main/features/file_indexer');
}

function userFileCacheRoot(): string {
  return path.join(tmpDir, UID, 'local', 'file_cache');
}

function writeWorkspaceFile(name: string, body: Buffer | string): string {
  const abs = path.join(tmpDir, name);
  fs.writeFileSync(abs, typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
  return abs;
}

function attachmentFile(cid: string, name: string, body: Buffer | string): string {
  const dir = path.join(tmpDir, UID, 'cloud', 'chat_attachments', cid);
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, name);
  fs.writeFileSync(abs, typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
  return abs;
}

async function makePng(): Promise<Buffer> {
  const { Jimp } = await import('jimp' as any);
  const img: any = new Jimp({ width: 120, height: 120, color: 0xAACCEEFF });
  return await img.getBuffer('image/png');
}

describe('file_indexer › non-text sources', () => {
  it.each([
    ['ZIP', 'archive'],
    ['MP4', 'video'], ['webm', 'video'], ['mov', 'video'], ['m4v', 'video'], ['ogv', 'video'],
    ['mp3', 'audio'], ['wav', 'audio'], ['ogg', 'audio'], ['opus', 'audio'],
    ['m4a', 'audio'], ['aac', 'audio'], ['flac', 'audio'],
  ])('keeps %s bytes out of text reads and the extraction cache', async (ext, kind) => {
    const m = await loadMod();
    const bytes = Buffer.from('\0\0ftypisom\0binary-media-sentinel');
    const abs = attachmentFile('reference-chat', `source.${ext}`, bytes);
    expect(m.kindOf(abs)).toBe(kind);
    expect(await m.statFile(UID, abs)).toMatchObject({ kind, bytes: bytes.length, source: 'attachment', cid: 'reference-chat' });
    expect((await m.statFile(UID, abs)).totalChars).toBeUndefined();
    await expect(m.readRange(UID, abs)).rejects.toThrow(m.NoTextError);
    await expect(m.getExtractedText(UID, abs)).rejects.toThrow(m.NoTextError);
    expect(m.getCachedMeta(UID, abs)).toBeNull();
    const cacheDir = path.join(userFileCacheRoot(), crypto.createHash('sha1').update(abs).digest('hex').slice(0, 16));
    expect(fs.existsSync(cacheDir)).toBe(false);
    expect(fs.readFileSync(abs)).toEqual(bytes);
  });

  it('ignores a legacy text cache for an unchanged MP4 source', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('reference.mp4', '\0legacy-media-sentinel');
    const dir = path.join(userFileCacheRoot(), crypto.createHash('sha1').update(abs).digest('hex').slice(0, 16));
    const st = fs.statSync(abs);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      absPath: abs, mtime: st.mtimeMs, size: st.size, kind: 'text', source: 'workspace',
      totalChars: st.size, cacheVersion: m.EXTRACT_CACHE_VERSION, lastAccessed: Date.now(),
    }));
    expect(m.getCachedMeta(UID, abs)).toBeNull();
    expect(await m.statFile(UID, abs)).toMatchObject({ kind: 'video' });
    await expect(m.readRange(UID, abs)).rejects.toThrow(m.NoTextError);
  });
});

describe('file_indexer › statFile', () => {
  it('logs only masked account and path references when materialising', async () => {
    const m = await loadMod();
    loggerMocks.info.mockClear();
    const abs = writeWorkspaceFile('private-customer-filename.md', 'private body');
    await m.statFile(UID, abs);

    expect(loggerMocks.info).toHaveBeenCalledWith('materialise', expect.objectContaining({
      user_id: 'u-***01',
      kind: 'text',
      chars: 12,
      path: expect.objectContaining({ domain: 'absolute', ext: '.md' }),
    }));
    const serialized = JSON.stringify(loggerMocks.info.mock.calls);
    expect(serialized).not.toContain(UID);
    expect(serialized).not.toContain(tmpDir);
    expect(serialized).not.toContain('private-customer-filename.md');
    expect(serialized).not.toContain('private body');
  });

  it('returns totalChars for text', async () => {
    const m = await loadMod();
    const body = 'line one\nline two\nline three';
    const abs = writeWorkspaceFile('notes.md', body);
    const meta = await m.statFile(UID, abs);
    expect(meta.kind).toBe('text');
    expect(meta.totalChars).toBe(body.length);
    expect(meta.source).toBe('workspace');
  });

  it('returns source=attachment + cid for paths under chat_attachments', async () => {
    const m = await loadMod();
    const abs = attachmentFile('conv-abc', 'a.md', 'hello');
    const meta = await m.statFile(UID, abs);
    expect(meta.source).toBe('attachment');
    expect(meta.cid).toBe('conv-abc');
  });

  it('extracts pdf and records totalChars', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('deck.pdf', makeMinimalPdf(['Alpha', 'Bravo']));
    const meta = await m.statFile(UID, abs);
    expect(meta.kind).toBe('pdf');
    expect(meta.totalChars).toBeGreaterThan(0);
  });

  it('throws NoTextError for image kind', async () => {
    const m = await loadMod();
    const png = await makePng();
    const abs = writeWorkspaceFile('chart.png', png);
    await expect(m.statFile(UID, abs)).rejects.toThrowError(m.NoTextError);
  });

  it('flags extractionEmpty when pdfjs yields no text on any page', async () => {
    const m = await loadMod();
    // All-empty content streams → pdfjs extracts '' per page (the font-mapping
    // failure mode); total_chars is still non-zero from the page delimiters.
    const abs = writeWorkspaceFile('scanlike.pdf', makeMinimalPdf(['', '']));
    const meta = await m.statFile(UID, abs);
    expect(meta.kind).toBe('pdf');
    expect(meta.extractionEmpty).toBe(true);
    expect(meta.totalChars).toBeGreaterThan(0);
  });

  it('does NOT flag extractionEmpty when at least one page has text', async () => {
    const m = await loadMod();
    // One blank page + one with text → legit sparse PDF, must not be flagged
    // (guards `.every`, not `.some`).
    const abs = writeWorkspaceFile('mixed.pdf', makeMinimalPdf(['', 'Bravo']));
    const meta = await m.statFile(UID, abs);
    expect(meta.extractionEmpty).toBeFalsy();
  });
});

describe('file_indexer › getCachedMeta (peek)', () => {
  it('returns null when no cache exists', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('fresh.pdf', makeMinimalPdf(['X']));
    expect(m.getCachedMeta(UID, abs)).toBeNull();
  });

  it('returns totalChars after stat/extract', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('cached.pdf', makeMinimalPdf(['One', 'Two']));
    await m.statFile(UID, abs);
    const cached = m.getCachedMeta(UID, abs);
    expect(cached).not.toBeNull();
    expect(cached!.totalChars).toBeGreaterThan(0);
  });

  it('returns null for image (never cached)', async () => {
    const m = await loadMod();
    const png = await makePng();
    const abs = writeWorkspaceFile('chart.png', png);
    expect(m.getCachedMeta(UID, abs)).toBeNull();
  });

  it('returns null when source mtime has drifted', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('shifting.pdf', makeMinimalPdf(['A']));
    await m.statFile(UID, abs);
    await new Promise((r) => setTimeout(r, 10));
    fs.writeFileSync(abs, makeMinimalPdf(['B']));
    expect(m.getCachedMeta(UID, abs)).toBeNull();
  });
});

describe('file_indexer › readRange on text', () => {
  it('returns whole file when range omitted', async () => {
    const m = await loadMod();
    const body = 'alpha\nbeta\ngamma';
    const abs = writeWorkspaceFile('a.txt', body);
    const r = await m.readRange(UID, abs);
    expect(r.content).toBe(body);
    expect(r.range).toEqual({ charStart: 0, charEnd: body.length });
    expect(r.meta.totalChars).toBe(body.length);
  });

  it('slices by charStart/charEnd', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('b.txt', 'abcdefghij');
    const r = await m.readRange(UID, abs, { charStart: 2, charEnd: 7 });
    expect(r.content).toBe('cdefg');
    expect(r.range).toEqual({ charStart: 2, charEnd: 7 });
  });

  it('clamps charEnd to total_chars without error', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('c.txt', 'xy');
    const r = await m.readRange(UID, abs, { charEnd: 999 });
    expect(r.content).toBe('xy');
    expect(r.range).toEqual({ charStart: 0, charEnd: 2 });
  });

  it('returns empty slice when charStart >= total_chars', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('d.txt', 'short');
    const r = await m.readRange(UID, abs, { charStart: 10 });
    expect(r.content).toBe('');
    expect(r.range).toEqual({ charStart: 5, charEnd: 5 });
  });

  it('streams bounded reads above 4 MiB without corrupting UTF-8 or line ranges', async () => {
    // Put a 4-byte UTF-8 character across Node's default 64 KiB stream-chunk
    // boundary, then make the source large enough to select the streaming path.
    const firstLine = `${'a'.repeat(65_535)}😀`;
    const targetLine = '需要保留的目标行🙂';
    const body = `${firstLine}\n${targetLine}\n${'z'.repeat(4 * 1024 * 1024)}`;
    const abs = writeWorkspaceFile('large-utf8.log', body);
    const streamSpy = vi.spyOn(fsDefault, 'createReadStream');
    syncBuiltinESMExports();

    try {
      const m = await loadMod();
      await m.statFile(UID, abs);
      streamSpy.mockClear();
      const charStart = firstLine.length - 3;
      const charEnd = firstLine.length + 4;
      const chars = await m.readRange(UID, abs, { charStart, charEnd });
      expect(chars.content).toBe(body.slice(charStart, charEnd));
      expect(chars.range).toEqual({ charStart, charEnd });
      expect(chars.startLine).toBe(1);
      expect(chars.sourceHash).toBe(
        `sha256:${crypto.createHash('sha256').update(body, 'utf8').digest('hex')}`,
      );
      expect(streamSpy.mock.calls.some(([file]) => file === abs)).toBe(true);

      streamSpy.mockClear();
      const line = await m.readRange(UID, abs, { lineStart: 2, lineEnd: 2 });
      expect(line.content).toBe(targetLine);
      expect(line.startLine).toBe(2);
      expect(line.range).toEqual({
        charStart: firstLine.length + 1,
        charEnd: firstLine.length + 1 + targetLine.length,
      });
      expect(streamSpy.mock.calls.some(([file]) => file === abs)).toBe(true);

      streamSpy.mockClear();
      const full = await m.readRange(UID, abs);
      expect(full.content).toBe(body);
      expect(streamSpy.mock.calls.some(([file]) => file === abs)).toBe(false);
    } finally {
      streamSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(['char', 'line'] as const)('bounds a %s page below 4 MiB and reuses streamed metadata', async (unit) => {
    const prefix = 'header\n';
    const selected = 'a'.repeat(65_528) + '🙂' + '中文\n'.repeat(30_000) + 'z'.repeat(700_000);
    const body = prefix + selected + '\nTAIL';
    const abs = writeWorkspaceFile('bounded.txt', body);
    const hash = `sha256:${crypto.createHash('sha256').update(body, 'utf8').digest('hex')}`;
    const streamSpy = vi.spyOn(fsDefault, 'createReadStream');
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    syncBuiltinESMExports();
    try {
      const m = await loadMod();
      const request = unit === 'char'
        ? { charStart: prefix.length, charEnd: prefix.length + selected.length }
        : { lineStart: 2, lineEnd: 30_002 };
      const first = await m.readRange(UID, abs, { ...request, maxContentChars: 100_000 });
      expect(first.content.length).toBeLessThanOrEqual(100_000);
      expect(first.content).toBe(selected.slice(0, 100_000));
      expect(first.range).toEqual({ charStart: prefix.length, charEnd: prefix.length + 100_000 });
      expect(first.requestedCharEnd).toBe(prefix.length + selected.length);
      expect(first.meta.totalChars).toBe(body.length);
      expect(first.sourceHash).toBe(hash);
      // A bounded request must not take the old whole-file fast path, including
      // during first-use metadata preparation. Later pages reuse the hash.
      expect(readSpy.mock.calls.filter(([file]) => file === abs)).toHaveLength(0);
      expect(streamSpy.mock.calls.filter(([file]) => file === abs)).toHaveLength(2);
      streamSpy.mockClear();
      const next = await m.readRange(UID, abs, {
        charStart: first.range.charEnd, charEnd: first.requestedCharEnd, maxContentChars: 100_000,
      });
      expect(next.content).toBe(selected.slice(100_000, 200_000));
      expect(next.requestedCharEnd).toBe(first.requestedCharEnd);
      expect(next.sourceHash).toBe(hash);
      const streams = streamSpy.mock.results.map(result => result.value as fs.ReadStream);
      expect(streams).toHaveLength(1);
      expect(streams[0].bytesRead).toBeLessThan(Buffer.byteLength(body));
      expect(streams[0].closed).toBe(true);
      expect(readSpy.mock.calls.filter(([file]) => file === abs)).toHaveLength(0);

      fs.appendFileSync(abs, '!');
      streamSpy.mockClear();
      const changed = await m.readRange(UID, abs, { maxContentChars: 100_000 });
      expect(changed.meta.totalChars).toBe(body.length + 1);
      expect(changed.requestedCharEnd).toBe(body.length + 1);
      expect(changed.sourceHash).not.toBe(hash);
      expect(streamSpy.mock.calls.filter(([file]) => file === abs)).toHaveLength(2);
    } finally {
      streamSpy.mockRestore();
      readSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each([
    [{ charStart: 2, charEnd: 99, maxContentChars: 0 }, '', 2, 8, 1],
    [{ charStart: 99, maxContentChars: 3 }, '', 8, 8, 3],
    [{ lineStart: 2, lineEnd: 99, maxContentChars: 2 }, 'cd', 3, 8, 2],
    [{ lineStart: 99, lineEnd: 100, maxContentChars: 2 }, '', 8, 8, 3],
  ])('keeps requested and delivered ends distinct at empty/EOF boundaries (%j)', async (request, content, start, requestedEnd, line) => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('edge.txt', 'ab\ncde\nf');
    const result = await m.readRange(UID, abs, request);
    expect(result.content).toBe(content);
    expect(result.range).toEqual({ charStart: start, charEnd: start + content.length });
    expect(result.requestedCharEnd).toBe(requestedEnd);
    expect(result.startLine).toBe(line);
  });
});

describe('file_indexer › source changes during a text read', () => {
  it.each([false, true])('invalidates same-size timestamp-preserving saves (legacy cache: %s)', async (legacy) => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('preserved-date.csv', 'A,100\n');
    const stamp = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(abs, stamp, stamp);
    await m.readRange(UID, abs);
    if (legacy) {
      const metaFile = path.join(userFileCacheRoot(), fs.readdirSync(userFileCacheRoot())[0], 'meta.json');
      const old = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      delete old.ctime;
      fs.writeFileSync(metaFile, JSON.stringify(old));
    }
    const before = fs.statSync(abs);
    await new Promise(resolve => setTimeout(resolve, 10));
    const expected = '中,2\n';
    fs.writeFileSync(abs, expected);
    fs.utimesSync(abs, stamp, stamp);
    const after = fs.statSync(abs);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
    const result = await m.readRange(UID, abs);
    expect(result.content).toBe(expected);
    expect(result.meta.totalChars).toBe(expected.length);
    expect(result.sourceHash).toBe(`sha256:${crypto.createHash('sha256').update(expected).digest('hex')}`);
    expect(fs.readFileSync(abs, 'utf8')).toBe(expected);
  });

  it('revalidates a same-size timestamp-preserving save during the first analysis', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('first-preserved-date.csv', 'A,100\n');
    const stamp = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(abs, stamp, stamp);
    const expected = '中,2\n';
    const originalRead = fs.promises.readFile;
    let changed = false;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await originalRead(file, options);
      if (String(file) === abs && !changed) {
        changed = true;
        await new Promise(resolve => setTimeout(resolve, 10));
        fs.writeFileSync(abs, expected);
        fs.utimesSync(abs, stamp, stamp);
      }
      return body;
    });
    try {
      const result = await m.readRange(UID, abs);
      expect(changed).toBe(true);
      expect(result.content).toBe(expected);
      expect(result.meta.totalChars).toBe(expected.length);
      expect(result.sourceHash).toBe(`sha256:${crypto.createHash('sha256').update(expected).digest('hex')}`);
    } finally { spy.mockRestore(); }
  });

  it('rebuilds an existing false-empty cache when a populated source is retried', async () => {
    const m = await loadMod();
    const text = 'id,value\nA,100\nB,200\n';
    const abs = writeWorkspaceFile('prior-failure.csv', text);
    await m.statFile(UID, abs);
    const metaFile = path.join(userFileCacheRoot(), fs.readdirSync(userFileCacheRoot())[0], 'meta.json');
    const poisoned = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    poisoned.totalChars = 0;
    delete poisoned.sourceHash;
    delete poisoned.utf8Valid;
    fs.writeFileSync(metaFile, JSON.stringify(poisoned));
    expect((await m.statFile(UID, abs)).totalChars).toBe(text.length);
    expect(fs.readFileSync(abs, 'utf8')).toBe(text);
  });

  it.each(['EIO', 'EACCES'])('does not cache a failed %s analysis as an empty source', async (code) => {
    const m = await loadMod();
    const text = 'id,value\nA,100\nB,200\n';
    const abs = writeWorkspaceFile('unreadable.csv', text);
    const originalRead = fs.promises.readFile;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      if (String(file) === abs) throw Object.assign(new Error('Controlled analysis failure'), { code });
      return originalRead(file, options);
    });
    try {
      await expect(m.statFile(UID, abs)).rejects.toMatchObject({ code });
      expect(m.getCachedMeta(UID, abs)).toBeNull();
    } finally { spy.mockRestore(); }
    expect((await m.statFile(UID, abs)).totalChars).toBe(text.length);
    expect(fs.readFileSync(abs, 'utf8')).toBe(text);
    expect((await m.statFile(UID, writeWorkspaceFile('empty.csv', ''))).totalChars).toBe(0);
  });

  it.each(['readRange', 'statFile'] as const)(
    'revalidates the first %s analysis after an editor save, including a concurrent cache rebuild',
    async (entry) => {
      const m = await loadMod();
      const abs = writeWorkspaceFile('first-read.csv', 'id,value\nA,1\n');
      const expected = 'id,value\nA,100\nB,200\nC,300\n';
      const originalRead = fs.promises.readFile;
      let changed = false;
      const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
        const body = await originalRead(file, options);
        if (String(file) === abs && !changed) {
          changed = true;
          fs.writeFileSync(abs, expected);
          const at = new Date(Date.now() + 10_000);
          fs.utimesSync(abs, at, at);
          // A second reader has already prepared the current revision before
          // the first reader's old analysis is allowed to finish.
          await m.readRange(UID, abs);
        }
        return body;
      });
      try {
        const result = await m[entry](UID, abs);
        expect(changed).toBe(true);
        expect('meta' in result ? result.meta.totalChars : result.totalChars).toBe(expected.length);
        const current = await m.readRange(UID, abs);
        const expectedHash = `sha256:${crypto.createHash('sha256').update(expected).digest('hex')}`;
        if ('content' in result) {
          expect(result.content).toBe(expected);
          expect(result.sourceHash).toBe(expectedHash);
        }
        expect(current.content).toBe(expected);
        expect(current.sourceHash).toBe(expectedHash);
        expect(fs.readFileSync(abs, 'utf8')).toBe(expected);
      } finally { spy.mockRestore(); }
    },
  );

  it.each([undefined, 'gb18030'])(
    'rejects a mixed-version page after cached metadata was prepared (encoding: %s)',
    async (encoding) => {
      const m = await loadMod();
      const abs = writeWorkspaceFile('saved-page.csv', 'id,value\nA,1\n');
      await m.readRange(UID, abs);
      const expected = 'id,value\nA,100\nB,200\nC,300\n';
      const originalRead = fs.promises.readFile;
      let changed = false;
      const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
        // Replace immediately before the page read. In the decoded path this
        // is its full validity/length scan; both must bind to one source.
        if (String(file) === abs && !changed) {
          changed = true;
          fs.writeFileSync(abs, expected);
          const at = new Date(Date.now() + 10_000);
          fs.utimesSync(abs, at, at);
        }
        return originalRead(file, options);
      });
      try {
        await expect(m.readRange(UID, abs, { encoding })).rejects.toThrow('file changed while preparing text metadata');
        expect(changed).toBe(true);
      } finally { spy.mockRestore(); }
      const recovered = await m.readRange(UID, abs, { encoding });
      expect(recovered.content).toBe(expected);
      expect(recovered.meta.totalChars).toBe(expected.length);
      expect(fs.readFileSync(abs, 'utf8')).toBe(expected);
    },
  );

  it('bounds first-use recovery while an editor keeps saving and recovers after saves stop', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('changing.csv', 'id,value\nA,1\n');
    const originalRead = fs.promises.readFile;
    let saves = 0;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await originalRead(file, options);
      if (String(file) === abs) {
        saves++;
        fs.writeFileSync(abs, `id,value\nA,${saves}\n${'B,2\n'.repeat(saves)}`);
        const at = new Date(Date.now() + saves * 10_000);
        fs.utimesSync(abs, at, at);
      }
      return body;
    });
    try {
      await expect(m.readRange(UID, abs)).rejects.toThrow('file changed while preparing text metadata');
      expect(saves).toBe(3);
    } finally { spy.mockRestore(); }
    const expected = fs.readFileSync(abs, 'utf8');
    const recovered = await m.readRange(UID, abs);
    expect(recovered.content).toBe(expected);
    expect(recovered.sourceHash).toBe(`sha256:${crypto.createHash('sha256').update(expected).digest('hex')}`);
  });
});

describe('file_indexer › non-UTF-8 text', () => {
  // Bytes are written out by hand from the published code tables, so the oracle
  // does not depend on the decoder under test.
  it.each([
    ['gb18030', [0xD6, 0xD0, 0xCE, 0xC4], '中文'],
    ['gb18030', [0x95, 0x32, 0x82, 0x36], '\u{20000}'],
    ['big5', [0xA4, 0xA4, 0xA4, 0xE5], '中文'],
    ['shift_jis', [0x93, 0xFA, 0x96, 0x7B, 0x8C, 0xEA], '日本語'],
    ['euc-kr', [0xC7, 0xD1, 0xB1, 0xDB], '한글'],
    ['utf-16le', [0x2D, 0x4E, 0x87, 0x65], '中文'],
    ['utf-16le', [0xFF, 0xFE, 0x2D, 0x4E, 0x87, 0x65], '中文'],
    ['utf-16be', [0x4E, 0x2D, 0x65, 0x87], '中文'],
    ['windows-1252', [0x45, 0xE9, 0x80], 'Eé€'],
  ])('decodes %s bytes %j as the authored text and leaves the source alone', async (encoding, bytes, text) => {
    const m = await loadMod();
    const source = Buffer.from(bytes);
    const abs = writeWorkspaceFile('legacy.csv', source);
    const result = await m.readRange(UID, abs, { encoding });
    expect(result.content).toBe(text);
    expect(result.encoding).toBe(encoding);
    expect(result.meta.totalChars).toBe(text.length);
    expect(result.range).toEqual({ charStart: 0, charEnd: text.length });
    // A decoded view is not editable source: no hash may stand in for its bytes.
    expect(result.sourceHash).toBeUndefined();
    expect(result.notUtf8).toBeUndefined();
    expect(fs.readFileSync(abs)).toEqual(source);
  });

  it('keeps no decoded copy on disk', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('legacy.csv', Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]));
    await m.readRange(UID, abs, { encoding: 'gb18030' });
    const cached = fs.readdirSync(userFileCacheRoot(), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => entry.name);
    expect(cached).toEqual(['meta.json']);
    expect(fs.readdirSync(tmpDir).filter(name => name.includes('legacy'))).toEqual(['legacy.csv']);
  });

  it('pages a large file by character and line across a stream-chunk boundary', async () => {
    // One ASCII byte shifts every two-byte GBK character so one straddles the
    // default 64 KiB stream chunk; the source is large enough to select streaming.
    const row = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0x0A]);
    const rowCount = Math.ceil((4 * 1024 * 1024) / row.length) + 10;
    const source = Buffer.concat([Buffer.from('a'), Buffer.alloc(rowCount * row.length, row)]);
    const expected = `a${'中文\n'.repeat(rowCount)}`;
    const abs = writeWorkspaceFile('large-gbk.csv', source);
    const streamSpy = vi.spyOn(fsDefault, 'createReadStream');
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    syncBuiltinESMExports();
    try {
      const m = await loadMod();
      await m.statFile(UID, abs);
      streamSpy.mockClear();
      const charStart = 40_000;
      const chars = await m.readRange(UID, abs, { encoding: 'gb18030', charStart, charEnd: charStart + 90_000, maxContentChars: 100_000 });
      expect(chars.content).toBe(expected.slice(charStart, charStart + 90_000));
      expect(chars.meta.totalChars).toBe(expected.length);
      expect(chars.startLine).toBe(expected.slice(0, charStart).split('\n').length);
      expect(chars.content).not.toContain('�');
      // Bounded pages stream the source rather than holding it in memory, and
      // every stream is released once the page is delivered.
      expect(readSpy.mock.calls.filter(([file]) => file === abs)).toHaveLength(0);
      const streams = streamSpy.mock.results.map(result => result.value as fs.ReadStream);
      expect(streams.length).toBeGreaterThan(0);
      for (const stream of streams) expect(stream.closed).toBe(true);

      const lines = await m.readRange(UID, abs, { encoding: 'gb18030', lineStart: 30_000, lineEnd: 30_001, maxContentChars: 100_000 });
      expect(lines.content).toBe('中文\n中文');
      expect(lines.startLine).toBe(30_000);
    } finally {
      streamSpy.mockRestore();
      readSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('refuses a whole file when any later byte is invalid, even for an earlier page', async () => {
    const m = await loadMod();
    const source = Buffer.alloc(5 * 1024 * 1024, 0x61);
    source[source.length - 1] = 0xFF;
    const abs = writeWorkspaceFile('late-invalid.csv', source);
    const streamSpy = vi.spyOn(fsDefault, 'createReadStream');
    syncBuiltinESMExports();
    try {
      const mod = await loadMod();
      const read = mod.readRange(UID, abs, { encoding: 'gb18030', charStart: 0, charEnd: 10, maxContentChars: 100 });
      await expect(read).rejects.toBeInstanceOf(m.TextEncodingMismatchError);
      await expect(read).rejects.toMatchObject({ encoding: 'gb18030' });
      for (const result of streamSpy.mock.results) expect((result.value as fs.ReadStream).closed).toBe(true);
    } finally {
      streamSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('refuses an incomplete final character when the stream ends', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('odd-utf16.txt', Buffer.from([0x2D, 0x4E, 0x87]));
    await expect(m.readRange(UID, abs, { encoding: 'utf-16le' })).rejects.toBeInstanceOf(m.TextEncodingMismatchError);
  });

  it.each([
    ['plain UTF-8', Buffer.from('中文 and text\n'), false],
    ['UTF-8 with a byte-order mark', Buffer.from('﻿中文'), false],
    ['an authored replacement character', Buffer.from('a�b'), false],
    ['an empty file', Buffer.alloc(0), false],
    ['GBK bytes', Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]), true],
    ['UTF-16 with a byte-order mark', Buffer.from([0xFF, 0xFE, 0x2D, 0x4E]), true],
    ['a truncated final character', Buffer.from([0x61, 0xE4, 0xB8]), true],
    ['an overlong sequence', Buffer.from([0xC0, 0x80]), true],
    ['an encoded surrogate', Buffer.from([0xED, 0xA0, 0x80]), true],
    ['an authored replacement character beside a bad byte', Buffer.concat([Buffer.from('�'), Buffer.from([0xFF])]), true],
  ])('flags whether a plain read of %s is valid UTF-8', async (_label, source, invalid) => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('checked.txt', source);
    const result = await m.readRange(UID, abs);
    expect(!!result.notUtf8).toBe(invalid);
    expect(result.encoding).toBeUndefined();
  });

  it.each([
    ['a late bad byte', () => { const b = Buffer.alloc(5 * 1024 * 1024, 0x61); b[b.length - 1] = 0xFF; return b; }, true],
    ['an authored replacement character', () => Buffer.concat([Buffer.alloc(5 * 1024 * 1024, 0x61), Buffer.from('�')]), false],
  ])('flags a streamed source with %s correctly', async (_label, build, invalid) => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('streamed.log', build());
    const result = await m.readRange(UID, abs, { charStart: 0, charEnd: 5, maxContentChars: 10 });
    expect(result.content).toBe('aaaaa');
    expect(!!result.notUtf8).toBe(invalid);
  });

  it('drops the flag once the file is rewritten as UTF-8, and the reverse', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('edited.csv', Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]));
    expect((await m.readRange(UID, abs)).notUtf8).toBe(true);
    fs.writeFileSync(abs, Buffer.from('中文 fixed'));
    expect((await m.readRange(UID, abs)).notUtf8).toBeUndefined();
    fs.writeFileSync(abs, Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0xD6, 0xD0]));
    expect((await m.readRange(UID, abs)).notUtf8).toBe(true);
  });

  it('upgrades a cache written before the flag existed, once, without losing its hash', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('old-cache.csv', Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]));
    const first = await m.readRange(UID, abs);
    const metaFile = fs.readdirSync(userFileCacheRoot(), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name === 'meta.json')
      .map(entry => path.join(entry.parentPath, entry.name))[0];
    const legacy = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    delete legacy.utf8Valid;
    fs.writeFileSync(metaFile, JSON.stringify(legacy));
    const upgraded = await m.readRange(UID, abs);
    expect(upgraded.notUtf8).toBe(true);
    expect(upgraded.sourceHash).toBe(first.sourceHash);
    expect(JSON.parse(fs.readFileSync(metaFile, 'utf8')).utf8Valid).toBe(false);
  });

  it.each([
    {
      change: 'size and encoding',
      bytes: Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0x0A, 0x31, 0x30, 0x30, 0x30, 0x30]),
      text: '\uFFFD\uFFFD\uFFFD\uFFFD\n10000', invalid: true,
    },
    { change: 'same-size content and mtime', bytes: Buffer.from('new text'), text: 'new text', invalid: false },
  ].flatMap(fixture => [false, true].map(rebuild => ({ ...fixture, rebuild }))))(
    'discards a legacy upgrade after $change changes (concurrent rebuild: $rebuild)',
    async ({ bytes, text, invalid, rebuild }) => {
      const m = await loadMod();
      const abs = writeWorkspaceFile('upgrading.csv', 'old text');
      await m.readRange(UID, abs);
      const metaFile = path.join(userFileCacheRoot(), fs.readdirSync(userFileCacheRoot())[0], 'meta.json');
      const legacy = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      delete legacy.utf8Valid;
      fs.writeFileSync(metaFile, JSON.stringify(legacy));

      let analysisStarted!: () => void;
      let resumeAnalysis!: () => void;
      const started = new Promise<void>(resolve => { analysisStarted = resolve; });
      const resume = new Promise<void>(resolve => { resumeAnalysis = resolve; });
      const readFile = fs.promises.readFile;
      let pause = true;
      const readSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
        const body = await readFile(file, options);
        if (String(file) === abs && pause) {
          pause = false;
          analysisStarted();
          await resume;
        }
        return body;
      });
      const upgrade = m.readRange(UID, abs);
      try {
        // Hold the old bytes after the real read, then let an editor and an
        // optional second reader publish the new version before it completes.
        await started;
        fs.writeFileSync(abs, bytes);
        const changedTime = new Date((Math.floor(legacy.mtime / 1000) + 10) * 1000);
        fs.utimesSync(abs, changedTime, changedTime);
        if (rebuild) await m.readRange(UID, abs);
        resumeAnalysis();

        const expectedHash = `sha256:${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}`;
        for (const result of [await upgrade, await m.readRange(UID, abs)]) {
          expect(result.content).toBe(text);
          expect(result.meta.totalChars).toBe(text.length);
          expect(result.range).toEqual({ charStart: 0, charEnd: text.length });
          expect(result.sourceHash).toBe(expectedHash);
          expect(!!result.notUtf8).toBe(invalid);
        }
        expect(JSON.parse(fs.readFileSync(metaFile, 'utf8'))).toMatchObject({
          size: bytes.length, mtime: changedTime.getTime(), totalChars: text.length,
          sourceHash: expectedHash, utf8Valid: !invalid,
        });
        expect(fs.readFileSync(abs)).toEqual(bytes);
      } finally {
        resumeAnalysis();
        await upgrade.catch(() => {});
        readSpy.mockRestore();
      }
    },
  );

  it('bounds retries for continually replaced legacy caches and recovers once writes stop', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('changing.csv', 'initial');
    await m.readRange(UID, abs);
    const metaFile = path.join(userFileCacheRoot(), fs.readdirSync(userFileCacheRoot())[0], 'meta.json');
    const legacy = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    delete legacy.utf8Valid;
    fs.writeFileSync(metaFile, JSON.stringify(legacy));
    const readFile = fs.promises.readFile;
    let changes = 0;
    let latestText = '';
    const readSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await readFile(file, options);
      if (String(file) === abs) {
        if (++changes > 5) throw new Error('fixture read budget exceeded');
        // Emulate a writer with the legacy cache format publishing after each
        // analysis read, so no attempt can safely commit its older analysis.
        latestText = `version ${changes}`;
        fs.writeFileSync(abs, latestText);
        const mtime = (Math.floor(legacy.mtime / 1000) + changes) * 1000;
        fs.utimesSync(abs, mtime / 1000, mtime / 1000);
        fs.writeFileSync(metaFile, JSON.stringify({
          ...legacy, mtime, size: latestText.length, totalChars: latestText.length,
          sourceHash: `sha256:${crypto.createHash('sha256').update(latestText).digest('hex')}`,
        }));
      }
      return body;
    });
    try {
      await expect(m.readRange(UID, abs)).rejects.toThrow('file changed while preparing text metadata');
      expect(changes).toBeLessThanOrEqual(3);
      expect(JSON.parse(fs.readFileSync(metaFile, 'utf8')).utf8Valid).toBeUndefined();
    } finally {
      readSpy.mockRestore();
    }
    const recovered = await m.readRange(UID, abs);
    expect(recovered.content).toBe(latestText);
    expect(recovered.sourceHash).toBe(`sha256:${crypto.createHash('sha256').update(latestText).digest('hex')}`);
    expect(JSON.parse(fs.readFileSync(metaFile, 'utf8')).utf8Valid).toBe(true);
  });

  it('treats an explicit utf-8 label as the ordinary read on valid bytes and refuses invalid ones', async () => {
    const m = await loadMod();
    const valid = writeWorkspaceFile('valid.txt', Buffer.from('中文'));
    const plain = await m.readRange(UID, valid);
    const labelled = await m.readRange(UID, valid, { encoding: 'utf-8' });
    expect(labelled).toEqual(plain);
    const invalid = writeWorkspaceFile('invalid.txt', Buffer.from([0xD6, 0xD0]));
    await expect(m.readRange(UID, invalid, { encoding: 'utf-8' })).rejects.toBeInstanceOf(m.TextEncodingMismatchError);
  });

  it.each([
    ['gb18030', 'gb18030'],
    ['  GBK ', 'gbk'],
    ['GB2312', 'gbk'],
    ['Big5', 'big5'],
    ['sjis', 'shift_jis'],
    ['utf-16', 'utf-16le'],
    ['latin1', 'windows-1252'],
    ['utf8', 'utf-8'],
    ['cp936', null],
    ['utf-8-sig', null],
    ['', null],
    [42, null],
    [undefined, null],
  ])('resolves encoding label %j to %j', async (label, expected) => {
    const m = await loadMod();
    expect(m.resolveTextEncoding(label)).toBe(expected);
  });
});

describe('file_indexer › readRange on pdf/docx', () => {
  it('rejects an old plain-text ODT cache and replaces it only with the new extraction', async () => {
    const m = await loadMod();
    const zip = new AdmZip();
    zip.addFile('mimetype', Buffer.from('application/vnd.oasis.opendocument.text'));
    zip.addFile('content.xml', Buffer.from('<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Cliffs</text:p></office:text></office:body></office:document-content>'));
    const file = writeWorkspaceFile('notes.odt', zip.toBuffer());
    await m.statFile(UID, file);
    const metaFile = path.join(userFileCacheRoot(), crypto.createHash('sha1').update(file).digest('hex').slice(0,16), 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    fs.writeFileSync(metaFile, JSON.stringify({ ...meta, kind:'text', ctime:fs.statSync(file).ctimeMs, totalChars:999 }));
    expect(m.getCachedMeta(UID, file)).toBeNull();
    expect(await m.statFile(UID,file)).toMatchObject({kind:'odt', totalChars:6});
    expect((await m.readRange(UID,file,{charStart:1,charEnd:4})).content).toBe('lif');
    fs.writeFileSync(file, 'not an ODT');
    await expect(m.statFile(UID,file)).rejects.toThrow(/ODT/);
    expect(m.getCachedMeta(UID,file)).toBeNull();
  });

  it('throws NeedStatError when pdf cache is missing', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('fresh.pdf', makeMinimalPdf(['Alpha']));
    await expect(m.readRange(UID, abs)).rejects.toThrowError(m.NeedStatError);
  });

  it('reads pdf slice after stat_file', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('deck.pdf', makeMinimalPdf(['Alpha', 'Bravo']));
    const meta = await m.statFile(UID, abs);
    const r = await m.readRange(UID, abs);
    expect(r.content).toContain('Alpha');
    expect(r.content).toContain('Bravo');
    expect(r.meta.totalChars).toBe(meta.totalChars);
    expect(r.range.charEnd).toBe(meta.totalChars);
  });

  it('reads docx slice after stat_file', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile(
      'notes.docx',
      makeMinimalDocx({ heading: 'Title', paragraphs: ['Paragraph A.', 'Paragraph B.'] }),
    );
    await m.statFile(UID, abs);
    const full = await m.readRange(UID, abs);
    expect(full.meta.totalChars).toBe(full.content.length);
    const head = await m.readRange(UID, abs, { charStart: 0, charEnd: Math.min(20, full.content.length) });
    expect(full.content.startsWith(head.content)).toBe(true);
  });

  it('rebuilds cache when source mtime changes (stat_file then readRange)', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('doc.pdf', makeMinimalPdf(['Old']));
    await m.statFile(UID, abs);
    const r1 = await m.readRange(UID, abs);
    expect(r1.content).toContain('Old');

    await new Promise((r) => setTimeout(r, 10));
    fs.writeFileSync(abs, makeMinimalPdf(['New']));
    // After mtime drift the peek returns null → readRange throws NeedStatError again.
    await expect(m.readRange(UID, abs)).rejects.toThrowError(m.NeedStatError);
    await m.statFile(UID, abs);
    const r2 = await m.readRange(UID, abs);
    expect(r2.content).toContain('New');
    expect(r2.content).not.toContain('Old');
  });

  it('reuses pdf cache on second readRange (no rematerialise)', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('reuse.pdf', makeMinimalPdf(['Alpha']));
    await m.statFile(UID, abs);
    const cacheDirs = fs.readdirSync(userFileCacheRoot());
    const textMd = path.join(userFileCacheRoot(), cacheDirs[0], 'text.md');
    const firstMtime = fs.statSync(textMd).mtimeMs;
    await new Promise((r) => setTimeout(r, 10));
    await m.readRange(UID, abs);
    expect(fs.statSync(textMd).mtimeMs).toBe(firstMtime);
  });
});

describe('file_indexer › rich-document source revisions', () => {
  const formats = ['pdf', 'docx', 'xlsx', 'pptx'] as const;
  const stamp = new Date('2026-01-01T00:00:00Z');
  function fixture(ext: typeof formats[number], text: string) {
    if (ext === 'pdf') return makeMinimalPdf([text]);
    if (ext === 'docx') return makeMinimalDocx({ paragraphs: [text] });
    if (ext === 'xlsx') return makeMinimalXlsx({ rows: [[text]] });
    // STORED entries keep equal-length text edits equal-size on disk, rather
    // than relying on incidental differences in DEFLATE compression ratios.
    const zip = new AdmZip(makeMinimalPptx({ slides: [[text]] })), stored = new AdmZip();
    for (const entry of zip.getEntries()) {
      stored.addFile(entry.entryName, entry.getData());
      stored.getEntry(entry.entryName)!.header.method = 0;
    }
    return stored.toBuffer();
  }
  function replace(abs: string, body: Buffer) {
    fs.writeFileSync(abs, body); fs.utimesSync(abs, stamp, stamp);
  }
  function cacheDir(abs: string) {
    return path.join(userFileCacheRoot(), crypto.createHash('sha1').update(abs).digest('hex').slice(0, 16));
  }
  it.each([undefined, 1])('replaces unchanged workbook caches missing sheet facts (revision %s)', async version => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('rows.xlsx', fixture('xlsx', 'Alpha'));
    await m.statFile(UID, abs);
    const file = path.join(cacheDir(abs), 'meta.json');
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    meta.spreadsheetExtractionVersion = version;
    fs.writeFileSync(file, JSON.stringify(meta));
    fs.writeFileSync(path.join(cacheDir(abs), 'text.md'), version ? 'A1=Alpha' : 'Row 1: Alpha');
    expect(m.getCachedMeta(UID, abs)).toBeNull();
    await m.statFile(UID, abs);
    const refreshed = (await m.readRange(UID, abs)).content;
    expect(refreshed).toContain('A1=Alpha');
    expect(refreshed).toContain('[Formula cells 0]');
    expect(m.getCachedMeta(UID, abs)).not.toBeNull();
  });
  it.each(formats)('refreshes %s after an equal-size edit preserving mtime and reuses unchanged content', async ext => {
    const m = await loadMod();
    const old = fixture(ext, 'Alpha'), current = fixture(ext, 'Bravo');
    expect(current.length).toBe(old.length);
    const abs = writeWorkspaceFile(`preserved.${ext}`, old); fs.utimesSync(abs, stamp, stamp);
    await m.statFile(UID, abs);
    expect((await m.readRange(UID, abs)).content).toContain('Alpha');
    const before = fs.statSync(abs);
    await new Promise(r => setTimeout(r, 10)); replace(abs, current);
    const after = fs.statSync(abs);
    expect(after.size).toBe(before.size); expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
    expect(m.getCachedMeta(UID, abs)).toBeNull();
    await expect(m.readRange(UID, abs)).rejects.toBeInstanceOf(m.NeedStatError);
    await m.statFile(UID, abs);
    const result = await m.readRange(UID, abs);
    expect(result.content).toContain('Bravo'); expect(result.content).not.toContain('Alpha');
    expect(result.meta.totalChars).toBe(result.content.length);
    const readFile = fs.promises.readFile;
    let sourceReads = 0;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      if (String(file) === abs) sourceReads++;
      return readFile(file, options);
    });
    try {
      for (let i = 0; i < 10; i++) {
        await m.statFile(UID, abs);
        expect((await m.readRange(UID, abs)).content).toBe(result.content);
        expect((await m.getExtractedText(UID, abs)).text).toBe(result.content);
      }
      expect(sourceReads).toBe(0);
    } finally { spy.mockRestore(); }
    expect(fs.readFileSync(abs)).toEqual(current);
  });
  it('identifies missing PDF text from an existing page map without re-extracting the source', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('cached-mixed.pdf', makeMinimalPdf(['Before', '', 'After', '']));
    await m.statFile(UID, abs);
    const metaPath = path.join(cacheDir(abs), 'meta.json');
    const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    expect(cached.pageMap).toHaveLength(4);
    expect(cached.pdfPagesWithoutText).toBeUndefined();
    // Start the reader again with only the legacy on-disk format available.
    vi.resetModules();
    const reader = await loadMod();
    const spy = vi.spyOn(fs.promises, 'readFile');
    try {
      const metadata = await reader.statFile(UID, abs, { includePdfTextCoverage: true });
      expect(metadata.pdfPagesWithoutText).toEqual({ ranges: '2,4', truncated: false });
      const result = await reader.readRange(UID, abs);
      expect(result.meta.pdfPagesWithoutText).toEqual({ ranges: '2,4', truncated: false });
      expect(result.content).toContain('After');
      expect(spy.mock.calls.some(([file]) => String(file) === abs)).toBe(false);
      expect(JSON.parse(fs.readFileSync(metaPath, 'utf8')).pageMap).toEqual(cached.pageMap);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(formats)('rebuilds a legacy %s cache once, without invalidating other source files', async ext => {
    const m = await loadMod();
    const abs = writeWorkspaceFile(`legacy.${ext}`, fixture(ext, 'Alpha'));
    const other = writeWorkspaceFile('unrelated.pdf', makeMinimalPdf(['Unchanged']));
    await m.statFile(UID, other);
    const otherMeta = m.getCachedMeta(UID, other);
    await m.statFile(UID, abs);
    const metaFile = path.join(cacheDir(abs), 'meta.json');
    const legacy = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    delete legacy.sourceVersion;
    fs.writeFileSync(metaFile, JSON.stringify(legacy));
    expect(m.getCachedMeta(UID, abs)).toBeNull();
    await m.statFile(UID, abs);
    expect((await m.readRange(UID, abs)).content).toContain('Alpha');
    expect(m.getCachedMeta(UID, abs)).not.toBeNull();
    expect(m.getCachedMeta(UID, other)).toEqual(otherMeta);
  });
  it.each(formats)('discards an old %s extraction if the source is replaced while its bytes are being read', async ext => {
    const m = await loadMod();
    const current = fixture(ext, 'Bravo');
    const abs = writeWorkspaceFile(`during.${ext}`, fixture(ext, 'Alpha')); fs.utimesSync(abs, stamp, stamp);
    const readFile = fs.promises.readFile;
    let reads = 0;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await readFile(file, options);
      if (String(file) === abs && ++reads === 1) {
        await new Promise(r => setTimeout(r, 10)); replace(abs, current);
      }
      return body;
    });
    try {
      await m.statFile(UID, abs);
      const result = await m.readRange(UID, abs);
      expect(result.content).toContain('Bravo'); expect(result.content).not.toContain('Alpha');
      expect(result.meta.totalChars).toBe(result.content.length);
      expect(reads).toBe(2);
    } finally { spy.mockRestore(); }
    expect(fs.readFileSync(abs)).toEqual(current);
  });
  it.each(['char', 'line', 'whole'] as const)('rejects a mixed-revision %s read and recovers after the document stops changing', async mode => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('changing.docx', fixture('docx', 'Alpha')); fs.utimesSync(abs, stamp, stamp);
    await m.statFile(UID, abs);
    const readFile = fs.promises.readFile;
    let changed = false;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await readFile(file, options);
      if (String(file) === path.join(cacheDir(abs), 'text.md') && !changed) {
        changed = true; replace(abs, fixture('docx', 'Bravo'));
        await m.statFile(UID, abs);
      }
      return body;
    });
    try {
      const work = mode === 'whole' ? m.getExtractedText(UID, abs)
        : m.readRange(UID, abs, mode === 'line' ? { lineStart: 1, lineEnd: 1 } : {});
      await expect(work).rejects.toBeInstanceOf(m.NeedStatError);
      expect(changed).toBe(true);
    } finally { spy.mockRestore(); }
    expect((await m.getExtractedText(UID, abs)).text).toContain('Bravo');
    expect((await m.readRange(UID, abs)).content).not.toContain('Alpha');
  });
  it('shares concurrent extraction and never lets the delayed old source overwrite the current cache', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('concurrent.docx', fixture('docx', 'Alpha')); fs.utimesSync(abs, stamp, stamp);
    const readFile = fs.promises.readFile;
    let release!: () => void, started!: () => void, reads = 0;
    const entered = new Promise<void>(r => { started = r; });
    const gate = new Promise<void>(r => { release = r; });
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await readFile(file, options);
      if (String(file) === abs && ++reads === 1) { started(); await gate; }
      return body;
    });
    try {
      const first = m.statFile(UID, abs); await entered;
      replace(abs, fixture('docx', 'Bravo'));
      // Isolate concurrent publication with an explicit source revision. Some
      // filesystems give back-to-back rewrites identical ctime values; the
      // timestamp-preserving saves are covered separately with verified ctime changes.
      fs.utimesSync(abs, stamp, new Date(stamp.getTime() + 1000));
      expect(fs.statSync(abs).mtimeMs).toBe(stamp.getTime() + 1000);
      const rest = Array.from({ length: 12 }, () => m.statFile(UID, abs));
      release();
      const all = await Promise.all([first, ...rest]);
      const result = await m.readRange(UID, abs);
      expect(result.content).toContain('Bravo'); expect(result.content).not.toContain('Alpha');
      expect(all.every(meta => meta.totalChars === result.content.length)).toBe(true);
      expect(reads).toBe(2);
    } finally { release(); spy.mockRestore(); }
  });
  it('bounds extraction while saves continue and can recover without clearing any source', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('continuous.docx', fixture('docx', 'A0000')); fs.utimesSync(abs, stamp, stamp);
    const readFile = fs.promises.readFile; let reads = 0;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await readFile(file, options);
      if (String(file) === abs) {
        await new Promise(r => setTimeout(r, 2));
        replace(abs, fixture('docx', `A${String(++reads).padStart(4, '0')}`));
      }
      return body;
    });
    try {
      await expect(m.statFile(UID, abs)).rejects.toThrow('file changed while preparing text metadata');
      expect(reads).toBe(3); expect(m.getCachedMeta(UID, abs)).toBeNull();
    } finally { spy.mockRestore(); }
    expect((await m.getExtractedText(UID, abs)).text).toContain('A0003');
  });
  it('detects atomic replacement even if stat timestamps collide', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('atomic.docx', fixture('docx', 'Alpha'));
    fs.utimesSync(abs, stamp, stamp);
    const stat = fsDefault.statSync, initial = stat(abs);
    const spy = vi.spyOn(fsDefault, 'statSync').mockImplementation(((file: any, ...args: any[]) => {
      const result = (stat as any)(file, ...args);
      if (String(file) === abs) {
        result.ctimeMs = initial.ctimeMs; result.birthtimeMs = initial.birthtimeMs;
      }
      return result;
    }) as any);
    syncBuiltinESMExports();
    try {
      await m.statFile(UID, abs);
      const replacement = writeWorkspaceFile('replacement.docx', fixture('docx', 'Bravo'));
      fs.utimesSync(replacement, stamp, stamp); fs.renameSync(replacement, abs);
      expect(stat(abs).ino).not.toBe(initial.ino);
      expect(m.getCachedMeta(UID, abs)).toBeNull();
      expect((await m.getExtractedText(UID, abs)).text).toContain('Bravo');
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  });
  it('rechecks the source after an interrupted candidate write before making the cache readable', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('publication.docx', fixture('docx', 'Alpha'));
    const writeFile = fs.promises.writeFile; let changed = false;
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, body, ...args: any[]) => {
      if (String(file).startsWith(cacheDir(abs) + path.sep) && !changed) {
        changed = true;
        expect(m.getCachedMeta(UID, abs)).toBeNull();
        replace(abs, fixture('docx', 'Bravo'));
      }
      return (writeFile as any)(file, body, ...args);
    });
    try {
      expect((await m.getExtractedText(UID, abs)).text).toContain('Bravo');
      expect(changed).toBe(true);
      expect(fs.readdirSync(cacheDir(abs)).sort()).toEqual(['meta.json', 'text.md']);
    } finally { spy.mockRestore(); }
  });
  it('releases shared failed preparation so an explicit retry can extract the unchanged source', async () => {
    const m = await loadMod();
    const source = fixture('docx', 'Alpha'), abs = writeWorkspaceFile('failure.docx', source);
    const readFile = fs.promises.readFile; let reads = 0;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      if (String(file) === abs) { reads++; throw Object.assign(new Error('Controlled I/O failure'), { code: 'EIO' }); }
      return readFile(file, options);
    });
    try {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => m.statFile(UID, abs)));
      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') expect(result.reason.code).toBe('EIO');
      }
      expect(reads).toBe(1); expect(m.getCachedMeta(UID, abs)).toBeNull();
    } finally { spy.mockRestore(); }
    expect((await m.getExtractedText(UID, abs)).text).toContain('Alpha');
    expect(fs.readFileSync(abs)).toEqual(source);
  });
  it('reports a stale page rather than a missing source while its replacement is still being written', async () => {
    const m = await loadMod(), abs = writeWorkspaceFile('pending.docx', fixture('docx', 'Alpha'));
    await m.statFile(UID, abs);
    let beginRead!: () => void, resumeRead!: () => void, beginWrite!: () => void, resumeWrite!: () => void;
    const reading = new Promise<void>(r => { beginRead = r; });
    const readGate = new Promise<void>(r => { resumeRead = r; });
    const writing = new Promise<void>(r => { beginWrite = r; });
    const writeGate = new Promise<void>(r => { resumeWrite = r; });
    const readFile = fs.promises.readFile, writeFile = fs.promises.writeFile;
    const readSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      if (String(file) === path.join(cacheDir(abs), 'text.md')) { beginRead(); await readGate; }
      return readFile(file, options);
    });
    const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, body, ...args: any[]) => {
      if (String(file).startsWith(cacheDir(abs) + path.sep)) { beginWrite(); await writeGate; }
      return (writeFile as any)(file, body, ...args);
    });
    try {
      const pendingRead = m.readRange(UID, abs).catch(error => error); await reading;
      replace(abs, fixture('docx', 'Bravo'));
      const pendingWrite = m.statFile(UID, abs); await writing;
      resumeRead(); expect(await pendingRead).toBeInstanceOf(m.NeedStatError);
      resumeWrite(); await pendingWrite;
    } finally { resumeRead(); resumeWrite(); readSpy.mockRestore(); writeSpy.mockRestore(); }
    expect((await m.readRange(UID, abs)).content).toContain('Bravo');
  });
  it.each(['payload', 'metadata'] as const)('does not expose an interrupted %s publication and recovers without touching the source', async phase => {
    const m = await loadMod(), abs = writeWorkspaceFile('publish-failure.docx', fixture('docx', 'Alpha'));
    await m.statFile(UID, abs);
    const source = fixture('docx', 'Bravo'); replace(abs, source);
    const writeFile = fs.promises.writeFile, rename = fsDefault.renameSync;
    const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, body, ...args: any[]) => {
      if (phase === 'payload' && String(file).startsWith(cacheDir(abs) + path.sep)) {
        await writeFile(file, 'incomplete'); throw Object.assign(new Error('Controlled publication failure'), { code: 'EIO' });
      }
      return (writeFile as any)(file, body, ...args);
    });
    const renameSpy = vi.spyOn(fsDefault, 'renameSync').mockImplementation((from, to) => {
      if (phase === 'metadata' && String(to) === path.join(cacheDir(abs), 'meta.json')) {
        throw Object.assign(new Error('Controlled commit failure'), { code: 'EIO' });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await expect(m.getExtractedText(UID, abs)).rejects.toMatchObject({ code: 'EIO' });
      expect(m.getCachedMeta(UID, abs)).toBeNull();
      expect(fs.readFileSync(abs)).toEqual(source);
    } finally { writeSpy.mockRestore(); renameSpy.mockRestore(); syncBuiltinESMExports(); }
    expect((await m.getExtractedText(UID, abs)).text).toContain('Bravo');
    expect(fs.readdirSync(cacheDir(abs)).sort()).toEqual(['meta.json', 'text.md']);
  });
});

describe('file_indexer › readImageAsJpeg', () => {
  it('returns color JPEG with no disk cache', async () => {
    const m = await loadMod();
    const png = await makePng();
    const abs = writeWorkspaceFile('chart.png', png);
    const r = await m.readImageAsJpeg(UID, abs);
    expect(r.mediaType).toBe('image/jpeg');
    expect(r.base64.length).toBeGreaterThan(50);
    expect(r.bytes).toBe(png.length);
    const entries = fs.existsSync(userFileCacheRoot())
      ? fs.readdirSync(userFileCacheRoot())
      : [];
    expect(entries).toEqual([]);
  });
});

describe('file_indexer › invalidate + purge + prune', () => {
  it.each([
    { shape: 'missing path', absPath: undefined },
    { shape: 'non-string path', absPath: 42 },
    { shape: 'empty path', absPath: '' },
  ])('removes current-version cache metadata with a $shape without aborting the sweep', async ({ absPath: invalidPath }) => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('keep-source.txt', 'The source must survive cache repair.');
    await m.statFile(UID, abs);
    const malformed = path.join(userFileCacheRoot(), fs.readdirSync(userFileCacheRoot())[0]);
    const metadata = JSON.parse(fs.readFileSync(path.join(malformed, 'meta.json'), 'utf8'));
    metadata.absPath = invalidPath;
    fs.writeFileSync(path.join(malformed, 'meta.json'), JSON.stringify(metadata));
    const orphan = path.join(userFileCacheRoot(), '0000000000000000');
    fs.mkdirSync(orphan);
    expect(await m.pruneOrphans(UID)).toEqual({ deleted: 2 });
    expect(fs.existsSync(malformed)).toBe(false);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.readFileSync(abs, 'utf8')).toBe('The source must survive cache repair.');
  });

  it.each(['orphan', 'conversation'] as const)('retains a denied %s cache cleanup without counting it and permits a complete retry', async mode => {
    const m = await loadMod();
    const cid = 'private-cleanup-conversation';
    const abs = attachmentFile(cid, 'private-cleanup.txt', 'Keep the source intact.');
    await m.statFile(UID, abs);
    const cacheDir = path.join(userFileCacheRoot(), fs.readdirSync(userFileCacheRoot())[0]);
    if (mode === 'orphan') fs.unlinkSync(abs);
    const cleanup = () => mode === 'orphan' ? m.pruneOrphans(UID) : m.purgeFileCacheByCid(UID, cid);
    const remove = fsDefault.rmSync;
    const denied = vi.spyOn(fsDefault, 'rmSync').mockImplementation((target, options) => {
      if (String(target) === cacheDir) throw Object.assign(new Error('Fixture permission denial'), { code: 'EPERM' });
      return remove(target, options);
    });
    syncBuiltinESMExports();
    try {
      expect(await cleanup()).toEqual({ deleted: 0 });
      expect(fs.existsSync(cacheDir)).toBe(true);
    } finally {
      denied.mockRestore();
      syncBuiltinESMExports();
    }
    expect(await cleanup()).toEqual({ deleted: 1 });
    expect(fs.existsSync(cacheDir)).toBe(false);
    if (mode === 'conversation') expect(fs.readFileSync(abs, 'utf8')).toBe('Keep the source intact.');
  });

  it('reports a denied invalidation without exposing its path or raw filesystem diagnostic', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('private-cleanup.txt', 'Keep the source intact.');
    await m.statFile(UID, abs);
    const cacheDir = path.join(userFileCacheRoot(), fs.readdirSync(userFileCacheRoot())[0]);
    const remove = fsDefault.rmSync;
    const denied = vi.spyOn(fsDefault, 'rmSync').mockImplementation((target, options) => {
      if (String(target) === cacheDir) throw Object.assign(new Error(`PRIVATE_DIAGNOSTIC ${cacheDir}`), { code: 'EPERM' });
      return remove(target, options);
    });
    syncBuiltinESMExports();
    loggerMocks.warn.mockClear();
    try {
      expect(() => m.invalidateFileCache(UID, abs)).not.toThrow();
      expect(fs.existsSync(cacheDir)).toBe(true);
      expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
      const diagnostics = JSON.stringify(loggerMocks.warn.mock.calls);
      expect(diagnostics).not.toContain(tmpDir);
      expect(diagnostics).not.toContain('PRIVATE_DIAGNOSTIC');
      expect(diagnostics).toContain('EPERM');
    } finally {
      denied.mockRestore();
      syncBuiltinESMExports();
    }
    m.invalidateFileCache(UID, abs);
    expect(fs.existsSync(cacheDir)).toBe(false);
    expect(fs.readFileSync(abs, 'utf8')).toBe('Keep the source intact.');
  });

  it.each(['orphan', 'conversation'] as const)('reports completed %s cleanup without exposing account or conversation identifiers', async mode => {
    const m = await loadMod();
    const cid = 'private-cleanup-conversation';
    const abs = attachmentFile(cid, 'private-cleanup.txt', 'Keep the source intact.');
    await m.statFile(UID, abs);
    if (mode === 'orphan') fs.unlinkSync(abs);
    loggerMocks.info.mockClear();
    expect(await (mode === 'orphan' ? m.pruneOrphans(UID) : m.purgeFileCacheByCid(UID, cid))).toEqual({ deleted: 1 });
    expect(loggerMocks.info).toHaveBeenCalled();
    const diagnostics = JSON.stringify(loggerMocks.info.mock.calls);
    expect(diagnostics).not.toContain(UID);
    expect(diagnostics).not.toContain(cid);
    expect(diagnostics).not.toContain(tmpDir);
  });

  it('invalidateFileCache drops the hash dir for one path', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('x.pdf', makeMinimalPdf(['X']));
    await m.statFile(UID, abs);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(1);
    m.invalidateFileCache(UID, abs);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(0);
  });

  it('purgeFileCacheByCid drops all entries matching a cid', async () => {
    const m = await loadMod();
    const a1 = attachmentFile('c1', 'a.pdf', makeMinimalPdf(['A']));
    const a2 = attachmentFile('c1', 'b.pdf', makeMinimalPdf(['B']));
    const a3 = attachmentFile('c2', 'c.pdf', makeMinimalPdf(['C']));
    await m.statFile(UID, a1);
    await m.statFile(UID, a2);
    await m.statFile(UID, a3);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(3);

    const r = await m.purgeFileCacheByCid(UID, 'c1');
    expect(r.deleted).toBe(2);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(1);
  });

  it('pruneOrphans drops entries whose source is gone', async () => {
    const m = await loadMod();
    const abs = writeWorkspaceFile('gone.pdf', makeMinimalPdf(['G']));
    await m.statFile(UID, abs);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(1);
    fs.unlinkSync(abs);
    const r = await m.pruneOrphans(UID);
    expect(r.deleted).toBe(1);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(0);
  });

  it('preserves CLI run archives across startup and workspace-change pruning while removing orphaned extraction entries', async () => {
    const m = await loadMod();
    const persist = await import('../../../src/main/features/local_agents/persist');
    const handle = await persist.start(UID, { agentId: 'codex-agent', cid: 'interrupted-chat', cli: 'codex', prompt: 'Fixture task' });
    persist.append(handle, { type: 'text-delta', phase: 'commentary', text: 'Saved work in progress.' });
    const archive = fs.readFileSync(handle.eventsPath, 'utf8');
    const abs = writeWorkspaceFile('orphan.pdf', makeMinimalPdf(['Orphan']));
    await m.statFile(UID, abs);
    fs.unlinkSync(abs);
    expect((await m.pruneOrphans(UID)).deleted).toBe(1);
    expect(fs.readFileSync(handle.eventsPath, 'utf8')).toBe(archive);
    expect((await m.pruneOrphans(UID, { workspacePath: path.join(tmpDir, 'other-workspace') })).deleted).toBe(0);
    expect(fs.readFileSync(handle.eventsPath, 'utf8')).toBe(archive);
  });

  it('pruneOrphans drops protected-source cache entries without statting the source', async () => {
    process.env.ORKAS_TCC_GUARD_FORCE = '1';
    const home = path.join(tmpDir, 'fake-home');
    const downloads = path.join(home, 'Downloads');
    fs.mkdirSync(downloads, { recursive: true });
    process.env.HOME = home;
    const m = await loadMod();
    const protectedSource = path.join(downloads, 'old.pdf');
    const cacheDir = path.join(userFileCacheRoot(), crypto.createHash('sha1').update(protectedSource).digest('hex').slice(0, 16));
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'meta.json'), JSON.stringify({
      absPath: protectedSource,
      mtime: 0,
      size: 1,
      kind: 'pdf',
      source: 'workspace',
      cacheVersion: m.EXTRACT_CACHE_VERSION,
      lastAccessed: 0,
    }));

    const r = await m.pruneOrphans(UID);
    expect(r.deleted).toBe(1);
    expect(fs.existsSync(cacheDir)).toBe(false);
  });

  it('pruneOrphans with workspacePath drops workspace entries outside the new workspace', async () => {
    const m = await loadMod();

    // Two workspaces: ws-a and ws-b. Cache an entry sourced from ws-a,
    // then switch to ws-b and assert ws-a's entry gets dropped while
    // ws-b's entry stays.
    const wsA = path.join(tmpDir, 'ws-a'); fs.mkdirSync(wsA, { recursive: true });
    const wsB = path.join(tmpDir, 'ws-b'); fs.mkdirSync(wsB, { recursive: true });
    const aFile = path.join(wsA, 'a.pdf');
    const bFile = path.join(wsB, 'b.pdf');
    fs.writeFileSync(aFile, makeMinimalPdf(['A']));
    fs.writeFileSync(bFile, makeMinimalPdf(['B']));

    await m.statFile(UID, aFile);
    await m.statFile(UID, bFile);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(2);

    const r = await m.pruneOrphans(UID, { workspacePath: wsB });
    expect(r.deleted).toBe(1);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(1);
  });

  it('pruneOrphans with workspacePath spares attachment-source entries even when outside', async () => {
    const m = await loadMod();
    const cid = 'cattach';
    const att = attachmentFile(cid, 'a.pdf', makeMinimalPdf(['X']));
    // source/cid are auto-derived from the absPath being inside chat_attachments
    await m.statFile(UID, att);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(1);

    // Pick a workspacePath that doesn't contain the attachment dir;
    // attachments live in <uid>/cloud/chat_attachments/, not in the
    // workspace, but they must NOT be pruned by the workspace check.
    const wsElsewhere = path.join(tmpDir, 'ws-elsewhere');
    fs.mkdirSync(wsElsewhere, { recursive: true });
    const r = await m.pruneOrphans(UID, { workspacePath: wsElsewhere });
    expect(r.deleted).toBe(0);
    expect(fs.readdirSync(userFileCacheRoot()).length).toBe(1);
  });
});


it('refreshes only legacy DOCX extraction caches without changing the source or other formats', async () => {
  const { makeNumberedDocx, numberedParagraph } = await import('../../fixtures/make-numbered-docx');
  const m = await loadMod();
  const source = makeNumberedDocx(numberedParagraph('Alpha') + numberedParagraph('Bravo'));
  const abs = writeWorkspaceFile('numbered.docx', source), pdf = writeWorkspaceFile('keep.pdf', makeMinimalPdf(['Keep']));
  await m.statFile(UID, abs); await m.statFile(UID, pdf);
  const directory = (file: string) => path.join(userFileCacheRoot(), crypto.createHash('sha1').update(file).digest('hex').slice(0, 16));
  const metaPath = path.join(directory(abs), 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  delete meta.docxExtractionVersion;
  const wrong = '1. Alpha\n2. Bravo'; meta.totalChars = wrong.length;
  fs.writeFileSync(metaPath, JSON.stringify(meta)); fs.writeFileSync(path.join(directory(abs), 'text.md'), wrong);
  const pdfMeta = fs.readFileSync(path.join(directory(pdf), 'meta.json'));
  await expect(m.readRange(UID, abs)).rejects.toThrow(m.NeedStatError);
  await m.statFile(UID, abs);
  const result = await m.readRange(UID, abs);
  expect(result.content.replace(/\\\./g, '.')).toContain('7. Alpha');
  expect(result.content.replace(/\\\./g, '.')).toContain('8. Bravo');
  expect(fs.readFileSync(path.join(directory(pdf), 'meta.json'))).toEqual(pdfMeta);
  expect(fs.readFileSync(abs)).toEqual(source);
});
