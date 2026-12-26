import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const mutableFs = createRequire(import.meta.url)('node:fs') as typeof fs;
import * as os from 'node:os';
import * as path from 'node:path';

import { makeMinimalPptx, makeMinimalXlsx } from '../../fixtures/make-minimal-office';

let tmpDir: string;
let prevWs: string | undefined;


const enqueueCalls: Array<{ userId: string; projectId: string; name: string; op: string }> = [];

vi.mock('../../../src/main/features/projects', () => ({
  projectExists: async () => true,
  getProject: async () => null,
}));

vi.mock('../../../src/main/features/project_library_indexer', () => ({
  enqueue: (userId: string, projectId: string, name: string, op = 'upsert') => {
    enqueueCalls.push({ userId, projectId, name, op });
  },
}));

// High-fidelity Office rendering has its own deterministic engine contract
// tests. Keep project filesystem tests independent of the bundled binary.
vi.mock('../../../src/main/features/office/office_engine', () => ({
  officeCliAvailable: () => false,
  runOfficeCli: vi.fn(),
  closeOfficeFile: vi.fn(),
}));

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-project-files-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  enqueueCalls.length = 0;
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function projectEditRevision(files: typeof import('../../../src/main/features/project_files'), name: string): Promise<string> {
  const snapshot = await files.readProjectTextFile('u1', 'p1', name);
  if (!snapshot.ok || !snapshot.editRevision) throw new Error('Expected an editable source');
  return snapshot.editRevision;
}

