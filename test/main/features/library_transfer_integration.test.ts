import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

const sourceLookup = vi.hoisted(() => ({ before: null as null | (() => void) }));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../../src/main/features/projects', () => ({
  projectExists: async () => { sourceLookup.before?.(); return true; },
  getProject: async () => ({ project_id: 'p1' }),
}));

vi.mock('../../../src/main/features/kb_indexer', () => ({
  enqueue: vi.fn(),
  kbEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

vi.mock('../../../src/main/features/project_library_indexer', () => ({
  enqueue: vi.fn(),
}));

vi.mock('../../../src/main/features/search', () => ({
  upsertContext: vi.fn(),
  dropContext: vi.fn(),
}));

let root: string;
let previousWorkspace: string | undefined;

function globalPath(rel: string): string {
  return path.join(root, 'u1', 'cloud', 'contexts', rel);
}

function projectPath(rel: string): string {
  return path.join(root, 'u1', 'cloud', 'projects', 'p1', 'contexts', rel);
}

function seed(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

beforeEach(async () => {
  sourceLookup.before = null;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-library-transfer-'));
  previousWorkspace = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules(); vi.clearAllMocks();
  const users = await import('../../../src/main/features/users');
  users.activateUser('u1');
});

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await drainMainRuntimeForTest();
  if (previousWorkspace === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previousWorkspace;
  fs.rmSync(root, { recursive: true, force: true });
});

it.each(['file', 'folder'] as const)('preserves a %s edited during awaited project source deletion', async (kind) => {
  const entry = kind === 'file' ? 'latest.md' : 'folder';
  const relative = kind === 'file' ? entry : `${entry}/latest.md`;
  seed(projectPath(relative), 'Copied revision');
  const transfer = await import('../../../src/main/features/library_transfer');
  let edited = false;
  sourceLookup.before = () => {
    if (!edited && fs.existsSync(globalPath(entry))) {
      edited = true;
      seed(projectPath(relative), 'Saved during deletion preparation');
    }
  };

  const result = await transfer.transferLibraryEntries('u1', {
    mode: 'move', source: { scope: 'project', projectId: 'p1' }, paths: [entry], destination: { scope: 'global' },
  });

  expect(edited).toBe(true);
  expect(fs.existsSync(projectPath(relative))).toBe(true);
  expect(fs.readFileSync(projectPath(relative), 'utf8')).toBe('Saved during deletion preparation');
  // The newer two-sided revision contract retains both recoverable copies
  // once either revision changed; rollback must not remove an uncertain copy.
  expect(fs.readFileSync(globalPath(relative), 'utf8')).toBe('Copied revision');
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{ error: 'rollback_failed' }] });
});

it('fails closed when source metadata cannot establish a revision', async () => {
  const source = globalPath('unreadable.md');
  seed(source, 'Source must survive');
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const promises = (await import('node:fs/promises')).default;
  const stat = nodeFs.statSync;
  const lstat = promises.lstat;
  let syncFailures = 0;
  vi.spyOn(nodeFs, 'statSync').mockImplementation(((filename: any, ...args: any[]) => {
    if (String(filename) === source && syncFailures++ < 2) {
      throw Object.assign(new Error('Injected metadata read failure'), { code: 'EIO' });
    }
    return (stat as any)(filename, ...args);
  }) as any);
  vi.spyOn(promises, 'lstat').mockImplementation(((filename: any, ...args: any[]) => {
    if (String(filename) === source) {
      return Promise.reject(Object.assign(new Error('Injected revision read failure'), { code: 'EIO' }));
    }
    return (lstat as any)(filename, ...args);
  }) as any);
  syncBuiltinESMExports();

  const result = await transfer.transferLibraryEntries('u1', {
    mode: 'move', source: { scope: 'global' }, paths: ['unreadable.md'], destination: { scope: 'project', projectId: 'p1' },
  });

  expect(fs.existsSync(source)).toBe(true);
  expect(fs.readFileSync(source, 'utf8')).toBe('Source must survive');
  expect(fs.existsSync(projectPath('unreadable.md'))).toBe(false);
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1 });
});

