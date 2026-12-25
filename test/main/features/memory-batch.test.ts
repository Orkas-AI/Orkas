import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previousRoot: string | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-memory-batch-'));
  previousRoot = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  if (previousRoot === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(scope: any = { agent: 'batch-agent' }) {
  const mem = await import('../../../src/main/features/memory');
  const paths = await import('../../../src/main/paths');
  const uid = 'batch-owner';
  const file = scope === 'user' ? paths.userProfileFile(uid)
    : scope === 'memory' ? paths.userMemoryFile(uid)
    : 'agent' in scope ? paths.agentMemoryFile(uid, scope.agent) : paths.projectMemoryFile(uid, scope.project);
  const read = () => mem.listEntries(uid, scope);
  // A missing export is a readiness failure, not evidence of batch behavior.
  const apply = (operations: unknown, revision = (read() as any).revision, guard?: () => boolean) => {
    expect(typeof (mem as any).applyMemoryBatch).toBe('function');
    return (mem as any).applyMemoryBatch(uid, scope, revision, operations, guard);
  };
  return { mem, uid, file, read, apply, scope };
}

/** Every file under a one-file store and its history, for byte-level comparison. */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out[path.relative(root, p)] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

describe('atomic memory batches', () => {
  it.each(['user', { project: 'batch-project' }, { agent: 'batch-agent' }] as const)(
    'rejects conflicting selectors before any batch change in %j', async scope => {
      const f = await fixture(scope);
      const first = 'Use the east gate.';
      const second = 'Include the room number.';
      for (const text of [first, second]) expect(f.mem.addEntry(f.uid, scope, text).ok).toBe(true);
      const id = f.read().items!.find(row => row.text === first)!.id;
      const original = snapshotTree(path.join(root, f.uid));
      for (const edit of [{ action: 'remove' }, { action: 'replace', content: 'Wrong destination.' }]) {
        const result = f.apply([{ action: 'add', content: 'New preference.' }, { ...edit, id, old_text: second }]);
        expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/id.*old_text/) });
        expect(snapshotTree(path.join(root, f.uid))).toEqual(original);
      }
      expect(f.apply([{ action: 'remove', id }])).toMatchObject({ ok: true, entries: [second] });
    },
  );

  it.each([{ agent: 'batch-agent' }])(
    'merges and adds at a full entry/character boundary in %j with one activation', async scope => {
      const f = await fixture(scope);
      const limit = f.read().usage.limit;
      const first = 'Release day: Thursday.';
      const second = 'Release owner: Mei.';
      const rest = Array.from({ length: 14 }, (_, i) => `Other decision ${i}: retained`);
      // Fill the character budget too: lengthening the first entry alone cannot fit.
      rest[13] += 'x'.repeat(limit - [first, second, ...rest].join(f.mem.ENTRY_SEPARATOR).length);
      const before = [first, second, ...rest];
      f.mem.saveEntries(f.file, before.map(text => ({ text })));
      const originalRename = nativeFs.renameSync;
      const seen: string[] = [];
      vi.spyOn(nativeFs, 'renameSync').mockImplementation((from, to) => {
        if (String(to) === f.file) seen.push(fs.readFileSync(f.file, 'utf8'));
        originalRename(from, to);
      });
      syncBuiltinESMExports();
      const result = f.apply([
        { action: 'replace', old_text: first, content: 'Thursday releases: Mei.' },
        { action: 'add', content: 'TZ: UTC.' },
        { action: 'remove', old_text: second },
      ]);
      expect(result).toMatchObject({ ok: true, changed: true });
      expect(result.entries).toEqual(['Thursday releases: Mei.', ...rest, 'TZ: UTC.']);
      expect(seen).toEqual([before.join(f.mem.ENTRY_SEPARATOR)]);
      expect(f.mem.loadEntries(f.file).map(e => e.text)).toEqual(result.entries);
      expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
    },
  );

  it('resolves edits against the original snapshot regardless of operation order', async () => {
    const f = await fixture();
    const operations = [{ action: 'replace', old_text: 'a', content: 'b' }, { action: 'remove', old_text: 'b' }];
    for (const order of [operations, [...operations].reverse()]) {
      f.mem.saveEntries(f.file, [{ text: 'a' }, { text: 'b' }]);
      expect(f.apply(order).entries).toEqual(['b']);
    }
  });

  it.each([
    [], Array.from({ length: 33 }, () => ({ action: 'add', content: 'x' })),
    [{ action: 'remove', old_text: 'first' }, { action: 'replace', old_text: 'missing', content: 'new' }],
    [{ action: 'remove', old_text: 'first' }, { action: 'add', content: 'private § text' }],
    [{ action: 'remove', old_text: 'first' }, { action: 'add', content: 'private\u202Etext' }],
    [{ action: 'replace', old_text: 'fir', content: 'new' }],
    [{ action: 'replace', old_text: 'first', 'Merged release agreement': '' }],
    [{ action: 'remove', old_text: 'first' }, { action: 'replace', old_text: 'first', content: 'new' }],
    [{ action: 'add', content: 'new', target: 'user' }],
    [{ action: 'add', content: 'new', old_text: 'first' }],
    [{ action: 'remove', old_text: 'first' }, { action: 'add', content: 'x'.repeat(2501) }],
    [{ action: 'list' }], null,
  ].map(operations => ({ operations })))('rejects an invalid batch without changing any stored bytes: %#', async ({ operations }) => {
    const f = await fixture(); f.mem.addEntry(f.uid, f.scope, 'first');
    const before = fs.readFileSync(f.file, 'utf8');
    expect(f.apply(operations)).toMatchObject({ ok: false });
    expect(fs.readFileSync(f.file, 'utf8')).toBe(before);
  });

  it('refuses a final overflow even after valid removals', async () => {
    const f = await fixture(); f.mem.addEntry(f.uid, f.scope, 'first');
    const before = fs.readFileSync(f.file, 'utf8');
    expect(f.apply([{ action: 'remove', old_text: 'first' }, ...Array.from({ length: 17 }, (_, i) => ({ action: 'add', content: `fact ${i}` }))]))
      .toMatchObject({ ok: false, error: expect.stringContaining('memory full:') });
    expect(fs.readFileSync(f.file, 'utf8')).toBe(before);
  });

  it('binds revisions to the account, scope and snapshot; rejects stale replay', async () => {
    const f = await fixture();
    const revision = (f.read() as any).revision;
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    const other = await fixture('user');
    expect(other.apply([{ action: 'add', content: 'wrong scope' }], revision).ok).toBe(false);
    const otherUid = f.mem.listEntries('other-owner', f.scope) as any;
    expect(f.apply([{ action: 'add', content: 'wrong account' }], otherUid.revision).ok).toBe(false);
    const operations = [{ action: 'add', content: 'retained' }];
    expect(f.apply(operations, revision).ok).toBe(true);
    expect(f.apply(operations, revision)).toMatchObject({ ok: false, error: expect.stringContaining('conflict') });
    for (const invalid of ['', undefined, 123, 'x'.repeat(64)]) {
      expect((f.mem as any).applyMemoryBatch(f.uid, f.scope, invalid, operations).ok).toBe(false);
    }
    expect(f.read().entries).toEqual(['retained']);
  });

  it('does not rewrite a no-op and leaves the revision stable', async () => {
    const f = await fixture(); f.mem.addEntry(f.uid, f.scope, 'first');
    const revision = (f.read() as any).revision;
    const write = vi.spyOn(nativeFs, 'writeFileSync'); syncBuiltinESMExports();
    expect(f.apply([{ action: 'replace', old_text: 'first', content: 'first' }], revision))
      .toMatchObject({ ok: true, changed: false, revision });
    expect(write).not.toHaveBeenCalled();
  });

  it('rechecks a Windows rename retry instead of overwriting a concurrent edit', async () => {
    const f = await fixture(); f.mem.addEntry(f.uid, f.scope, 'first');
    const originalRename = nativeFs.renameSync;
    const rename = vi.spyOn(nativeFs, 'renameSync').mockImplementationOnce(() => {
      fs.writeFileSync(f.file, 'concurrent fact');
      throw Object.assign(new Error('file locked'), { code: 'EPERM' });
    }).mockImplementation(originalRename);
    syncBuiltinESMExports();
    expect(f.apply([{ action: 'replace', old_text: 'first', content: 'replacement' }])).toMatchObject({ ok: false, error: expect.stringContaining('conflict'), entries: ['concurrent fact'] });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(f.file, 'utf8')).toBe('concurrent fact');
    expect(fs.readdirSync(path.dirname(f.file)).filter(n => n !== 'project.json')).toEqual([path.basename(f.file)]);
  });

  it.each(['cancel', 'concurrent', 'write-error', 'rename-error', 'read-error'])(
    'preserves authoritative data and removes staging files after %s', async failure => {
      const f = await fixture(); f.mem.addEntry(f.uid, f.scope, 'first');
      const revision = (f.read() as any).revision;
      const originalWrite = nativeFs.writeFileSync;
      const originalRead = nativeFs.readFileSync;
      let allowed = true;
      if (failure === 'read-error') {
        vi.spyOn(nativeFs, 'readFileSync').mockImplementation((...args: any[]) => {
          if (String(args[0]) === f.file) throw new Error('private path error');
          return (originalRead as any)(...args);
        });
      } else if (failure === 'rename-error') {
        vi.spyOn(nativeFs, 'renameSync').mockImplementation(() => { throw new Error('private path error'); });
      } else {
        vi.spyOn(nativeFs, 'writeFileSync').mockImplementation((...args: any[]) => {
          if (String(args[0]) !== f.file) {
            if (failure === 'write-error') throw new Error('private path error');
            if (failure === 'cancel') allowed = false;
            if (failure === 'concurrent') originalWrite(f.file, 'concurrent fact');
          }
          return (originalWrite as any)(...args);
        });
      }
      syncBuiltinESMExports();
      const result = f.apply([{ action: 'remove', old_text: 'first' }, { action: 'add', content: 'replacement' }], revision, () => allowed);
      expect(result.ok).toBe(false);
      expect(result.error).not.toContain('private path');
      vi.restoreAllMocks(); syncBuiltinESMExports();
      expect(fs.readFileSync(f.file, 'utf8')).toBe(failure === 'concurrent' ? 'concurrent fact' : 'first');
      expect(fs.readdirSync(path.dirname(f.file)).filter(n => n !== 'project.json')).toEqual([path.basename(f.file)]);
    },
  );
});