describe('project_files › explicit versioned replacement', () => {
  it.runIf(process.platform !== 'win32')('continues to reject editing a read-only project Library source', async () => {
    const files = await import('../../../src/main/features/project_files');
    expect(await files.uploadProjectFile('u1', 'p1', 'locked.md', Buffer.from('Protected procedure'))).toMatchObject({ ok: true });
    const resolved = await files.resolveProjectFileAbsPath('u1', 'p1', 'locked.md');
    if (!resolved.ok) throw new Error('saved source precondition failed');
    fs.chmodSync(resolved.absPath, 0o444);
    try {
      expect(await files.updateProjectTextFile('u1', 'p1', 'locked.md', 'changed', await projectEditRevision(files, 'locked.md'))).toMatchObject({ ok: false });
      expect(await files.readProjectTextFile('u1', 'p1', 'locked.md')).toMatchObject({ content: 'Protected procedure' });
      expect(enqueueCalls).toHaveLength(1);
    } finally { fs.chmodSync(resolved.absPath, 0o644); }
  });

  it('does not publish an incomplete project upload after a short write and permits one complete retry', async () => {
    const files = await import('../../../src/main/features/project_files');
    expect(await files.uploadProjectFile('u1', 'p1', 'prior.md', Buffer.from('Prior complete source'))).toMatchObject({ ok: true });
    const { projectFilesDir } = await import('../../../src/main/paths');
    const root = projectFilesDir('u1', 'p1');
    const target = path.join(root, 'procedure.md');
    const originalWrite = fs.writeFileSync;
    const write = vi.spyOn(mutableFs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: any, options: any) => {
      if (String(file) === target || String(file).startsWith(target + '.')) {
        originalWrite(file, Buffer.from(data).subarray(0, 7), options);
        throw Object.assign(new Error('controlled short upload'), { code: 'ENOSPC' });
      }
      return originalWrite(file, data, options);
    }) as typeof fs.writeFileSync);
    syncBuiltinESMExports();
    try {
      expect(await files.uploadProjectFile('u1', 'p1', 'procedure.md', Buffer.from('New complete procedure'))).toMatchObject({ ok: false });
    } finally { write.mockRestore(); syncBuiltinESMExports(); }
    expect(await files.listProjectFiles('u1', 'p1')).toMatchObject([{ name: 'prior.md' }]);
    expect(fs.readdirSync(root)).toEqual(['prior.md']);
    expect(await files.readProjectTextFile('u1', 'p1', 'prior.md')).toMatchObject({ content: 'Prior complete source' });
    expect(enqueueCalls).toHaveLength(1);
    expect(await files.uploadProjectFile('u1', 'p1', 'procedure.md', Buffer.from('New complete procedure'))).toMatchObject({ ok: true, info: { relPath: 'procedure.md' } });
    vi.resetModules();
    expect(await (await import('../../../src/main/features/project_files')).readProjectTextFile('u1', 'p1', 'procedure.md')).toMatchObject({ content: 'New complete procedure' });
    expect(enqueueCalls).toHaveLength(2);
  });

  it('preserves the saved project Library source after a partial edit failure and permits retry', async () => {
    const files = await import('../../../src/main/features/project_files');
    const uploaded = await files.uploadProjectFile('u1', 'p1', 'procedure.md', Buffer.from('Original complete procedure'));
    expect(uploaded.ok).toBe(true);
    expect(await files.updateProjectTextFile('u1', 'p1', 'procedure.md', 'Current complete procedure', await projectEditRevision(files, 'procedure.md'))).toMatchObject({ ok: true });
    expect(await files.readProjectTextFile('u1', 'p1', 'procedure.md')).toMatchObject({ content: 'Current complete procedure' });
    const resolved = await files.resolveProjectFileAbsPath('u1', 'p1', 'procedure.md');
    if (!resolved.ok) throw new Error('saved source precondition failed');
    const target = resolved.absPath;
    if (process.platform !== 'win32') fs.chmodSync(target, 0o640);
    const enqueueCount = enqueueCalls.length;
    const editRevision = await projectEditRevision(files, 'procedure.md');
    const originalWrite = fs.writeFileSync;
    const write = vi.spyOn(mutableFs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: any, options: any) => {
      const staged = typeof file === 'number' && String(data) === 'New complete procedure';
      if (staged || String(file) === target || String(file).startsWith(target + '.')) {
        originalWrite(file, String(data).slice(0, 7), options);
        throw Object.assign(new Error('controlled short write'), { code: 'ENOSPC' });
      }
      return originalWrite(file, data, options);
    }) as typeof fs.writeFileSync);
    syncBuiltinESMExports();
    try {
      expect(await files.updateProjectTextFile('u1', 'p1', 'procedure.md', 'New complete procedure', editRevision)).toMatchObject({ ok: false });
    } finally { write.mockRestore(); syncBuiltinESMExports(); }
    expect(fs.readFileSync(target, 'utf8')).toBe('Current complete procedure');
    expect(await files.readProjectTextFile('u1', 'p1', 'procedure.md')).toMatchObject({ content: 'Current complete procedure' });
    expect(fs.readdirSync(path.dirname(target)).filter(n => n.startsWith('procedure.md'))).toEqual(['procedure.md']);
    expect(enqueueCalls).toHaveLength(enqueueCount);
    const priorMask = process.platform === 'win32' ? undefined : process.umask(0o077);
    try {
      expect(await files.updateProjectTextFile('u1', 'p1', 'procedure.md', 'New complete procedure', editRevision)).toMatchObject({ ok: true });
      if (priorMask !== undefined) expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    } finally {
      if (priorMask !== undefined) process.umask(priorMask);
    }
    vi.resetModules();
    expect(await (await import('../../../src/main/features/project_files')).readProjectTextFile('u1', 'p1', 'procedure.md')).toMatchObject({ content: 'New complete procedure' });
  });

  it.each([
    { name: 'orders.csv', bom: '\uFEFF', preview: false },
    { name: 'preview.tsv', bom: '\uFEFF', preview: true },
    { name: 'control.csv', bom: '', preview: true },
  ])('preserves the UTF-8 format of $name across consecutive Library saves', async ({ name, bom, preview }) => {
    const files = await import('../../../src/main/features/project_files');
    const separator = name.endsWith('.tsv') ? '\t' : ',';
    const original = `地区${separator}金额\r\n华东${separator}100\r\n`;
    const first = original.replace('100', '101');
    const second = original.replace('100', '102');
    expect(await files.uploadProjectFile('u1', 'p1', name, Buffer.from(bom + original))).toMatchObject({ ok: true });
    const resolved = await files.resolveProjectFileAbsPath('u1', 'p1', name);
    if (!resolved.ok) throw new Error('Missing Library source');
    const snapshot = await files.readProjectTextFile('u1', 'p1', name, preview);
    if (!snapshot.ok || !snapshot.editRevision) throw new Error('Expected an editable source');
    expect(snapshot.content).toBe(original);

    const saved = await files.updateProjectTextFile('u1', 'p1', name, first, snapshot.editRevision);
    if (!saved.ok) throw new Error(saved.error);
    expect.soft(fs.readFileSync(resolved.absPath)).toEqual(Buffer.from(bom + first));
    const savedAgain = await files.updateProjectTextFile('u1', 'p1', name, second, saved.editRevision);
    expect(savedAgain).toMatchObject({ ok: true });
    expect.soft(fs.readFileSync(resolved.absPath)).toEqual(Buffer.from(bom + second));
    expect(await files.readProjectTextFile('u1', 'p1', name, preview)).toMatchObject({ ok: true, content: second });
  });

  it('preserves the current Library bytes when only the original encoding marker has changed', async () => {
    const files = await import('../../../src/main/features/project_files');
    const name = 'orders.csv';
    const body = '地区,金额\r\n华东,100\r\n';
    const current = Buffer.from(body);
    expect(await files.uploadProjectFile('u1', 'p1', name, Buffer.from('\uFEFF' + body))).toMatchObject({ ok: true });
    const editRevision = await projectEditRevision(files, name);
    const resolved = await files.resolveProjectFileAbsPath('u1', 'p1', name);
    if (!resolved.ok) throw new Error('Missing Library source');
    fs.writeFileSync(resolved.absPath, current);
    const enqueueCount = enqueueCalls.length;

    expect(await files.updateProjectTextFile('u1', 'p1', name, body.replace('100', '101'), editRevision))
      .toEqual({ ok: false, error: 'file_edit_conflict' });
    expect(fs.readFileSync(resolved.absPath)).toEqual(current);
    expect(enqueueCalls).toHaveLength(enqueueCount);
  });

  it('stores a large text upload while retaining the whole-text preview/edit limit', async () => {
    const files = await import('../../../src/main/features/project_files');
    const bytes = Buffer.alloc(6 * 1024 * 1024, 'a');
    const uploaded = await files.uploadProjectFile('u1', 'p1', 'large.csv', bytes);
    expect(uploaded).toMatchObject({ ok: true, info: { bytes: bytes.length } });
    expect(await files.readProjectTextFile('u1', 'p1', 'large.csv')).toMatchObject({ ok: false });
    expect(await files.updateProjectTextFile('u1', 'p1', 'large.csv', bytes.toString(), 'known-revision')).toMatchObject({ ok: false });
    const resolved = await files.resolveProjectFileAbsPath('u1', 'p1', 'large.csv');
    if (!resolved.ok) throw new Error('Missing stored source');
    expect(fs.readFileSync(resolved.absPath).equals(bytes)).toBe(true);
    expect(enqueueCalls).toHaveLength(1);
  });

  it.each(['txt', 'pdf'])('imports exactly 200 MiB of %s from disk without a full-file read and rejects the next byte', async (ext) => {
    const files = await import('../../../src/main/features/project_files');
    const name = 'large.' + ext;
    const source = path.join(tmpDir, name);
    fs.closeSync(fs.openSync(source, 'w'));
    fs.truncateSync(source, 200 * 1024 * 1024);
    const read = vi.spyOn(fs.promises, 'readFile');
    const imported = await files.importProjectFileFromPath('u1', 'p1', name, source);
    expect(imported).toMatchObject({ ok: true, info: { bytes: 200 * 1024 * 1024 } });
    expect(read.mock.calls.some(([file]) => file === source)).toBe(false);
    fs.truncateSync(source, 200 * 1024 * 1024 + 1);
    expect(await files.importProjectFileFromPath('u1', 'p1', 'too-large.' + ext, source)).toMatchObject({ ok: false });
    expect((await files.listProjectFiles('u1', 'p1')).map(file => file.name)).toEqual([name]);
    expect(enqueueCalls).toHaveLength(1);
  }, 60_000); // This case validates and copies a real file at the 200 MiB limit.

  it('copies large text but rejects malformed UTF-8 beyond the former 5 MiB boundary', async () => {
    const files = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'large.txt');
    fs.writeFileSync(source, Buffer.alloc(6 * 1024 * 1024, 'a'));
    expect(await files.copyProjectEntryFromPath('u1', 'p1', source, 'copied.txt')).toMatchObject({ ok: true });
    fs.appendFileSync(source, Buffer.from([0xff]));
    expect(await files.importProjectFileFromPath('u1', 'p1', 'invalid.txt', source)).toMatchObject({ ok: false });
    expect((await files.listProjectFiles('u1', 'p1')).map(file => file.name)).toEqual(['copied.txt']);
  });

  it('preserves the successful copy when two streaming validations target the same name', async () => {
    const files = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'source.txt');
    fs.writeFileSync(source, 'concurrent copy sentinel');
    const results = await Promise.all([
      files.copyProjectEntryFromPath('u1', 'p1', source, 'copied.txt'),
      files.copyProjectEntryFromPath('u1', 'p1', source, 'copied.txt'),
    ]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.find(result => !result.ok)).toMatchObject({ ok: false, error: 'target_exists' });
    expect(await files.readProjectTextFile('u1', 'p1', 'copied.txt'))
      .toMatchObject({ ok: true, content: 'concurrent copy sentinel' });
  });

  it('preserves create-only saves and protects a newer user edit from a stale save', async () => {
    const files = await import('../../../src/main/features/project_files');
    await files.uploadProjectFile('u1', 'p1', 'report.md', Buffer.from('Original'));
    const working = path.join(tmpDir, 'working.md');
    const copied = vi.fn(() => expect(fs.readFileSync(working, 'utf8')).toBe('Original'));
    const checkout = await files.checkoutProjectFile('u1', 'p1', 'report.md', working, copied);
    expect(copied).toHaveBeenCalledTimes(1);
    expect(checkout.ok).toBe(true);
    if (!checkout.ok) throw new Error('checkout failed');
    expect(fs.readFileSync(working, 'utf8')).toBe('Original');
    fs.writeFileSync(working, 'Agent revision');
    expect(await files.copyProjectEntryFromPath('u1', 'p1', working, 'report.md'))
      .toMatchObject({ ok: false, error: 'target_exists' });
    expect(await files.checkoutProjectFile('u1', 'p1', 'report.md', working, copied)).toMatchObject({ ok: false });
    expect(copied).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(working, 'utf8')).toBe('Agent revision');
    const saved = await files.replaceProjectFileFromPath('u1', 'p1', working, 'report.md', checkout.revision);
    expect(saved.ok).toBe(true);
    expect(await files.readProjectTextFile('u1', 'p1', 'report.md')).toMatchObject({ content: 'Agent revision' });
    if (!saved.ok) throw new Error('save failed');
    await files.updateProjectTextFile('u1', 'p1', 'report.md', 'Newer user edit', await projectEditRevision(files, 'report.md'));
    expect(await files.replaceProjectFileFromPath('u1', 'p1', working, 'report.md', saved.revision))
      .toMatchObject({ ok: false, error: expect.stringContaining('conflict') });
    expect(await files.readProjectTextFile('u1', 'p1', 'report.md')).toMatchObject({ content: 'Newer user edit' });
    expect(enqueueCalls.filter((call) => call.name === 'report.md')).toHaveLength(3);
  });

  it('binds revisions to the project and supports binary deliverables without text conversion', async () => {
    const files = await import('../../../src/main/features/project_files');
    const original = Buffer.from([0, 255, 12, 200]);
    for (const pid of ['p1', 'p2']) await files.uploadProjectFile('u1', pid, 'report.pdf', original);
    const working = path.join(tmpDir, 'working.pdf');
    const checkout = await files.checkoutProjectFile('u1', 'p1', 'report.pdf', working);
    if (!checkout.ok) throw new Error('checkout failed');
    expect(fs.readFileSync(working)).toEqual(original);
    fs.writeFileSync(working, Buffer.from([0, 254, 200]));
    expect(await files.replaceProjectFileFromPath('u1', 'p2', working, 'report.pdf', checkout.revision))
      .toMatchObject({ ok: false, error: expect.stringContaining('conflict') });
    const [one, two] = await Promise.all([
      files.replaceProjectFileFromPath('u1', 'p1', working, 'report.pdf', checkout.revision),
      files.replaceProjectFileFromPath('u1', 'p1', working, 'report.pdf', checkout.revision),
    ]);
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    const resolved = await files.resolveProjectFileAbsPath('u1', 'p1', 'report.pdf');
    if (!resolved.ok) throw new Error('resolve failed');
    expect(fs.readFileSync(resolved.absPath)).toEqual(Buffer.from([0, 254, 200]));
    expect(await files.checkoutProjectFile('u1', 'p1', '../ORKAS.md', path.join(tmpDir, 'escape.md')))
      .toMatchObject({ ok: false });
  });
});