it('rejects a nested symlink without scanning the directory it points to', async () => {
  const outside = path.join(root, 'outside');
  seed(path.join(outside, 'unrelated.md'), 'Outside document');
  fs.mkdirSync(projectPath('folder'), { recursive: true });
  const linked = projectPath('folder/linked');
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const promises = (await import('node:fs/promises')).default;
  const readdir = nodeFs.readdirSync;
  const opendir = promises.opendir;
  let traversedLink = false;
  const observe = (filename: unknown) => {
    const value = String(filename);
    if (value === linked || value.startsWith(`${linked}${path.sep}`)) traversedLink = true;
  };
  vi.spyOn(nodeFs, 'readdirSync').mockImplementation(((filename: any, ...args: any[]) => {
    observe(filename); return (readdir as any)(filename, ...args);
  }) as any);
  vi.spyOn(promises, 'opendir').mockImplementation(((filename: any, ...args: any[]) => {
    observe(filename); return (opendir as any)(filename, ...args);
  }) as any);
  syncBuiltinESMExports();

  const result = await transfer.transferLibraryEntries('u1', {
    mode: 'move', source: { scope: 'project', projectId: 'p1' }, paths: ['folder'], destination: { scope: 'global' },
  });

  expect(traversedLink).toBe(false);
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1 });
  expect(fs.existsSync(projectPath('folder'))).toBe(true);
  expect(fs.readFileSync(path.join(outside, 'unrelated.md'), 'utf8')).toBe('Outside document');
  expect(fs.existsSync(globalPath('folder'))).toBe(false);
});

it('preserves a replacement source even when its size and mtime match the copied file', async () => {
  const source = globalPath('same.md');
  seed(source, 'old');
  const timestamp = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(source, timestamp, timestamp);
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const copy = nodeFs.copyFileSync;
  let edited = false;
  vi.spyOn(nodeFs, 'copyFileSync').mockImplementation(((from: any, to: any, mode: any) => {
    copy(from, to, mode);
    if (String(from) === source && !edited) {
      edited = true;
      fs.writeFileSync(`${source}.replacement`, 'new');
      fs.renameSync(`${source}.replacement`, source);
      fs.utimesSync(source, timestamp, timestamp);
    }
  }) as any);
  syncBuiltinESMExports();

  const result = await transfer.transferLibraryEntries('u1', {
    mode: 'move', source: { scope: 'global' }, paths: ['same.md'], destination: { scope: 'project', projectId: 'p1' },
  });

  expect(edited).toBe(true);
  expect(fs.existsSync(source)).toBe(true);
  expect(fs.readFileSync(source, 'utf8')).toBe('new');
  expect(fs.readFileSync(projectPath('same.md'), 'utf8')).toBe('old');
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1 });
});

it.each(['global', 'project'] as const)('retains the complete copy after a %s source is partially deleted', async (scope) => {
  const source = scope === 'global' ? globalPath : projectPath;
  const destination = scope === 'global' ? projectPath : globalPath;
  seed(source('folder/first.md'), 'First original');
  seed(source('folder/second.md'), 'Second original');
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const remove = nodeFs.rmSync;
  let interrupted = false;
  vi.spyOn(nodeFs, 'rmSync').mockImplementation(((target: any, ...args: any[]) => {
    if (String(target) === source('folder') && !interrupted) {
      interrupted = true;
      fs.unlinkSync(source('folder/first.md'));
      throw Object.assign(new Error('Injected partial deletion'), { code: 'EACCES' });
    }
    return (remove as any)(target, ...args);
  }) as any);
  syncBuiltinESMExports();

  const result = await transfer.transferLibraryEntries('u1', {
    mode: 'move', paths: ['folder'],
    source: scope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: 'p1' },
    destination: scope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
  });

  expect(interrupted).toBe(true);
  expect(fs.existsSync(destination('folder/first.md'))).toBe(true);
  expect(fs.readFileSync(destination('folder/first.md'), 'utf8')).toBe('First original');
  expect(fs.readFileSync(destination('folder/second.md'), 'utf8')).toBe('Second original');
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{ error: 'rollback_failed' }] });
});