describe('one-file memory batches', () => {
  it.each(['user', { project: 'private-project' }])('merges, adds and removes together in %j, keeping the merged entry id', async scope => {
    const f = await fixture(scope);
    const first = f.mem.addEntry(f.uid, scope, 'Release day: Thursday.').entry!;
    f.mem.addEntry(f.uid, scope, 'Release owner: Mei.');
    const result = f.apply([
      { action: 'replace', id: first.id, content: 'Thursday releases: Mei.' },
      { action: 'add', content: 'TZ: UTC.' },
      { action: 'remove', old_text: 'Release owner: Mei.' },
    ]);
    expect(result).toMatchObject({ ok: true, changed: true });
    expect([...result.entries].sort()).toEqual(['TZ: UTC.', 'Thursday releases: Mei.']);
    expect(f.mem.readEntry(f.uid, scope, first.id)).toMatchObject({ ok: true, entry: { text: 'Thursday releases: Mei.' } });
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each([
    [], [{ action: 'remove', old_text: 'first' }, { action: 'replace', old_text: 'missing', content: 'new' }],
    [{ action: 'remove', old_text: 'first' }, { action: 'add', content: 'private § text' }],
    [{ action: 'replace', old_text: 'fir', content: 'new' }],
    [{ action: 'remove', old_text: 'first' }, { action: 'replace', old_text: 'first', content: 'new' }],
    [{ action: 'add', content: 'new', target: 'user' }],
    [{ action: 'remove', old_text: 'first' }, { action: 'add', content: 'x'.repeat(4001) }],
    [{ action: 'list' }], null,
  ].map(operations => ({ operations })))('rejects an invalid one-file batch without touching any file: %#', async ({ operations }) => {
    const f = await fixture('user');
    f.mem.addEntry(f.uid, 'user', 'first');
    const before = snapshotTree(path.join(root, f.uid));
    expect(f.apply(operations)).toMatchObject({ ok: false });
    expect(snapshotTree(path.join(root, f.uid))).toEqual(before);
  });

  it('undoes the steps already written when a later step cannot be saved', async () => {
    const f = await fixture({ project: 'private-project' });
    const kept = f.mem.addEntry(f.uid, f.scope, 'first').entry!;
    f.mem.addEntry(f.uid, f.scope, 'second');
    const before = snapshotTree(path.join(root, f.uid));
    const originalWrite = nativeFs.writeFileSync;
    let entryWrites = 0;
    vi.spyOn(nativeFs, 'writeFileSync').mockImplementation((...args: any[]) => {
      if (/\.md\.|\.removed\./.test(path.basename(String(args[0])))) entryWrites += 1;
      if (entryWrites === 2) throw Object.assign(new Error('private path error'), { code: 'ENOSPC' });
      return (originalWrite as any)(...args);
    });
    syncBuiltinESMExports();
    const result = f.apply([
      { action: 'replace', id: kept.id, content: 'first, revised' },
      { action: 'remove', old_text: 'second' },
      { action: 'add', content: 'third' },
    ]);
    vi.restoreAllMocks(); syncBuiltinESMExports();
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain('private path');
    expect(snapshotTree(path.join(root, f.uid))).toEqual(before);
    vi.resetModules();
    const fresh = await import('../../../src/main/features/memory');
    expect([...fresh.listEntries(f.uid, f.scope).entries].sort()).toEqual(['first', 'second']);
  });

  it('refuses a stale revision and a cancelled batch without writing', async () => {
    const f = await fixture('user');
    f.mem.addEntry(f.uid, 'user', 'first');
    const revision = (f.read() as any).revision;
    f.mem.addEntry(f.uid, 'user', 'concurrent');
    expect(f.apply([{ action: 'add', content: 'late' }], revision)).toMatchObject({ ok: false, error: expect.stringContaining('conflict') });
    const before = snapshotTree(path.join(root, f.uid));
    expect(f.apply([{ action: 'add', content: 'late' }], undefined, () => false)).toMatchObject({ ok: false, error: 'memory write cancelled' });
    expect(snapshotTree(path.join(root, f.uid))).toEqual(before);
  });
});
