import { describe, it, expect, afterEach, vi } from 'vitest';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { listWorkspaceFiles } from '../../src/main/features/conversation_files';

const prevHome = process.env.HOME;
const prevGuard = process.env.ORKAS_TCC_GUARD_FORCE;

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevGuard === undefined) delete process.env.ORKAS_TCC_GUARD_FORCE;
  else process.env.ORKAS_TCC_GUARD_FORCE = prevGuard;
});

describe('conversation workspace file listing', () => {
  it('returns a relative tree snapshot from the current workspace on disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    try {
      fs.mkdirSync(path.join(dir, 'agent_skill_review'), { recursive: true });
      fs.writeFileSync(path.join(dir, '处理索引.md'), 'index');
      fs.writeFileSync(path.join(dir, 'agent_skill_review', 'skill_batch.md'), 'skill');
      fs.writeFileSync(path.join(dir, '.hidden.md'), 'hidden');

      const result = await listWorkspaceFiles(dir);

      expect(result.root).toBe(path.resolve(dir));
      expect(result.rootExists).toBe(true);
      expect(result.truncated).toBe(false);
      // Source sort is locale-aware (Intl.Collator default); intra-script
      // order is stable but Latin-vs-CJK interleaving depends on the runner's
      // ICU locale. The renderer rebuilds the tree from relPath, so order is
      // not part of the snapshot contract — only membership + per-item shape.
      expect(result.items.map((f) => f.relPath).sort()).toEqual([
        'agent_skill_review/skill_batch.md',
        '处理索引.md',
      ].sort());
      const treeFile = result.items.find((f) => f.relPath === 'agent_skill_review/skill_batch.md');
      expect(treeFile?.path).toBe(path.join(dir, 'agent_skill_review', 'skill_batch.md'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports truncation instead of walking forever on huge workspaces', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.md'), 'a');
      fs.writeFileSync(path.join(dir, 'b.md'), 'b');

      const result = await listWorkspaceFiles(dir, { maxFiles: 1 });

      expect(result.items).toHaveLength(1);
      expect(result.truncated).toBe(true);
      expect(result.count).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an incomplete workspace when a subfolder is unreadable and still lists readable files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    const subfolder = path.join(dir, 'reports');
    fs.mkdirSync(subfolder);
    fs.writeFileSync(path.join(subfolder, 'retained.txt'), 'retained');
    fs.writeFileSync(path.join(dir, 'visible.txt'), 'visible');
    const readdir = nativeFs.promises.readdir;
    const fault = vi.spyOn(nativeFs.promises, 'readdir').mockImplementation((async (target, ...args) => {
      if (target === subfolder) throw Object.assign(new Error('Controlled directory read failure'), { code: 'EIO' });
      return Reflect.apply(readdir, nativeFs.promises, [target, ...args]);
    }) as typeof readdir);
    syncBuiltinESMExports();
    try {
      expect(await listWorkspaceFiles(dir)).toMatchObject({
        rootExists: true, readIncomplete: true, count: 1, items: [{ relPath: 'visible.txt' }],
      });
    } finally {
      fault.mockRestore();
      syncBuiltinESMExports();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps complete sorted membership and prefers shallower files when limited without synchronous traversal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    fs.mkdirSync(path.join(dir, 'a'));
    fs.writeFileSync(path.join(dir, 'z.txt'), 'z');
    fs.writeFileSync(path.join(dir, 'a', 'first.txt'), 'first');
    const read = nativeFs.readdirSync;
    let blocking = 0;
    const spy = vi.spyOn(nativeFs, 'readdirSync').mockImplementation(((p: any, ...args: any[]) => {
      if (String(p).startsWith(dir)) blocking++;
      return (read as any)(p, ...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      const all = await listWorkspaceFiles(dir);
      const limited = await listWorkspaceFiles(dir, { maxFiles: 1 });
      expect(all.items.map(f => f.relPath)).toEqual(['a/first.txt', 'z.txt']);
      expect(all.truncated).toBe(false);
      expect(limited.items.map(f => f.relPath)).toEqual(['z.txt']);
      expect(limited.truncated).toBe(true);
      expect(blocking).toBe(0);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps entry, source and result files visible when a dependency subtree exceeds the file budget', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"example"}');
      fs.writeFileSync(path.join(dir, 'src', 'main.ts'), 'export const value = 1;');
      fs.writeFileSync(path.join(dir, 'result.md'), 'Build completed');
      const original = ['package.json', 'result.md', 'src/main.ts'];
      expect((await listWorkspaceFiles(dir)).items.map(row => row.relPath).sort()).toEqual(original);

      const deps = path.join(dir, 'node_modules', 'example', 'lib');
      fs.mkdirSync(deps, { recursive: true });
      for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(deps, `file-${i}.js`), '');
      const result = await listWorkspaceFiles(dir);
      expect(result).toMatchObject({ count: 5000, truncated: true, rootExists: true });
      expect(result.items.filter(row => !row.relPath.startsWith('node_modules/')).map(row => row.relPath).sort()).toEqual(original);
      expect(result.items.filter(row => row.relPath.startsWith('node_modules/'))).toHaveLength(4997);
      expect(fs.readFileSync(path.join(dir, 'src', 'main.ts'), 'utf8')).toBe('export const value = 1;');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('honors the existing depth limit without hiding other shallow files or marking an incomplete read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    try {
      fs.mkdirSync(path.join(dir, 'a', 'deep'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'a', 'deep', 'child.txt'), 'deep');
      fs.writeFileSync(path.join(dir, 'a', 'shallow.txt'), 'shallow');
      fs.writeFileSync(path.join(dir, 'z.txt'), 'root');
      const root = await listWorkspaceFiles(dir, { maxDepth: 0 });
      expect(root.items.map(row => row.relPath)).toEqual(['z.txt']);
      expect(root.truncated).toBe(true);
      const shallow = await listWorkspaceFiles(dir, { maxDepth: 1 });
      expect(shallow.items.map(row => row.relPath).sort()).toEqual(['a/shallow.txt', 'z.txt']);
      expect(shallow.truncated).toBe(true);
      expect(shallow.readIncomplete).toBeUndefined();
      expect((await listWorkspaceFiles(dir, { maxDepth: 2 })).truncated).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not hide a visible file behind a new traversal-node cutoff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    fs.writeFileSync(path.join(dir, 'z-visible.txt'), 'visible');
    const [visible] = await nativeFs.promises.readdir(dir, { withFileTypes: true });
    const hidden = Array.from({ length: 20_000 }, (_, i) => ({ name: `.hidden-${i}`,
      isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }));
    const spy = vi.spyOn(nativeFs.promises, 'readdir').mockResolvedValueOnce([...hidden, visible] as any);
    try {
      const result = await listWorkspaceFiles(dir);
      expect(result.items.map(file => file.relPath)).toEqual(['z-visible.txt']);
      expect(result.truncated).toBe(false);
    } finally { spy.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.runIf(process.platform === 'darwin')('reports a skipped scan for macOS privacy-protected workspace roots', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-conv-files-'));
    try {
      const home = path.join(dir, 'home');
      const downloads = path.join(home, 'Downloads');
      fs.mkdirSync(downloads, { recursive: true });
      fs.writeFileSync(path.join(downloads, 'private.txt'), 'do not scan');
      process.env.HOME = home;
      process.env.ORKAS_TCC_GUARD_FORCE = '1';

      const result = await listWorkspaceFiles(downloads);

      expect(result.root).toBe(path.resolve(downloads));
      expect(result.rootExists).toBe(true);
      expect(result.scanSkipped).toBe(true);
      expect(result.items).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