describe('library_transfer filesystem lifecycle', () => {
  it('moves bytes from the global Library to one project destination', async () => {
    seed(globalPath('inbox/plan.md'), '# durable transfer\n');
    fs.mkdirSync(projectPath('archive'), { recursive: true });
    const transfer = await import('../../../src/main/features/library_transfer');

    const result = await transfer.transferLibraryEntries('u1', {
      mode: 'move',
      source: { scope: 'global' },
      paths: ['inbox/plan.md'],
      destination: { scope: 'project', projectId: 'p1', dir: 'archive' },
    });

    expect(result).toMatchObject({
      ok: true,
      succeeded: 1,
      failed: 0,
      results: [{
        source: 'inbox/plan.md',
        destination: 'archive/plan.md',
        ok: true,
      }],
    });
    expect(fs.existsSync(globalPath('inbox/plan.md'))).toBe(false);
    expect(fs.readFileSync(projectPath('archive/plan.md'), 'utf8')).toBe('# durable transfer\n');
  });

  it.each(['global', 'project'] as const)('moves a %s file at the 200 MiB limit and keeps its bytes at the destination', async (scope) => {
    const name = 'large-notes.md';
    const original = scope === 'global' ? globalPath(name) : projectPath(name);
    const target = scope === 'global' ? projectPath(name) : globalPath(name);
    const bytes = 200 * 1024 * 1024;
    seed(original, 'start');
    fs.truncateSync(original, bytes);
    const writer = fs.openSync(original, 'r+');
    try { fs.writeSync(writer, 'end', bytes - 3, 'utf8'); }
    finally { fs.closeSync(writer); }
    const transfer = await import('../../../src/main/features/library_transfer');

    const result = await transfer.transferLibraryEntries('u1', {
      mode: 'move', paths: [name],
      source: scope === 'global' ? { scope } : { scope, projectId: 'p1' },
      destination: scope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0, results: [{ ok: true, bytes }] });
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.statSync(target).size).toBe(bytes);
    const reader = fs.openSync(target, 'r');
    try {
      const edges = Buffer.alloc(8);
      fs.readSync(reader, edges, 0, 5, 0);
      fs.readSync(reader, edges, 5, 3, bytes - 3);
      expect(edges.toString()).toBe('startend');
    } finally { fs.closeSync(reader); }
  }, 20000);

  it('moves under the first available numbered name and keeps occupied names intact', async () => {
    seed(globalPath('plan.md'), 'source version');
    seed(projectPath('plan.md'), 'existing destination');
    seed(projectPath('plan-2.md'), 'previous numbered destination');
    const transfer = await import('../../../src/main/features/library_transfer');

    const result = await transfer.transferLibraryEntries('u1', {
      mode: 'move',
      source: { scope: 'global' },
      paths: ['plan.md'],
      destination: { scope: 'project', projectId: 'p1', dir: '' },
    });

    expect(result).toMatchObject({
      ok: true,
      succeeded: 1,
      failed: 0,
      results: [{ source: 'plan.md', destination: 'plan-3.md', ok: true }],
    });
    expect(fs.existsSync(globalPath('plan.md'))).toBe(false);
    expect(fs.readFileSync(projectPath('plan.md'), 'utf8')).toBe('existing destination');
    expect(fs.readFileSync(projectPath('plan-2.md'), 'utf8')).toBe('previous numbered destination');
    expect(fs.readFileSync(projectPath('plan-3.md'), 'utf8')).toBe('source version');
  });

  it('keeps the original empty folder when moving a same-named folder within the global Library', async () => {
    seed(globalPath('inbox/quarter.4/notes.md'), 'source notes');
    const existing = globalPath('archive/quarter.4');
    fs.mkdirSync(existing, { recursive: true });
    const identity = fs.statSync(existing).ino;
    const { transferLibraryEntries } = await import('../../../src/main/features/library_transfer');

    const result = await transferLibraryEntries('u1', {
      mode: 'move', source: { scope: 'global' }, paths: ['inbox/quarter.4'],
      destination: { scope: 'global', dir: 'archive' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0, results: [
      { source: 'inbox/quarter.4', destination: 'archive/quarter.4-2', ok: true },
    ] });
    expect(fs.existsSync(globalPath('inbox/quarter.4'))).toBe(false);
    expect(fs.statSync(existing).ino).toBe(identity);
    expect(fs.readdirSync(existing)).toEqual([]);
    expect(fs.readFileSync(globalPath('archive/quarter.4-2/notes.md'), 'utf8')).toBe('source notes');
  });

  it('keeps both files when two moves race for the same project Library name', async () => {
    seed(projectPath('first/estimate.md'), 'First original estimate');
    seed(projectPath('second/estimate.md'), 'Second original estimate');
    fs.mkdirSync(projectPath('archive'), { recursive: true });
    const { transferLibraryEntries } = await import('../../../src/main/features/library_transfer');
    const nodeFsp = (await import('node:fs/promises')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const waits = new Map(['first', 'second'].map(folder => {
      let entered!: () => void;
      const entry = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      return [projectPath(`${folder}/estimate.md`), { entry, entered, gate, release }] as const;
    }));
    const originalStat = nodeFsp.stat;
    // Pause both real requests at the file-tree scan that used to separate the
    // empty-target check from the overwriting rename.
    const seam = vi.spyOn(nodeFsp, 'stat').mockImplementation((async (target, options) => {
      const wait = waits.get(String(target));
      if (wait) {
        wait.entered();
        await wait.gate;
      }
      return originalStat(target, options);
    }) as typeof originalStat);
    syncBuiltinESMExports();
    const move = (folder: string) => transferLibraryEntries('u1', {
      mode: 'move', source: { scope: 'project', projectId: 'p1' },
      destination: { scope: 'project', projectId: 'p1', dir: 'archive' },
      paths: [`${folder}/estimate.md`],
    });
    const first = move('first');
    const second = move('second');
    try {
      await Promise.all([...waits.values()].map(wait => wait.entry));
      waits.get(projectPath('first/estimate.md'))!.release();
      expect(await first).toMatchObject({ succeeded: 1, results: [{ destination: 'archive/estimate.md' }] });
      waits.get(projectPath('second/estimate.md'))!.release();
      const result = await second;
      expect(fs.readFileSync(projectPath('archive/estimate.md'), 'utf8')).toBe('First original estimate');
      expect(result).toMatchObject({ succeeded: 1, results: [{ destination: 'archive/estimate-2.md' }] });
      expect(fs.readFileSync(projectPath('archive/estimate-2.md'), 'utf8')).toBe('Second original estimate');
      expect(fs.existsSync(projectPath('first/estimate.md'))).toBe(false);
      expect(fs.existsSync(projectPath('second/estimate.md'))).toBe(false);
    } finally {
      for (const wait of waits.values()) wait.release();
      await Promise.allSettled([first, second]);
      seam.mockRestore();
      syncBuiltinESMExports();
    }
  }, 10_000);
});


it.each([
  ['global', 'file'], ['global', 'directory'],
  ['project', 'file'], ['project', 'directory'],
] as const)('preserves concurrent destinations when moving a %s Library %s', async (destinationScope, kind) => {
  const destination = destinationScope === 'global' ? globalPath : projectPath;
  const source = destinationScope === 'global' ? projectPath : globalPath;
  const name = kind === 'file' ? 'source.md' : 'source-folder';
  const sourceFile = kind === 'file' ? source(name) : source(`${name}/copied.md`);
  const target = destination(`archive/${name}`);
  const winner = kind === 'file' ? target : path.join(target, 'winner.md');
  const numbered = kind === 'file' ? 'archive/source-2.md' : 'archive/source-folder-2';
  seed(sourceFile, 'Preserved move source'); fs.mkdirSync(destination('archive'), { recursive: true });
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const copy = nodeFs.copyFileSync;
  const mkdir = nodeFs.mkdirSync;
  let injected = false;
  const injectWinner = (filename: unknown) => {
    if (String(filename) === target && !injected) {
      injected = true;
      if (kind === 'directory') mkdir(target);
      fs.writeFileSync(winner, 'Preserved destination winner');
    }
  };
  const spy = kind === 'file'
    ? vi.spyOn(nodeFs, 'copyFileSync').mockImplementation((from, to, mode) => {
      injectWinner(to);
      copy(from, to, mode);
    })
    : vi.spyOn(nodeFs, 'mkdirSync').mockImplementation(((directory, options) => {
      injectWinner(directory);
      return mkdir(directory, options);
    }) as typeof mkdir);
  syncBuiltinESMExports();
  let result: Awaited<ReturnType<typeof transfer.transferLibraryEntries>>;
  try {
    result = await transfer.transferLibraryEntries('u1', {
      mode: 'move', paths: [name],
      source: destinationScope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
      destination: destinationScope === 'global' ? { scope: 'global', dir: 'archive' }
        : { scope: 'project', projectId: 'p1', dir: 'archive' },
    });
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(injected).toBe(true);
  expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0, results: [
    { source: name, destination: numbered, ok: true },
  ] });
  expect(fs.existsSync(source(name))).toBe(false);
  expect(fs.readFileSync(winner, 'utf8')).toBe('Preserved destination winner');
  if (kind === 'directory') expect(fs.readdirSync(target)).toEqual(['winner.md']);
  const movedFile = kind === 'file' ? destination(numbered) : destination(`${numbered}/copied.md`);
  expect(fs.readFileSync(movedFile, 'utf8')).toBe('Preserved move source');
});