describe('project_files › diagnostic privacy', () => {
  it('classifies a failed save into a bounded code, never a path, message or localized text', async () => {
    const files = await import('../../../src/main/features/project_files');
    const exe = path.join(tmpDir, 'tool.exe');
    fs.writeFileSync(exe, 'x');
    const large = path.join(tmpDir, 'photo.png');
    fs.writeFileSync(large, '');
    fs.truncateSync(large, 200 * 1024 * 1024 + 1);
    expect(files.libraryFailureCode('unsupported_destination', exe, 'tool.exe')).toBe('unsupported_type');
    expect(files.libraryFailureCode('unsupported_destination', large, 'photo.png')).toBe('file_too_large');
    expect(files.libraryFailureCode('unsupported_destination', tmpDir, 'folder')).toBe('unsupported_destination');
    expect(files.libraryFailureCode('target_exists')).toBe('target_exists');
    expect(files.libraryFailureCode('conflict: Library file changed; checkout again before saving')).toBe('conflict');
    expect(files.libraryFailureCode('invalid filename', undefined, 'a.md')).toBe('invalid_name');
    expect(files.libraryFailureCode('folder name too long')).toBe('name_too_long');
    expect(files.libraryFailureCode(`ENOENT: no such file or directory, lstat '${tmpDir}/secret.md'`)).toBe('ENOENT');
    expect(files.libraryFailureCode(`EWHATEVER: ${tmpDir}`)).toBe('unknown');
    // The unsupported-extension refusal is localized; the target name identifies it.
    expect(files.libraryFailureCode('不支持的文件类型：.exe', undefined, 'tool.exe')).toBe('unsupported_type');
    expect(files.libraryFailureCode('source must be a regular file', undefined, 'notes.md')).toBe('unknown');
  });

  async function captureDiagnostics(): Promise<unknown[][]> {
    const logger = await import('../../../src/main/logger');
    const original = logger.createLogger;
    const records: unknown[][] = [];
    vi.spyOn(logger, 'createLogger').mockImplementation((scope) => {
      const scoped = original(scope);
      if (scope !== 'project_files') return scoped;
      const capture = (message: string, ...args: unknown[]) => {
        records.push([message, ...args].map((value) => logger.redact(value)));
      };
      return { info: capture, warn: capture, error: capture, debug: capture };
    });
    return records;
  }

  it('distinguishes checkout collisions, missing parents and a copy with no revision', async () => {
    const records = await captureDiagnostics();
    const files = await import('../../../src/main/features/project_files');
    await files.uploadProjectFile('u1', 'p1', 'report.md', Buffer.from('source'));
    const checkout = (target: string, onCopied?: () => void) =>
      files.checkoutProjectFile('u1', 'p1', 'report.md', target, onCopied);
    const target = path.join(tmpDir, 'private-working.md');
    fs.writeFileSync(target, 'keep');
    expect(await checkout(target)).toEqual({ ok: false, error: expect.stringMatching(/^checkout_failed:.*workspace destination file already exists/i) });
    expect(fs.readFileSync(target, 'utf8')).toBe('keep');
    expect(await checkout(path.join(tmpDir, 'missing', 'copy.md'))).toEqual({
      ok: false, error: expect.stringMatching(/checkout_failed:.*existing workspace parent folder/i),
    });
    const copied = path.join(tmpDir, 'copy.md');
    const moved = path.join(tmpDir, 'moved.md');
    const result = await checkout(copied, () => fs.renameSync(copied, moved));
    expect(result).toEqual({
      ok: false, error: expect.stringMatching(/checkout_failed:.*copy completed.*revision unavailable.*before retrying/i),
    });
    expect(files.libraryFailureCode(result.ok ? '' : result.error)).toBe('checkout_failed');
    expect(fs.readFileSync(moved, 'utf8')).toBe('source');
    expect(records.filter(([message]) => message === 'project Library checkout failed')).toHaveLength(3);
    expect(await checkout(copied)).toMatchObject({ ok: true, bytes: 6, revision: expect.any(String) });
  });

  it('reports a workspace copy denial without publishing a checkout receipt', async () => {
    await captureDiagnostics();
    const files = await import('../../../src/main/features/project_files');
    expect(await files.uploadProjectFile('u1', 'p1', 'report.md', Buffer.from('source'))).toMatchObject({ ok: true });
    const target = path.join(tmpDir, 'working.md');
    const onCopied = vi.fn();
    const copyFile = vi.spyOn(mutableFs, 'copyFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('controlled workspace write denial'), { code: 'EACCES' });
    });
    syncBuiltinESMExports();
    try {
      expect(await files.checkoutProjectFile('u1', 'p1', 'report.md', target, onCopied)).toEqual({
        ok: false, error: expect.stringMatching(/^checkout_failed:.*workspace write access/i),
      });
    } finally {
      copyFile.mockRestore();
      syncBuiltinESMExports();
    }
    expect(fs.existsSync(target)).toBe(false);
    expect(onCopied).not.toHaveBeenCalled();
    expect(await files.checkoutProjectFile('u1', 'p1', 'report.md', target, onCopied)).toMatchObject({ ok: true, bytes: 6 });
    expect(fs.readFileSync(target, 'utf8')).toBe('source');
    expect(onCopied).toHaveBeenCalledTimes(1);
  });

  it('reports failed checkout and replacement privately while preserving Library bytes', async () => {
    const records = await captureDiagnostics();
    const files = await import('../../../src/main/features/project_files');
    const name = 'Private acquisition.md';
    await files.uploadProjectFile('u1', 'p1', name, Buffer.from('original'));
    const working = path.join(tmpDir, 'private-working.md');
    const checkout = await files.checkoutProjectFile('u1', 'p1', name, working);
    if (!checkout.ok) throw new Error('checkout failed');
    records.length = 0;
    expect(await files.checkoutProjectFile('u1', 'p1', name, working)).toMatchObject({ ok: false });
    expect(await files.replaceProjectFileFromPath('u1', 'p1', working + '.missing', name, checkout.revision))
      .toMatchObject({ ok: false });
    expect(records).toHaveLength(2);
    expect(JSON.stringify(records)).not.toMatch(/Private acquisition|private-working|original/);
    expect(await files.readProjectTextFile('u1', 'p1', name)).toMatchObject({ content: 'original' });
  });

  it('keeps Library names and cache error content private through edit, move, and delete', async () => {
    const records = await captureDiagnostics();
    const indexer = await import('../../../src/main/features/file_indexer');
    vi.spyOn(indexer, 'invalidateFileCache').mockImplementation(() => {
      throw new Error('Confidential acquisition excerpt');
    });
    const projectFiles = await import('../../../src/main/features/project_files');
    const name = 'Private diligence notes.md';
    const renamed = 'Private signed agreement.md';
    const uploaded = await projectFiles.uploadProjectFile('u1', 'p1', name, Buffer.from('original'));
    expect(uploaded.ok).toBe(true);
    expect(await projectFiles.updateProjectTextFile('u1', 'p1', name, 'revised', await projectEditRevision(projectFiles, name)))
      .toMatchObject({ ok: true });
    expect(await projectFiles.renameProjectFile('u1', 'p1', name, renamed))
      .toMatchObject({ ok: true, name: renamed });
    expect(await projectFiles.readProjectTextFile('u1', 'p1', renamed))
      .toMatchObject({ ok: true, content: 'revised' });
    expect(await projectFiles.deleteProjectFile('u1', 'p1', renamed)).toEqual({ ok: true });
    expect(await projectFiles.listProjectFiles('u1', 'p1')).toEqual([]);
    expect(records).toHaveLength(4);
    const emitted = JSON.stringify(records);
    for (const privateText of [name, renamed, 'Confidential acquisition excerpt', tmpDir]) {
      expect(emitted).not.toContain(privateText);
    }
  });

  it('keeps recursive Library deletion diagnostics private without preventing deletion', async () => {
    const records = await captureDiagnostics();
    const indexer = await import('../../../src/main/features/file_indexer');
    vi.spyOn(indexer, 'invalidateFileCache').mockImplementation(() => {
      throw new Error('Confidential source fragment');
    });
    const projectFiles = await import('../../../src/main/features/project_files');
    const name = 'Private archive/Private source.md';
    expect((await projectFiles.uploadProjectFile('u1', 'p1', name, Buffer.from('original'))).ok).toBe(true);
    records.length = 0;
    expect(await projectFiles.deleteProjectEntry('u1', 'p1', 'Private archive')).toEqual({ ok: true });
    expect(await projectFiles.listProjectFiles('u1', 'p1')).toEqual([]);
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toMatch(/Private archive|Private source|Confidential source fragment/);
  });

  it.each(['docx', 'xlsx'] as const)('keeps malformed %s preview diagnostics private and preserves the source', async (ext) => {
    const records = await captureDiagnostics();
    const projectFiles = await import('../../../src/main/features/project_files');
    const name = `Private acquisition.${ext}`;
    const source = Buffer.from('invalid document');
    const uploaded = await projectFiles.uploadProjectFile('u1', 'p1', name, source);
    if (!uploaded.ok) throw new Error('upload failed');
    records.length = 0;
    const result = ext === 'docx'
      ? await projectFiles.readProjectDocxHtml('u1', 'p1', name)
      : await projectFiles.readProjectOfficeHtml('u1', 'p1', name);
    expect(result).toMatchObject({ ok: false });
    expect(fs.readFileSync(uploaded.info.path)).toEqual(source);
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain(name);
  });
});