it('keeps the source of a failed cross-Library move and reports its encoding', async () => {
  const source = globalPath('mixed.md');
  const bytes = Buffer.from([0x61, 0x0a, 0xa3]);
  seed(source, 'temporary fixture');
  fs.writeFileSync(source, bytes);
  const { transferLibraryEntries } = await import('../../../src/main/features/library_transfer');
  const result = await transferLibraryEntries('u1', {
    mode: 'move', paths: ['mixed.md'],
    source: { scope: 'global' }, destination: { scope: 'project', projectId: 'p1' },
  });
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{
    ok: false, error: 'invalid_source_encoding', message: expect.stringContaining('UTF-8'),
  }] });
  expect(fs.readFileSync(source)).toEqual(bytes);
  expect(fs.existsSync(projectPath('mixed.md'))).toBe(false);
});

it('continues a same-Library move batch after a recoverable parent-directory failure', async () => {
  seed(globalPath('blocked.md'), 'Preserved failed source');
  seed(globalPath('ready.md'), 'Successful move source');
  fs.mkdirSync(globalPath('archive'), { recursive: true });
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const mkdir = nodeFs.mkdirSync; let failed = false;
  const spy = vi.spyOn(nodeFs, 'mkdirSync').mockImplementation(((directory: any, ...args: any[]) => {
    if (String(directory) === globalPath('archive') && !failed) {
      failed = true; throw Object.assign(new Error('Injected parent failure'), { code: 'EACCES' });
    }
    return (mkdir as any)(directory, ...args);
  }) as any); syncBuiltinESMExports();
  let result: any;
  try {
    result = await transfer.transferLibraryEntries('u1', {
      mode: 'move', source: { scope: 'global' }, paths: ['blocked.md', 'ready.md'],
      destination: { scope: 'global', dir: 'archive' },
    });
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(failed).toBe(true);
  expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 1, results: [
    { source: 'blocked.md', ok: false, error: 'transfer_failed' },
    { source: 'ready.md', ok: true },
  ] });
  expect(fs.readFileSync(globalPath('blocked.md'), 'utf8')).toBe('Preserved failed source');
  expect(fs.existsSync(globalPath('archive/blocked.md'))).toBe(false);
  expect(fs.existsSync(globalPath('ready.md'))).toBe(false);
  expect(fs.readFileSync(globalPath('archive/ready.md'), 'utf8')).toBe('Successful move source');
  const kb = await import('../../../src/main/features/kb_indexer');
  expect(kb.enqueue).toHaveBeenCalledTimes(2);
  expect(kb.enqueue).toHaveBeenNthCalledWith(1, 'u1', 'ready.md', 'delete');
  expect(kb.enqueue).toHaveBeenNthCalledWith(2, 'u1', 'archive/ready.md', 'upsert');
});