describe('project_files › modern Office support', () => {
  it('imports a local file by path and enqueues the copied target', async () => {
    const source = path.join(tmpDir, 'picked.md');
    fs.writeFileSync(source, '# picked project file', 'utf8');
    const projectFiles = await import('../../../src/main/features/project_files');

    const result = await projectFiles.importProjectFileFromPath('u1', 'p1', 'imports/picked.md', source);

    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts', 'imports', 'picked.md'), 'utf8'))
      .toBe('# picked project file');
    expect(enqueueCalls).toContainEqual({ userId: 'u1', projectId: 'p1', name: 'imports/picked.md', op: 'upsert' });
  });

  it('allocates distinct names for concurrent path imports into one project', async () => {
    const first = path.join(tmpDir, 'first.md');
    const second = path.join(tmpDir, 'second.md');
    fs.writeFileSync(first, 'first', 'utf8');
    fs.writeFileSync(second, 'second', 'utf8');
    const projectFiles = await import('../../../src/main/features/project_files');

    const [a, b] = await Promise.all([
      projectFiles.importProjectFileFromPath('u1', 'p1', 'same.md', first),
      projectFiles.importProjectFileFromPath('u1', 'p1', 'same.md', second),
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    const names = [(a as any).info.relPath, (b as any).info.relPath];
    expect(new Set(names).size).toBe(2);
    expect(names).toContain('same.md');
    expect(names.some((name) => /^same-\d{8}-\d{6}(?:-\d+)?\.md$/.test(name))).toBe(true);
  });

  it('accepts spreadsheets and presentations into project files', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    const sheet = await projectFiles.uploadProjectFile('u1', 'p1', 'sources/scores.xlsx', makeMinimalXlsx());
    const deck = await projectFiles.uploadProjectFile('u1', 'p1', 'slides.pptx', makeMinimalPptx());

    expect(sheet.ok).toBe(true);
    expect(deck.ok).toBe(true);
    expect((sheet as any).info.kind).toBe('spreadsheet');
    expect((deck as any).info.kind).toBe('presentation');
    expect(enqueueCalls).toContainEqual({ userId: 'u1', projectId: 'p1', name: 'sources/scores.xlsx', op: 'upsert' });
    expect(enqueueCalls).toContainEqual({ userId: 'u1', projectId: 'p1', name: 'slides.pptx', op: 'upsert' });
  });

  it('renders project Office previews', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    await projectFiles.uploadProjectFile('u1', 'p1', 'scores.xlsx', makeMinimalXlsx({
      rows: [['Name'], ['Ada']],
    }));

    const preview = await projectFiles.readProjectOfficeHtml('u1', 'p1', 'scores.xlsx');
    expect(preview.ok).toBe(true);
    expect((preview as any).kind).toBe('spreadsheet');
    expect((preview as any).html).toContain('Ada');
    expect((preview as any).html).toContain('office-preview office-spreadsheet');
  });
});