it('keeps the original file and permits retry if removal fails after a same-Library numbered publish', async () => {
  const from = globalPath('notes.md');
  const existing = globalPath('archive/notes.md');
  const numbered = globalPath('archive/notes-2.md');
  seed(from, 'Original notes');
  seed(existing, 'Existing notes');
  const { transferLibraryEntries } = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const unlink = nodeFs.unlinkSync;
  const seam = vi.spyOn(nodeFs, 'unlinkSync').mockImplementation(entry => {
    if (String(entry) === from) throw Object.assign(new Error('Injected source removal failure'), { code: 'EACCES' });
    unlink(entry);
  });
  syncBuiltinESMExports();
  const move = () => transferLibraryEntries('u1', {
    mode: 'move', source: { scope: 'global' }, paths: ['notes.md'],
    destination: { scope: 'global', dir: 'archive' },
  });
  try {
    expect(await move()).toMatchObject({ succeeded: 0, results: [{ ok: false }] });
    expect(fs.readFileSync(from, 'utf8')).toBe('Original notes');
    expect(fs.readFileSync(existing, 'utf8')).toBe('Existing notes');
    expect(fs.existsSync(numbered)).toBe(false);
  } finally { seam.mockRestore(); syncBuiltinESMExports(); }
  expect(await move()).toMatchObject({ succeeded: 1, results: [{ ok: true, destination: 'archive/notes-2.md' }] });
  expect(fs.existsSync(from)).toBe(false);
  expect(fs.readFileSync(numbered, 'utf8')).toBe('Original notes');
});