describe('project_files › async project tree', () => {
  it('returns a stable nested tree while filtering hidden and unsupported files', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    const rootFile = await projectFiles.uploadProjectFile('u1', 'p1', '10.md', Buffer.from('ten'));
    await projectFiles.uploadProjectFile('u1', 'p1', '2.md', Buffer.from('two'));
    await projectFiles.uploadProjectFile('u1', 'p1', 'notes/readme.txt', Buffer.from('nested'));
    expect(rootFile.ok).toBe(true);

    const root = path.dirname((rootFile as any).info.path);
    fs.writeFileSync(path.join(root, '.hidden.md'), 'hidden');
    fs.writeFileSync(path.join(root, 'ignored.bin'), 'binary');
    fs.mkdirSync(path.join(root, '.hidden-dir'));
    fs.writeFileSync(path.join(root, '.hidden-dir', 'secret.md'), 'secret');

    const tree = await projectFiles.listProjectFileTree('u1', 'p1');

    expect(tree.map((node) => node.name)).toEqual(['notes', '2.md', '10.md']);
    expect(tree[0]).toMatchObject({
      name: 'notes',
      relPath: 'notes',
      type: 'dir',
      children: [expect.objectContaining({
        name: 'readme.txt',
        relPath: 'notes/readme.txt',
        type: 'file',
        kind: 'text',
      })],
    });
  });

  it('reuses a warm tree and invalidates it after a supported write', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    await projectFiles.uploadProjectFile('u1', 'p1', 'first.md', Buffer.from('first'));
    await projectFiles.listProjectFileTree('u1', 'p1');

    const root = path.dirname((await projectFiles.listProjectFileTree('u1', 'p1'))[0].path);
    fs.writeFileSync(path.join(root, 'out-of-band.md'), 'external');
    const warm = await projectFiles.listProjectFileTree('u1', 'p1');
    expect(warm.map((node) => node.name)).toEqual(['first.md']);

    await projectFiles.uploadProjectFile('u1', 'p1', 'second.md', Buffer.from('second'));
    const refreshed = await projectFiles.listProjectFileTree('u1', 'p1');
    expect(refreshed.map((node) => node.name)).toEqual(['first.md', 'out-of-band.md', 'second.md']);
  });
});

describe('project_files › file-system moves', () => {
  it('renames a private Library file with only a capitalization change and keeps its bytes', async () => {
    const files = await import('../../../src/main/features/project_files');
    await files.createProjectDir('u1', 'p1', 'notes');
    expect(await files.uploadProjectFile('u1', 'p1', 'notes/report.md', Buffer.from('Report')))
      .toMatchObject({ ok: true });
    await files.listProjectFileTree('u1', 'p1');
    enqueueCalls.length = 0;

    expect(await files.renameProjectFile('u1', 'p1', 'notes/report.md', 'notes/Report.md'))
      .toMatchObject({ ok: true, name: 'notes/Report.md', type: 'file' });

    const root = (await files.getProjectFilesRoot('u1', 'p1'))!;
    expect(fs.readdirSync(path.join(root, 'notes'))).toEqual(['Report.md']);
    expect(fs.readFileSync(path.join(root, 'notes/Report.md'), 'utf8')).toBe('Report');
    expect((await files.listProjectFiles('u1', 'p1')).map(file => file.relPath)).toEqual(['notes/Report.md']);
    expect(enqueueCalls).toEqual([
      { userId: 'u1', projectId: 'p1', name: 'notes/report.md', op: 'delete' },
      { userId: 'u1', projectId: 'p1', name: 'notes/Report.md', op: 'upsert' },
    ]);
  });

  it('moves a file into another folder and re-enqueues both paths', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    await projectFiles.createProjectDir('u1', 'p1', 'inbox');
    await projectFiles.createProjectDir('u1', 'p1', 'archive');
    await projectFiles.uploadProjectFile('u1', 'p1', 'inbox/note.md', Buffer.from('# note'));
    enqueueCalls.length = 0;

    const moved = await projectFiles.renameProjectFile('u1', 'p1', 'inbox/note.md', 'archive/note.md');

    expect(moved.ok).toBe(true);
    const root = path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts');
    expect(fs.existsSync(path.join(root, 'inbox/note.md'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'archive/note.md'), 'utf8')).toBe('# note');
    expect(enqueueCalls).toContainEqual({ userId: 'u1', projectId: 'p1', name: 'inbox/note.md', op: 'delete' });
    expect(enqueueCalls).toContainEqual({ userId: 'u1', projectId: 'p1', name: 'archive/note.md', op: 'upsert' });
  });

  it('moves a folder recursively and rejects moving it into itself', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    await projectFiles.createProjectDir('u1', 'p1', 'inbox/nested');
    await projectFiles.createProjectDir('u1', 'p1', 'archive');
    await projectFiles.uploadProjectFile('u1', 'p1', 'inbox/nested/note.md', Buffer.from('# note'));

    const invalid = await projectFiles.renameProjectFile('u1', 'p1', 'inbox', 'inbox/nested/inbox');
    expect(invalid.ok).toBe(false);

    const moved = await projectFiles.renameProjectFile('u1', 'p1', 'inbox', 'archive/inbox');
    expect(moved.ok).toBe(true);
    const root = path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts');
    expect(fs.existsSync(path.join(root, 'inbox'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'archive/inbox/nested/note.md'), 'utf8')).toBe('# note');
  });

  it('keeps the source when the target already exists', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    await projectFiles.createProjectDir('u1', 'p1', 'inbox');
    await projectFiles.createProjectDir('u1', 'p1', 'archive');
    await projectFiles.uploadProjectFile('u1', 'p1', 'inbox/note.md', Buffer.from('source'));
    await projectFiles.uploadProjectFile('u1', 'p1', 'archive/note.md', Buffer.from('target'));

    const moved = await projectFiles.renameProjectFile('u1', 'p1', 'inbox/note.md', 'archive/note.md');

    expect(moved.ok).toBe(false);
    const root = path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts');
    expect(fs.readFileSync(path.join(root, 'inbox/note.md'), 'utf8')).toBe('source');
    expect(fs.readFileSync(path.join(root, 'archive/note.md'), 'utf8')).toBe('target');
  });
});