it.each(['global', 'project'] as const)(
  'keeps a recoverable numbered copy when recursive deletion partially removes a %s move source',
  async (sourceScope) => {
    const source = sourceScope === 'global' ? globalPath : projectPath;
    const destination = sourceScope === 'global' ? projectPath : globalPath;
    seed(source('folder/first.md'), 'First original document');
    seed(source('folder/second.md'), 'Second original document');
    seed(destination('folder/existing.md'), 'Existing destination');
    const transfer = await import('../../../src/main/features/library_transfer');
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const remove = nodeFs.rmSync;
    let injected = false;
    const spy = vi.spyOn(nodeFs, 'rmSync').mockImplementation(((entry: any, options: any) => {
      if (String(entry) === source('folder') && !injected) {
        injected = true;
        nodeFs.unlinkSync(source('folder/first.md'));
        throw Object.assign(new Error('Injected partial directory removal'), { code: 'EACCES' });
      }
      return remove(entry, options);
    }) as any);
    syncBuiltinESMExports();
    let result: any;
    try {
      result = await transfer.transferLibraryEntries('u1', {
        mode: 'move', paths: ['folder'],
        source: sourceScope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: 'p1' },
        destination: sourceScope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
      });
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(injected).toBe(true);
    expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [
      { destination: 'folder-2', ok: false, error: 'rollback_failed' },
    ] });
    expect(fs.readFileSync(destination('folder/existing.md'), 'utf8')).toBe('Existing destination');
    for (const [name, body] of [['first.md', 'First original document'], ['second.md', 'Second original document']]) {
      const remaining = [source(`folder/${name}`), destination(`folder-2/${name}`)]
        .filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8'));
      expect(remaining, `Recoverable original ${name}`).toContain(body);
    }
    // The normal Library consumers must expose the retained complete copy.
    if (sourceScope === 'global') {
      const projectFiles = await import('../../../src/main/features/project_files');
      expect(await projectFiles.listProjectFiles('u1', 'p1')).toEqual(expect.arrayContaining([
        expect.objectContaining({ relPath: 'folder-2/first.md' }),
        expect.objectContaining({ relPath: 'folder-2/second.md' }),
      ]));
      expect(await projectFiles.readProjectTextFile('u1', 'p1', 'folder-2/first.md'))
        .toMatchObject({ ok: true, content: 'First original document' });
    } else {
      const contexts = await import('../../../src/main/features/contexts');
      expect(contexts.readContextFile('folder-2/first.md'))
        .toMatchObject({ ok: true, content: 'First original document' });
    }
  },
);