describe('project_files › copyProjectEntryFromPath', () => {
  it('copies an external folder recursively into a project Library', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'external');
    fs.mkdirSync(path.join(source, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(source, 'nested', 'note.md'), '# note');
    const root = path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts');
    fs.mkdirSync(path.join(root, 'imports'), { recursive: true });
    enqueueCalls.length = 0;

    const copied = await projectFiles.copyProjectEntryFromPath('u1', 'p1', source, 'imports/external');

    expect(copied).toMatchObject({ ok: true, fileCount: 1 });
    expect(fs.readFileSync(path.join(root, 'imports/external/nested/note.md'), 'utf8')).toBe('# note');
    expect(enqueueCalls).toContainEqual({
      userId: 'u1', projectId: 'p1', name: 'imports/external/nested/note.md', op: 'upsert',
    });
  });

  it('rejects a folder containing invalid UTF-8 without publishing a partial copy', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'corrupt-folder');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'good.md'), '# good');
    fs.writeFileSync(path.join(source, 'corrupt.txt'), Buffer.from([0xff, 0xfe]));
    const root = path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts');
    fs.mkdirSync(path.join(root, 'imports'), { recursive: true });

    const copied = await projectFiles.copyProjectEntryFromPath(
      'u1', 'p1', source, 'imports/corrupt-folder',
    );

    expect(copied).toMatchObject({ ok: false, error: 'invalid_source_encoding' });
    expect(fs.existsSync(path.join(root, 'imports/corrupt-folder'))).toBe(false);
    expect(enqueueCalls).toEqual([]);
  });

  it('rejects an unsupported source file for the project destination', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'unsupported.exe');
    fs.writeFileSync(source, 'binary');

    const copied = await projectFiles.copyProjectEntryFromPath('u1', 'p1', source, 'unsupported.exe');

    expect(copied).toMatchObject({ ok: false });
  });

  it('does not recreate a missing destination folder', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'note.md');
    fs.writeFileSync(source, '# note');

    const copied = await projectFiles.copyProjectEntryFromPath('u1', 'p1', source, 'missing/note.md');

    expect(copied).toMatchObject({ ok: false, error: 'not_found' });
  });
});

describe('project_files › path safety', () => {
  type ProjectFiles = typeof import('../../../src/main/features/project_files');
  it.each([
    { goal: 'read a file', run: (files: ProjectFiles) => files.readProjectTextFile('u1', 'p1', 'linked/note.md') },
    { goal: 'edit a file', run: (files: ProjectFiles) => files.updateProjectTextFile('u1', 'p1', 'linked/note.md', 'replaced', 'known-revision') },
    { goal: 'upload a file', run: (files: ProjectFiles) => files.uploadProjectFile('u1', 'p1', 'linked/new.md', Buffer.from('new')) },
    { goal: 'create a folder', run: (files: ProjectFiles) => files.createProjectDir('u1', 'p1', 'linked/new-folder') },
    { goal: 'delete a file', run: (files: ProjectFiles) => files.deleteProjectFile('u1', 'p1', 'linked/note.md') },
    { goal: 'delete a folder', run: (files: ProjectFiles) => files.deleteProjectEntry('u1', 'p1', 'linked/folder') },
    { goal: 'move an outside file in', run: (files: ProjectFiles) => files.renameProjectFile('u1', 'p1', 'linked/note.md', 'moved.md') },
    { goal: 'move a Library file out', run: (files: ProjectFiles) => files.renameProjectFile('u1', 'p1', 'local.md', 'linked/moved.md') },
    { goal: 'copy a file out', run: (files: ProjectFiles) => files.copyProjectEntryFromPath('u1', 'p1', path.join(tmpDir, 'picked.md'), 'linked/copied.md') },
    { goal: 'resolve a transfer source', run: (files: ProjectFiles) => files.resolveProjectEntryAbsPath('u1', 'p1', 'linked/folder') },
  ])('refuses to $goal through an ancestor symlink', async ({ run }) => {
    const files = await import('../../../src/main/features/project_files');
    const root = path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts');
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.join(outside, 'folder'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'note.md'), 'private outside content');
    fs.writeFileSync(path.join(outside, 'folder', 'nested.md'), 'private nested content');
    fs.writeFileSync(path.join(root, 'local.md'), 'local source');
    fs.writeFileSync(path.join(tmpDir, 'picked.md'), 'picked source');
    fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

    expect(await run(files)).toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(outside, 'note.md'), 'utf8')).toBe('private outside content');
    expect(fs.readFileSync(path.join(outside, 'folder', 'nested.md'), 'utf8')).toBe('private nested content');
    expect(fs.readdirSync(outside).sort()).toEqual(['folder', 'note.md']);
    expect(fs.readFileSync(path.join(root, 'local.md'), 'utf8')).toBe('local source');
    expect(enqueueCalls).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a project Library symlink before it can read or overwrite an outside file',
    async () => {
      const projectFiles = await import('../../../src/main/features/project_files');
      const root = path.join(tmpDir, 'u1', 'cloud', 'projects', 'p1', 'contexts');
      fs.mkdirSync(root, { recursive: true });
      const outside = path.join(tmpDir, 'outside.md');
      fs.writeFileSync(outside, 'outside');
      fs.symlinkSync(outside, path.join(root, 'leak.md'));

      expect(await projectFiles.resolveProjectFileAbsPath('u1', 'p1', 'leak.md'))
        .toMatchObject({ ok: false, error: 'symlink_not_supported' });
      expect(await projectFiles.readProjectTextFile('u1', 'p1', 'leak.md'))
        .toMatchObject({ ok: false, error: 'symlink_not_supported' });
      expect(await projectFiles.updateProjectTextFile('u1', 'p1', 'leak.md', 'overwritten', 'known-revision'))
        .toMatchObject({ ok: false, error: 'symlink_not_supported' });
      expect(fs.readFileSync(outside, 'utf8')).toBe('outside');
    },
  );
});

describe('observed project Library encoding feedback', () => {
  it('saves concurrent same-name deliverables to distinct numbered paths and indexes those paths', async () => {
    const { activateUser } = await import('../../../src/main/features/users');
    const { setWorkspacePath } = await import('../../../src/main/features/user_workspace');
    const { createLocalTools } = await import('../../../src/main/model/core-agent/local-tools');
    const files = await import('../../../src/main/features/project_files');
    activateUser('u1');
    expect(setWorkspacePath('u1', tmpDir).ok).toBe(true);
    const save = createLocalTools({ userId: 'u1', projectId: 'p1' }).find(tool => tool.name === 'library_save')!;
    await files.uploadProjectFile('u1', 'p1', 'report.md', Buffer.from('Original'));
    await files.uploadProjectFile('u1', 'p1', 'report-2.md', Buffer.from('Earlier copy'));
    fs.writeFileSync(path.join(tmpDir, 'first.md'), 'First delivery');
    fs.writeFileSync(path.join(tmpDir, 'second.md'), 'Second delivery');
    const ctx = { workingDir: tmpDir, state: {} } as any;

    const results = await Promise.all(['first.md', 'second.md'].map(source_path => (
      save.execute({ source_path, name: 'report.md' }, ctx)
    )));
    for (const result of results) expect(result.isError, result.content).not.toBe(true);
    const paths = results.map(result => JSON.parse(result.content).path);
    expect([...paths].sort()).toEqual(['report-3.md', 'report-4.md']);
    for (const [index, content] of ['First delivery', 'Second delivery'].entries()) {
      expect(await files.readProjectTextFile('u1', 'p1', paths[index])).toMatchObject({ ok: true, content });
    }
    expect(await files.readProjectTextFile('u1', 'p1', 'report.md')).toMatchObject({ ok: true, content: 'Original' });
    expect(await files.readProjectTextFile('u1', 'p1', 'report-2.md')).toMatchObject({ ok: true, content: 'Earlier copy' });
    expect(enqueueCalls.map(call => call.name).sort()).toEqual(['report-2.md', 'report-3.md', 'report-4.md', 'report.md']);
  });

  it('returns a readable numbered path when the requested filename is already at the Library limit', async () => {
    const files = await import('../../../src/main/features/project_files');
    const prefix = 'a'.repeat(194);
    const name = `${prefix}😀z.md`;
    const numbered = `${prefix}-2.md`;
    expect(name.length).toBe(200);
    const source = path.join(tmpDir, 'new.md');
    fs.writeFileSync(source, 'New delivery');
    expect(await files.uploadProjectFile('u1', 'p1', name, Buffer.from('Original'))).toMatchObject({ ok: true });

    expect(await files.saveProjectEntryFromPath('u1', 'p1', source, name)).toMatchObject({ ok: true, name: numbered });
    expect(await files.readProjectTextFile('u1', 'p1', numbered)).toMatchObject({ ok: true, content: 'New delivery' });
    expect(await files.readProjectTextFile('u1', 'p1', name)).toMatchObject({ ok: true, content: 'Original' });
  });

  it('identifies malformed source text through the real save tool while accepting the corrected bytes at the same destination', async () => {
    const { activateUser } = await import('../../../src/main/features/users');
    const { setWorkspacePath } = await import('../../../src/main/features/user_workspace');
    const { createLocalTools } = await import('../../../src/main/model/core-agent/local-tools');
    const { listProjectFiles, resolveProjectFileAbsPath } = await import('../../../src/main/features/project_files');
    activateUser('u1');
    expect(setWorkspacePath('u1', tmpDir).ok).toBe(true);
    const save = createLocalTools({ userId: 'u1', projectId: 'p1' })
      .find(tool => tool.name === 'library_save')!;
    expect(save).toBeDefined();

    const source = path.join(tmpDir, 'review.md');
    const invalid = Buffer.concat([Buffer.from('# Accepted UTF-8 prefix\n'), Buffer.from([0x97, 0xa3])]);
    const valid = Buffer.from('# Accepted UTF-8 prefix\n— £ test\n');
    fs.writeFileSync(source, invalid);
    const args = { source_path: 'review.md', name: 'review-report.md' };
    const context = { workingDir: tmpDir, state: {} } as any;

    const rejected = await save.execute(args, context);
    expect(rejected.isError).toBe(true);
    expect(await listProjectFiles('u1', 'p1')).toEqual([]);
    expect(enqueueCalls).toEqual([]);
    expect(fs.readFileSync(source)).toEqual(invalid);

    fs.writeFileSync(source, valid);
    const accepted = await save.execute(args, context);
    expect(accepted.isError).not.toBe(true);
    expect(JSON.parse(accepted.content)).toMatchObject({ ok: true, path: 'review-report.md', bytes: valid.length });
    const published = await resolveProjectFileAbsPath('u1', 'p1', 'review-report.md');
    expect(published.ok).toBe(true);
    if (!published.ok) throw Error('missing published source');
    expect(fs.readFileSync(published.absPath)).toEqual(valid);
    expect(enqueueCalls).toEqual([{ userId: 'u1', projectId: 'p1', name: 'review-report.md', op: 'upsert' }]);

    expect(rejected.content).toMatch(/source.*UTF-8/i);
    const checkout = await save.execute({ action: 'checkout', source_path: 'working.md', name: args.name }, context);
    expect(checkout.isError).not.toBe(true);
    fs.writeFileSync(path.join(tmpDir, 'working.md'), invalid);
    const replace = await save.execute({
      source_path: 'working.md', name: args.name, expected_revision: JSON.parse(checkout.content).revision,
    }, context);
    expect(JSON.parse(replace.content)).toMatchObject({
      ok: false, error: 'invalid_source_encoding', message: expect.stringContaining('UTF-8'),
    });
    expect(fs.readFileSync(published.absPath)).toEqual(valid);
    expect(fs.readFileSync(path.join(tmpDir, 'working.md'))).toEqual(invalid);
    expect(enqueueCalls).toHaveLength(1);
  });

  it('still distinguishes a valid source with a missing destination folder', async () => {
    const files = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'valid.md');
    fs.writeFileSync(source, '# Valid source\n');
    const rejected = await files.copyProjectEntryFromPath('u1', 'p1', source, 'absent/report.md');
    expect(rejected).toMatchObject({ ok: false, error: 'not_found' });
    expect(enqueueCalls).toEqual([]);
  });
});