it.each(['global', 'project'] as const)(
  'preserves a saved %s source revision changed after copying but before removal',
  async (sourceScope) => {
    const source = sourceScope === 'global' ? globalPath : projectPath;
    const destination = sourceScope === 'global' ? projectPath : globalPath;
    seed(source('revision.md'), 'Original copied revision');
    const transfer = await import('../../../src/main/features/library_transfer');
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const copy = nodeFs.copyFileSync;
    let edited = false;
    const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation(((from: any, to: any, mode: any) => {
      copy(from, to, mode);
      if (String(from) === source('revision.md') && !edited) {
        edited = true;
        nodeFs.writeFileSync(source('revision.md'), 'Newer saved revision must survive');
      }
    }) as any);
    syncBuiltinESMExports();
    let result: any;
    try {
      result = await transfer.transferLibraryEntries('u1', {
        mode: 'move', paths: ['revision.md'],
        source: sourceScope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: 'p1' },
        destination: sourceScope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
      });
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(edited).toBe(true);
    const revisions = [source('revision.md'), destination('revision.md')]
      .filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8'));
    expect(revisions).toContain('Newer saved revision must survive');
    expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1 });
  },
);

it.each(['global', 'project'] as const)(
  'preserves a nested %s document saved after its folder copy',
  async (sourceScope) => {
    const source = sourceScope === 'global' ? globalPath : projectPath;
    const destination = sourceScope === 'global' ? projectPath : globalPath;
    seed(source('folder/nested/revision.md'), 'Original nested revision');
    const transfer = await import('../../../src/main/features/library_transfer');
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const copy = nodeFs.cpSync;
    let edited = false;
    const spy = vi.spyOn(nodeFs, 'cpSync').mockImplementation(((from: any, to: any, options: any) => {
      copy(from, to, options);
      if (String(from) === source('folder') && !edited) {
        edited = true;
        nodeFs.writeFileSync(source('folder/nested/revision.md'), 'Newer saved nested revision');
      }
    }) as any);
    syncBuiltinESMExports();
    let result: any;
    try {
      result = await transfer.transferLibraryEntries('u1', {
        mode: 'move', paths: ['folder'],
        source: sourceScope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: 'p1' },
        destination: sourceScope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
      });
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(edited).toBe(true);
    expect(fs.readFileSync(source('folder/nested/revision.md'), 'utf8')).toBe('Newer saved nested revision');
    expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1 });
    expect(fs.readFileSync(destination('folder/nested/revision.md'), 'utf8')).toBe('Original nested revision');
  },
);

it.each(['global', 'project'] as const)(
  'completes the local move and retains the destination if %s source indexing fails after source removal',
  async (sourceScope) => {
    const source = sourceScope === 'global' ? globalPath : projectPath;
    const destination = sourceScope === 'global' ? projectPath : globalPath;
    seed(source('receipt.md'), 'Recoverable after post-delete failure');
    const transfer = await import('../../../src/main/features/library_transfer');
    const indexer = sourceScope === 'global'
      ? await import('../../../src/main/features/kb_indexer')
      : await import('../../../src/main/features/project_library_indexer');
    const enqueue = vi.spyOn(indexer, 'enqueue').mockImplementation((...args: any[]) => {
      if (args[args.length - 1] === 'delete') throw new Error('Injected derived-index failure');
    });
    let result: any;
    try {
      result = await transfer.transferLibraryEntries('u1', {
        mode: 'move', paths: ['receipt.md'],
        source: sourceScope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: 'p1' },
        destination: sourceScope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
      });
    } finally { enqueue.mockRestore(); }
    expect(fs.existsSync(source('receipt.md'))).toBe(false);
    expect(fs.readFileSync(destination('receipt.md'), 'utf8')).toBe('Recoverable after post-delete failure');
    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0, results: [{ ok: true, source: 'receipt.md', destination: 'receipt.md' }] });
  },
);

it('checks the source revision after awaited project deletion validation', async () => {
  seed(projectPath('latest.md'), 'Copied original');
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const copy = nodeFs.copyFileSync; let copied = false; let edited = false;
  sourceLookup.before = () => {
    if (copied && !edited) {
      edited = true; fs.writeFileSync(projectPath('latest.md'), 'Saved during asynchronous source validation');
    }
  };
  const spy = vi.spyOn(nodeFs, 'copyFileSync').mockImplementation(((from: any, to: any, mode: any) => {
    copy(from, to, mode); if (String(from) === projectPath('latest.md')) copied = true;
  }) as any);
  syncBuiltinESMExports(); let result: any;
  try {
    result = await transfer.transferLibraryEntries('u1', {mode:'move', paths:['latest.md'],
      source:{scope:'project', projectId:'p1'}, destination:{scope:'global'}});
  } finally { spy.mockRestore(); syncBuiltinESMExports(); sourceLookup.before = null; }
  expect(edited).toBe(true);
  expect(fs.readFileSync(projectPath('latest.md'), 'utf8')).toBe('Saved during asynchronous source validation');
  expect(fs.readFileSync(globalPath('latest.md'), 'utf8')).toBe('Copied original');
  expect(result).toMatchObject({ok:true,succeeded:0,failed:1});
});

it.each([
  ['global', 'file'], ['global', 'directory'],
  ['project', 'file'], ['project', 'directory'],
] as const)('preserves an edited destination when deleting a %s %s move source fails', async (sourceScope, kind) => {
  const source = sourceScope === 'global' ? globalPath : projectPath;
  const destination = sourceScope === 'global' ? projectPath : globalPath;
  const name = kind === 'file' ? 'rollback.md' : 'rollback-folder';
  const rel = kind === 'file' ? name : `${name}/note.md`;
  seed(source(rel), 'Original source remains recoverable');
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  let injected = false;
  const method = kind === 'file' ? 'unlinkSync' : 'rmSync';
  const remove = nodeFs[method];
  const spy = vi.spyOn(nodeFs, method).mockImplementation(((entry: any, ...args: any[]) => {
    if (String(entry) === source(name) && !injected) {
      injected = true;
      fs.writeFileSync(destination(rel), 'New destination edit must survive rollback');
      throw Object.assign(new Error('Injected source removal failure'), { code: 'EACCES' });
    }
    return (remove as any)(entry, ...args);
  }) as any);
  syncBuiltinESMExports();
  let result: any;
  try {
    result = await transfer.transferLibraryEntries('u1', { mode: 'move', paths: [name],
      source: sourceScope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: 'p1' },
      destination: sourceScope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
    });
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(injected).toBe(true);
  expect(fs.readFileSync(source(rel), 'utf8')).toBe('Original source remains recoverable');
  expect(fs.existsSync(destination(rel))).toBe(true);
  expect(fs.readFileSync(destination(rel), 'utf8')).toBe('New destination edit must survive rollback');
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{ error: 'rollback_failed' }] });
});

it.each([
  ['global', 'file'], ['global', 'directory'],
  ['project', 'file'], ['project', 'directory'],
] as const)('retains the original %s %s source if its destination is saved during post-copy work', async (sourceScope, kind) => {
  const source = sourceScope === 'global' ? globalPath : projectPath;
  const destination = sourceScope === 'global' ? projectPath : globalPath;
  const name = kind === 'file' ? 'changed.md' : 'changed-folder';
  const rel = kind === 'file' ? name : `${name}/note.md`;
  seed(source(rel), 'Original move revision');
  const transfer = await import('../../../src/main/features/library_transfer');
  const nodeFs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const method = kind === 'file' ? 'copyFileSync' : 'cpSync';
  const copy = nodeFs[method]; let edited = false;
  const spy = vi.spyOn(nodeFs, method).mockImplementation(((from: any, to: any, options: any) => {
    (copy as any)(from, to, options);
    if (String(from) === source(name)) queueMicrotask(() => {
      fs.writeFileSync(destination(rel), 'Saved destination revision'); edited = true;
    });
  }) as any);
  syncBuiltinESMExports(); let result: any;
  try {
    result = await transfer.transferLibraryEntries('u1', { mode: 'move', paths: [name],
      source: sourceScope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: 'p1' },
      destination: sourceScope === 'global' ? { scope: 'project', projectId: 'p1' } : { scope: 'global' },
    });
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(edited).toBe(true);
  expect(fs.existsSync(source(rel))).toBe(true);
  expect(fs.readFileSync(source(rel), 'utf8')).toBe('Original move revision');
  expect(fs.readFileSync(destination(rel), 'utf8')).toBe('Saved destination revision');
  expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{ error: 'rollback_failed' }] });
});
