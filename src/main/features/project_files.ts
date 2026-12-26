/**
 * Project-scoped files.
 *
 * Storage: `<uid>/cloud/projects/<pid>/contexts/<relative/path>`.
 * These files belong to the project, not a single conversation, so every
 * conversation inside the project receives a lightweight file-list prompt and
 * file tools get read-only access to this directory.
 */

import { FILE_EDIT_CONFLICT, TEXT_EDIT_TOO_LARGE, readEditableText, readTextPreview } from '../util/text-preview';
import { fileFailureKind, type FileFailureKind } from '../util/app-error';
import type { BeforeLocalEntryDelete } from '../util/file-import';
import * as fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { MAX_STANDARD_FILE_BYTES, MAX_PROJECT_TEXT_PROCESSING_BYTES } from '../util/file-size-limits';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Semaphore } from 'async-mutex';

import { projectFilesDir } from '../paths';
import { replaceTextAtomic, writeBytesAtomicSync } from '../storage';
import { createLogger } from '../logger';
import { t } from '../i18n';
import { invalidateFileCache } from './file_indexer';
import { projectExists } from './projects';
import { getActiveUserId } from './users';
import * as projectLibraryIndexer from './project_library_indexer';
import {
  officePreviewKindForExt,
  type OfficePreviewResult,
} from '../util/office-preview';
import { officeFileToPreviewHtml } from './office/office_preview_layout';
import {
  assertLocalImportTarget,
  copyLocalFileAtomic,
  copyLocalEntryExclusiveSync,
  inspectLocalImportSource,
  isUtf8File,
  moveLocalEntryToAvailablePathSync,
  withLocalImportLock,
} from '../util/file-import';
import { logErrorSummary, logPathRef, maskId } from '../util/log-redact';
import { numberedWritePathCandidates } from '../util/uniquify-path';
import { writeLibraryArchiveCopy, type LibraryArchiveConflict } from '../util/library-archive';
import { isSameFileWithDifferentCase } from '../util/user-file-fs';

const log = createLogger('project_files');

function enqueueCommittedProjectSource(uid: string, pid: string, name: string, op: 'upsert' | 'delete'): void {
  try { projectLibraryIndexer.enqueue(uid, pid, name, op); }
  catch (error) { log.warn('project library indexing deferred after local source change', { error: logErrorSummary(error) }); }
}

const TEXT_EXTS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.jsonl', '.ndjson', '.rst', '.tex', '.srt', '.vtt',
  '.json', '.yaml', '.yml', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.conf',
  '.py', '.pyi', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql',
]);
const IMAGE_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const VIDEO_EXTS: ReadonlySet<string> = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const PDF_EXT = '.pdf';
const DOCX_EXTS: ReadonlySet<string> = new Set(['.docx', '.docm']);
const SPREADSHEET_EXTS: ReadonlySet<string> = new Set(['.xlsx', '.xlsm', '.xls']);
const PRESENTATION_EXTS: ReadonlySet<string> = new Set(['.pptx', '.pptm']);
const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  ...TEXT_EXTS,
  PDF_EXT, ...DOCX_EXTS, ...SPREADSHEET_EXTS, ...PRESENTATION_EXTS,
  ...IMAGE_EXTS, ...VIDEO_EXTS,
]);
const IMAGE_MEDIA_TYPE: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const MAX_BYTES_TEXT = MAX_PROJECT_TEXT_PROCESSING_BYTES;
const MAX_FILENAME_LEN = 200;
const PROJECT_TREE_CACHE_TTL_MS = 30_000;

export type ProjectFileKind = 'text' | 'pdf' | 'docx' | 'spreadsheet' | 'presentation' | 'image' | 'video';

export interface ProjectFileInfo {
  name: string;
  relPath: string;
  type: 'file';
  pending?: boolean;
  path: string;
  bytes: number;
  kind: ProjectFileKind;
  mtime: number;
}

export interface ProjectDirInfo {
  name: string;
  relPath: string;
  type: 'dir';
  path: string;
  mtime: number;
  children: ProjectLibraryNode[];
}

export type ProjectLibraryNode = ProjectFileInfo | ProjectDirInfo;

export type Result<T = {}> = ({ ok: true } & T) | { ok: false; error: string; failure_kind?: FileFailureKind };

function safeProjectId(projectId: unknown): string {
  if (typeof projectId !== 'string' || !projectId) throw new Error('projectId required');
  if (projectId.includes('/') || projectId.includes('\\') || projectId.includes('\x00') || projectId === '.' || projectId === '..') {
    throw new Error('invalid projectId');
  }
  return projectId;
}

function normaliseProjectRelPath(input: unknown, kind: 'file' | 'dir', allowEmpty = false): string {
  if (typeof input !== 'string') throw new Error(kind === 'file' ? 'filename required' : 'folder required');
  const raw = input.trim().replace(/\\/g, '/');
  if (!raw) {
    if (allowEmpty) return '';
    throw new Error(kind === 'file' ? 'invalid filename' : 'invalid folder');
  }
  if (raw.includes('\x00') || raw.startsWith('/') || path.isAbsolute(raw)) {
    throw new Error(kind === 'file' ? 'invalid filename' : 'invalid folder');
  }
  const parts = raw.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    throw new Error(kind === 'file' ? 'invalid filename' : 'invalid folder');
  }
  if (parts.some((part) => part.length > MAX_FILENAME_LEN)) {
    throw new Error(kind === 'file' ? 'filename too long' : 'folder name too long');
  }
  const rel = parts.join('/');
  if (kind === 'dir') return rel;
  const base = parts[parts.length - 1] || '';
  const ext = path.extname(base).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(t('errors.unsupported_file_ext', { ext: ext || t('errors.unsupported_file_no_ext') }));
  }
  return rel;
}

function safeFileName(name: unknown): string {
  return normaliseProjectRelPath(name, 'file');
}

function safeDirPath(name: unknown, allowEmpty = false): string {
  return normaliseProjectRelPath(name, 'dir', allowEmpty);
}

function relPathFor(root: string, absPath: string): string {
  return path.relative(path.resolve(root), path.resolve(absPath)).split(path.sep).join('/');
}

async function resolveUnder(root: string, relPath: string, createOnly = false): Promise<string> {
  const base = path.resolve(root);
  const abs = path.resolve(base, relPath);
  const rel = path.relative(base, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('forbidden');
  try {
    // The create-only mutation never follows an occupied leaf.
    const checked = createOnly ? path.dirname(abs) : abs;
    if (!createOnly || checked !== base) await assertLocalImportTarget(base, checked);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'E_IMPORT_TARGET_SYMLINK') {
      throw new Error('symlink_not_supported');
    }
    throw err;
  }
  return abs;
}

function kindOfName(name: string): ProjectFileKind {
  const ext = path.extname(name).toLowerCase();
  if (ext === PDF_EXT) return 'pdf';
  if (DOCX_EXTS.has(ext)) return 'docx';
  if (SPREADSHEET_EXTS.has(ext)) return 'spreadsheet';
  if (PRESENTATION_EXTS.has(ext)) return 'presentation';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return 'text';
}

function uniqueTarget(dir: string, name: string): string {
  const original = path.join(dir, name);
  if (!fs.existsSync(original)) return original;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  for (let i = 0; i < 1000; i += 1) {
    const suffix = i === 0 ? stamp : `${stamp}-${i}`;
    const target = path.join(dir, `${stem}-${suffix}${ext}`);
    if (!fs.existsSync(target)) return target;
  }
  return path.join(dir, `${stem}-${stamp}-${Date.now()}${ext}`);
}

async function ensureProjectFilesDir(userId: string, projectId: string): Promise<string> {
  const pid = safeProjectId(projectId);
  if (!await projectExists(userId, pid)) throw new Error('not_found');
  const dir = projectFilesDir(userId, pid);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function _notifyDirty(userId: string, projectId: string): void {
  invalidateProjectFileTree(userId, projectId);
}

function infoFor(absPath: string, root?: string): ProjectFileInfo | null {
  let st: fs.Stats;
  try { st = fs.statSync(absPath); }
  catch { return null; }
  if (!st.isFile()) return null;
  const name = path.basename(absPath);
  const relPath = root ? relPathFor(root, absPath) : name;
  return {
    name,
    relPath,
    type: 'file',
    path: absPath,
    bytes: st.size,
    kind: kindOfName(name),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function sortDirents(items: fs.Dirent[]): fs.Dirent[] {
  return items.slice().sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase(), undefined, { numeric: true });
  });
}

// Project trees can contain hundreds of files. User-facing list/tree IPC must
// never run a recursive synchronous stat walk on Electron's main event loop.
// Limit individual filesystem operations globally while allowing independent
// branches to make progress.
const _projectTreeIo = new Semaphore(8);

async function _treeReadDir(absDir: string): Promise<fs.Dirent[]> {
  try {
    return await _projectTreeIo.runExclusive(() => fsp.readdir(absDir, { withFileTypes: true }));
  } catch {
    return [];
  }
}

async function _treeStat(absPath: string): Promise<fs.Stats | null> {
  try { return await _projectTreeIo.runExclusive(() => fsp.stat(absPath)); }
  catch { return null; }
}

async function walkProjectTreeAsync(absDir: string, root: string): Promise<ProjectLibraryNode[]> {
  const items = sortDirents(await _treeReadDir(absDir));
  const nodes = await Promise.all(items.map(async (entry): Promise<ProjectLibraryNode | null> => {
    if (entry.name.startsWith('.')) return null;
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      const [children, st] = await Promise.all([
        walkProjectTreeAsync(abs, root),
        _treeStat(abs),
      ]);
      if (!st?.isDirectory()) return null;
      return {
        name: entry.name,
        relPath: relPathFor(root, abs),
        type: 'dir',
        path: abs,
        mtime: Math.floor(st.mtimeMs / 1000),
        children,
      };
    }
    if (!entry.isFile()) return null;
    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) return null;
    const st = await _treeStat(abs);
    if (!st?.isFile()) return null;
    return {
      name: entry.name,
      relPath: relPathFor(root, abs),
      type: 'file',
      path: abs,
      bytes: st.size,
      kind: kindOfName(entry.name),
      mtime: Math.floor(st.mtimeMs / 1000),
    };
  }));
  return nodes.filter((node): node is ProjectLibraryNode => node !== null);
}

function flattenFiles(nodes: ProjectLibraryNode[]): ProjectFileInfo[] {
  const out: ProjectFileInfo[] = [];
  for (const node of nodes) {
    if (node.type === 'file') out.push(node);
    else out.push(...flattenFiles(node.children || []));
  }
  return out;
}

async function filesUnderEntry(absPath: string, root: string): Promise<ProjectFileInfo[]> {
  const st = await _treeStat(absPath);
  if (!st) return [];
  if (st.isFile()) {
    const info = infoFor(absPath, root);
    return info ? [info] : [];
  }
  if (st.isDirectory()) return flattenFiles(await walkProjectTreeAsync(absPath, root));
  return [];
}

interface ProjectTreeCacheEntry {
  generation: number;
  expiresAt: number;
  tree: ProjectLibraryNode[];
}

const _projectTreeCache = new Map<string, ProjectTreeCacheEntry>();
const _projectTreeInFlight = new Map<string, Promise<ProjectLibraryNode[]>>();
const _projectTreeGeneration = new Map<string, number>();

function _projectTreeKey(userId: string, projectId: string): string {
  return `${userId}\x00${projectId}`;
}

/** Invalidate one project's derived tree after a supported write, or every
 * tree for a user after a project-domain sync pull. The TTL is a correctness
 * fallback for direct filesystem edits that bypass both paths. */
export function invalidateProjectFileTree(userId: string, projectId?: string): void {
  const prefix = `${userId}\x00`;
  const keys = projectId
    ? [_projectTreeKey(userId, projectId)]
    : Array.from(new Set([
      ..._projectTreeCache.keys(),
      ..._projectTreeInFlight.keys(),
      ..._projectTreeGeneration.keys(),
    ])).filter((key) => key.startsWith(prefix));
  for (const key of keys) {
    _projectTreeCache.delete(key);
    _projectTreeInFlight.delete(key);
    _projectTreeGeneration.set(key, (_projectTreeGeneration.get(key) || 0) + 1);
  }
}

export async function listProjectFileTree(userId: string, projectId: string): Promise<ProjectLibraryNode[]> {
  let dir: string;
  let pid: string;
  try {
    pid = safeProjectId(projectId);
    if (!await projectExists(userId, pid)) return [];
    dir = projectFilesDir(userId, pid);
  } catch { return []; }
  const key = _projectTreeKey(userId, pid);
  const generation = _projectTreeGeneration.get(key) || 0;
  const cached = _projectTreeCache.get(key);
  if (cached && cached.generation === generation && cached.expiresAt > Date.now()) {
    return cached.tree;
  }
  const existing = _projectTreeInFlight.get(key);
  if (existing) return existing;
  const run = walkProjectTreeAsync(dir, dir).then((tree) => {
    if ((_projectTreeGeneration.get(key) || 0) === generation) {
      _projectTreeCache.set(key, {
        generation,
        expiresAt: Date.now() + PROJECT_TREE_CACHE_TTL_MS,
        tree,
      });
    }
    return tree;
  });
  _projectTreeInFlight.set(key, run);
  try { return await run; }
  finally {
    if (_projectTreeInFlight.get(key) === run) _projectTreeInFlight.delete(key);
  }
}

/** UI placeholders are separate from the usable Library/tool inventory. */
export async function listProjectFileTreeForDisplay(userId: string, projectId: string): Promise<ProjectLibraryNode[]> {
  return listProjectFileTree(userId, projectId);
}

export async function listProjectFiles(userId: string, projectId: string): Promise<ProjectFileInfo[]> {
  return flattenFiles(await listProjectFileTree(userId, projectId));
}

export async function uploadProjectFile(
  userId: string,
  projectId: string,
  name: string,
  raw: Buffer | Uint8Array | null | undefined,
  archive?: { keepBoth: boolean },
): Promise<Result<{ info: ProjectFileInfo }> | LibraryArchiveConflict> {
  let safeName: string;
  let pid: string;
  let dir: string;
  try {
    safeName = safeFileName(name);
    pid = safeProjectId(projectId);
    dir = await ensureProjectFilesDir(userId, pid);
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  const cap = MAX_STANDARD_FILE_BYTES;
  if (buf.length > cap) {
    return { ok: false, error: t('errors.file_too_large_mb', { mb: Math.round(cap / 1024 / 1024) }) };
  }
  if (TEXT_EXTS.has(path.extname(safeName).toLowerCase())) {
    if (!isUtf8(buf)) {
      return { ok: false, error: t('errors.not_utf8') };
    }
  }

  let requestedTarget: string;
  try { requestedTarget = await resolveUnder(dir, safeName, !!archive); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  const targetDir = path.dirname(requestedTarget);
  try { fs.mkdirSync(targetDir, { recursive: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  let target: string;
  try {
    if (archive) {
      const saved = writeLibraryArchiveCopy(requestedTarget, buf,
        archive.keepBoth ? numberedProjectPaths(requestedTarget, false) : null,
        kindOfName(safeName) === 'text' ? MAX_BYTES_TEXT : 0);
      if (saved.ok === false) return saved;
      target = saved.path;
    } else {
      target = uniqueTarget(targetDir, path.basename(safeName));
      writeBytesAtomicSync(target, buf);
    }
  }
  catch (err) { return { ok: false, error: (err as Error).message }; }

  const info = infoFor(target, dir);
  if (!info) return { ok: false, error: 'write failed' };
  enqueueCommittedProjectSource(userId, pid, info.relPath, 'upsert');
  _notifyDirty(userId, pid);
  log.info('uploaded project library file', {
    user_id: maskId(userId),
    project_id: maskId(pid),
    path: logPathRef(info.relPath),
    kind: info.kind,
    bytes: info.bytes,
  });
  return { ok: true, info };
}

/** Import a user-selected local file via async filesystem copy, not base64 IPC. */
export async function importProjectFileFromPath(
  userId: string,
  projectId: string,
  name: string,
  sourceAbs: string,
): Promise<Result<{ info: ProjectFileInfo }>> {
  const startedAt = Date.now();
  let safeName: string;
  let pid: string;
  let dir: string;
  try {
    safeName = safeFileName(name);
    pid = safeProjectId(projectId);
    dir = await ensureProjectFilesDir(userId, pid);
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  try {
    const source = await inspectLocalImportSource(sourceAbs, MAX_STANDARD_FILE_BYTES);
    if (TEXT_EXTS.has(path.extname(safeName).toLowerCase())) {
      if (!await isUtf8File(sourceAbs)) {
        return { ok: false, error: t('errors.not_utf8') };
      }
    }
    const info = await withLocalImportLock(`project:${userId}:${pid}`, async () => {
      const parent = path.dirname(safeName);
      const targetDir = parent === '.' ? dir : await resolveUnder(dir, parent);
      const target = uniqueTarget(targetDir, path.basename(safeName));
      await assertLocalImportTarget(dir, target);
      await fsp.mkdir(targetDir, { recursive: true });
      await copyLocalFileAtomic(source.absPath, target, source);
      const imported = infoFor(target, dir);
      if (!imported) throw Object.assign(new Error('write failed'), { code: 'E_IMPORT_PUBLISH' });
      enqueueCommittedProjectSource(userId, pid, imported.relPath, 'upsert');
      _notifyDirty(userId, pid);
      return imported;
    });
    log.info('imported local project library file', {
      user_id: maskId(userId),
      project_id: maskId(pid),
      path: logPathRef(info.relPath),
      kind: info.kind,
      bytes: info.bytes,
      duration_ms: Date.now() - startedAt,
    });
    return { ok: true, info };
  } catch (err) {
    log.warn('local project library file import failed', {
      user_id: maskId(userId),
      project_id: maskId(pid),
      path: logPathRef(safeName),
      duration_ms: Date.now() - startedAt,
      error: logErrorSummary(err),
    });
    return { ok: false, error: (err as Error).message || String(err) };
  }
}

export async function createProjectDir(
  userId: string,
  projectId: string,
  relPath: string,
): Promise<Result<{ path: string }>> {
  let safePath: string;
  let pid: string;
  let root: string;
  try {
    safePath = safeDirPath(relPath);
    pid = safeProjectId(projectId);
    root = await ensureProjectFilesDir(userId, pid);
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  let abs: string;
  try { abs = await resolveUnder(root, safePath); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (fs.existsSync(abs)) {
    try {
      if (fs.statSync(abs).isDirectory()) return { ok: true, path: safePath };
      return { ok: false, error: 'target_exists' };
    } catch (err) { return { ok: false, error: (err as Error).message }; }
  }
  try { fs.mkdirSync(abs, { recursive: false }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  _notifyDirty(userId, pid);
  return { ok: true, path: safePath };
}

export async function deleteProjectFile(userId: string, projectId: string, name: string): Promise<Result> {
  let safeName: string;
  let pid: string;
  try {
    safeName = safeFileName(name);
    pid = safeProjectId(projectId);
    if (!await projectExists(userId, pid)) return { ok: false, error: 'not_found' };
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  const dir = projectFilesDir(userId, pid);
  let abs: string;
  try { abs = await resolveUnder(dir, safeName); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.existsSync(abs)) return { ok: false, error: 'not_found' };
  try {
    if (!fs.statSync(abs).isFile()) return { ok: false, error: 'not_found' };
  } catch { return { ok: false, error: 'not_found' }; }
  try { fs.unlinkSync(abs); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  enqueueCommittedProjectSource(userId, pid, safeName, 'delete');
  try { invalidateFileCache(userId, abs); }
  catch (err) { log.warn('project file cache invalidation failed', { path: logPathRef(abs), error: logErrorSummary(err) }); }
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* best-effort */ }
  _notifyDirty(userId, pid);
  return { ok: true };
}

export async function deleteProjectEntry(
  userId: string, projectId: string, name: string, beforeDelete?: BeforeLocalEntryDelete,
): Promise<Result> {
  let safeName: string;
  let pid: string;
  try {
    safeName = safeDirPath(name);
    pid = safeProjectId(projectId);
    if (!await projectExists(userId, pid)) return { ok: false, error: 'not_found' };
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  const root = path.resolve(projectFilesDir(userId, pid));
  let abs: string;
  try { abs = await resolveUnder(root, safeName); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  let st: fs.Stats;
  try { st = fs.statSync(abs); }
  catch { return { ok: false, error: 'not_found' }; }
  if (!st.isFile() && !st.isDirectory()) return { ok: false, error: 'not_found' };

  const files = await filesUnderEntry(abs, root);
  try {
    const check = beforeDelete?.();
    if (check === false || (check && check !== true && !(await check)())) return { ok: false, error: 'source_changed' };
    if (st.isDirectory()) fs.rmSync(abs, { recursive: true, force: false });
    else fs.unlinkSync(abs);
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  for (const file of files) {
    enqueueCommittedProjectSource(userId, pid, file.relPath, 'delete');
    try { invalidateFileCache(userId, file.path); }
    catch (err) { log.warn('project file cache invalidation failed', { path: logPathRef(file.path), error: logErrorSummary(err) }); }
  }
  _notifyDirty(userId, pid);
  return { ok: true };
}

export async function createProjectTextFile(
  userId: string,
  projectId: string,
  name: string,
): Promise<Result<{ info: ProjectFileInfo }>> {
  let safeName: string;
  try {
    safeName = safeFileName(name);
    if (!TEXT_EXTS.has(path.extname(safeName).toLowerCase())) {
      return { ok: false, error: 'not a text file' };
    }
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  return uploadProjectFile(userId, projectId, safeName, Buffer.from('', 'utf8'));
}

export async function resolveProjectFileAbsPath(
  userId: string,
  projectId: string,
  name: string,
): Promise<Result<{ absPath: string; kind: ProjectFileKind }>> {
  let safeName: string;
  let pid: string;
  try {
    safeName = safeFileName(name);
    pid = safeProjectId(projectId);
    if (!await projectExists(userId, pid)) return { ok: false, error: 'not_found' };
  } catch (err) { return { ok: false, error: (err as Error).message, failure_kind: fileFailureKind(err) }; }

  const root = path.resolve(projectFilesDir(userId, pid));
  let abs: string;
  try { abs = await resolveUnder(root, safeName); }
  catch (err) { return { ok: false, error: (err as Error).message, failure_kind: fileFailureKind(err) }; }
  let st: fs.Stats;
  try { st = fs.lstatSync(abs); }
  catch (err) { return { ok: false, error: 'not_found', failure_kind: fileFailureKind(err) }; }
  if (st.isSymbolicLink()) return { ok: false, error: 'symlink_not_supported' };
  if (!st.isFile()) return { ok: false, error: 'not_found' };
  return { ok: true, absPath: abs, kind: kindOfName(safeName) };
}

/** Resolve a project Library file or folder for internal transfer workflows. */
export async function resolveProjectEntryAbsPath(
  userId: string,
  projectId: string,
  name: string,
): Promise<Result<{ absPath: string; type: 'file' | 'dir' }>> {
  let safeName: string;
  let pid: string;
  try {
    safeName = safeDirPath(name);
    pid = safeProjectId(projectId);
    if (!await projectExists(userId, pid)) return { ok: false, error: 'not_found' };
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  const root = path.resolve(projectFilesDir(userId, pid));
  let absPath: string;
  try { absPath = await resolveUnder(root, safeName); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  let st: fs.Stats;
  try { st = fs.lstatSync(absPath); }
  catch { return { ok: false, error: 'not_found' }; }
  if (st.isSymbolicLink()) return { ok: false, error: 'symlink_not_supported' };
  if (st.isFile()) return { ok: true, absPath, type: 'file' };
  if (st.isDirectory()) return { ok: true, absPath, type: 'dir' };
  return { ok: false, error: 'not_found' };
}

async function validateProjectCopySource(sourceAbs: string): Promise<Result<{ fileCount: number; bytes: number }>> {
  const stack = [sourceAbs];
  let fileCount = 0;
  let bytes = 0;
  while (stack.length) {
    const current = stack.pop()!;
    let st: fs.Stats;
    try { st = fs.lstatSync(current); }
    catch { return { ok: false, error: 'not_found' }; }
    if (st.isSymbolicLink()) return { ok: false, error: 'symlink_not_supported' };
    if (st.isDirectory()) {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); }
      catch { return { ok: false, error: 'read_failed' }; }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) return { ok: false, error: 'unsupported_destination' };
        stack.push(path.join(current, entry.name));
      }
      continue;
    }
    if (!st.isFile()) return { ok: false, error: 'unsupported_destination' };
    const ext = path.extname(current).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext) || st.size > MAX_STANDARD_FILE_BYTES) {
      return { ok: false, error: 'unsupported_destination' };
    }
    if (TEXT_EXTS.has(ext)) {
      try {
        if (!await isUtf8File(current)) return { ok: false, error: 'invalid_source_encoding' };
      } catch { return { ok: false, error: 'read_failed' }; }
    }
    fileCount += 1;
    bytes += st.size;
  }
  return { ok: true, fileCount, bytes };
}

/** Copy a trusted internal entry into a project Library and refresh the
 * project tree/index state. Existing targets are never overwritten. */
export function copyProjectEntryFromPath(
  userId: string,
  projectId: string,
  sourceAbs: string,
  targetName: string,
  onCopied?: (absolutePath: string) => void,
  numberConflicts = false,
): Promise<Result<{ name: string; fileCount: number; bytes: number }>> {
  return copyProjectEntry(userId, projectId, sourceAbs, targetName, { onCopied, numberConflicts });
}

const LIBRARY_ERRNO_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'EISDIR', 'ENOTDIR',
  'EEXIST', 'EMFILE', 'ENAMETOOLONG', 'EXDEV', 'EROFS', 'EIO']);

/** Bounded telemetry code for a failed Library save. The returned errors mix
 * codes, prose, a localized message and raw filesystem text with paths; none
 * of that leaves the device. `unsupported_destination` is split into the type
 * and size limits it stands for, which reads only the source's own stat. */
export function libraryFailureCode(error: unknown, sourceAbs?: string, targetName?: string): string {
  const text = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (text === 'unsupported_destination' && sourceAbs) {
    try {
      const st = fs.lstatSync(sourceAbs);
      if (st.isFile() && !ALLOWED_EXTENSIONS.has(path.extname(sourceAbs).toLowerCase())) return 'unsupported_type';
      if (st.isFile() && st.size > MAX_STANDARD_FILE_BYTES) return 'file_too_large';
    } catch { /* keep the coarse code */ }
  }
  if (/^[a-z][a-z0-9_]{0,63}$/.test(text)) return text;
  const prefix = /^([a-z][a-z0-9_]{0,63}):/.exec(text);
  if (prefix) return prefix[1];
  if (text === 'invalid filename' || text === 'invalid folder') return 'invalid_name';
  if (/name too long$/.test(text)) return 'name_too_long';
  const errno = /^(E[A-Z]{2,15})\b/.exec(text);
  if (errno) return LIBRARY_ERRNO_CODES.has(errno[1]) ? errno[1] : 'unknown';
  // The unsupported-extension refusal is localized; recognize it by the target.
  const ext = targetName ? path.extname(targetName).toLowerCase() : '';
  if (ext && !ALLOWED_EXTENSIONS.has(ext)) return 'unsupported_type';
  return 'unknown';
}

/** Save an Agent deliverable under the first available numbered name. */
export function saveProjectEntryFromPath(
  userId: string, projectId: string, sourceAbs: string, targetName: string,
): Promise<Result<{ name: string; fileCount: number; bytes: number }>> {
  return copyProjectEntry(userId, projectId, sourceAbs, targetName, { numberConflicts: true });
}

function numberedProjectBasename(stem: string, suffix: string, ext: string): string {
  const tail = suffix + ext;
  const head = stem.slice(0, MAX_FILENAME_LEN - tail.length).replace(/[\uD800-\uDBFF]$/, '');
  // POSIX filesystems can bound the native component by bytes as well as the Library's character limit.
  if (process.platform === 'win32' || Buffer.byteLength(head + tail) <= 255) return head + tail;
  let remaining = 255 - Buffer.byteLength(tail);
  let length = 0;
  for (const character of head) {
    remaining -= Buffer.byteLength(character);
    if (remaining < 0) break;
    length += character.length;
  }
  return head.slice(0, length) + tail;
}

function numberedProjectPaths(target: string, directory: boolean): Iterable<string> {
  return numberedWritePathCandidates(target, (stem, suffix, ext) => directory
    ? numberedProjectBasename(stem + ext, suffix, '')
    : numberedProjectBasename(stem, suffix, ext));
}

async function copyProjectEntry(
  userId: string, projectId: string, sourceAbs: string, targetName: string,
  { onCopied, numberConflicts = false }: { onCopied?: (absolutePath: string) => void; numberConflicts?: boolean },
): Promise<Result<{ name: string; fileCount: number; bytes: number }>> {
  let pid: string;
  let root: string;
  let sourceStat: fs.Stats;
  try {
    pid = safeProjectId(projectId);
    root = await ensureProjectFilesDir(userId, pid);
    sourceStat = fs.lstatSync(sourceAbs);
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  const isDirectory = sourceStat.isDirectory();
  if (sourceStat.isSymbolicLink() || (!sourceStat.isFile() && !isDirectory)) {
    return { ok: false, error: 'unsupported_destination' };
  }

  let safeTarget: string;
  try { safeTarget = isDirectory ? safeDirPath(targetName) : safeFileName(targetName); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  let targetAbs: string;
  try { targetAbs = await resolveUnder(root, safeTarget, numberConflicts); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!numberConflicts && fs.existsSync(targetAbs)) return { ok: false, error: 'target_exists' };
  try {
    if (!fs.statSync(path.dirname(targetAbs)).isDirectory()) return { ok: false, error: 'not_found' };
  } catch { return { ok: false, error: 'not_found' }; }
  const checked = await validateProjectCopySource(sourceAbs);
  if (checked.ok === false) return { ok: false, error: checked.error };
  // Validation streams may yield; do not delete a concurrent winner in copy rollback.
  if (!numberConflicts && fs.existsSync(targetAbs)) return { ok: false, error: 'target_exists' };

  const candidates = numberConflicts
    ? numberedProjectPaths(targetAbs, isDirectory)
    : [targetAbs];
  let savedPath: string | undefined;
  for (const candidate of candidates) {
    try {
      if (numberConflicts) {
        const occupied = await fsp.lstat(candidate).then(() => true, (err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return false;
          throw err;
        });
        if (occupied) continue;
        await resolveUnder(root, relPathFor(root, candidate), true);
      }
      copyLocalEntryExclusiveSync(sourceAbs, candidate, isDirectory);
      onCopied?.(candidate);
      savedPath = candidate;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ERR_FS_CP_EEXIST') continue;
      return { ok: false, error: (err as Error).message };
    }
  }
  if (!savedPath) return { ok: false, error: 'target_exists' };

  const copiedFiles = await filesUnderEntry(savedPath, root);
  for (const file of copiedFiles) {
    enqueueCommittedProjectSource(userId, pid, file.relPath, 'upsert');
    try { invalidateFileCache(userId, file.path); } catch { /* new path; best effort */ }
  }
  _notifyDirty(userId, pid);
  return { ok: true, name: relPathFor(root, savedPath), fileCount: checked.fileCount, bytes: checked.bytes };
}

function projectFileRevision(userId: string, projectId: string, name: string, abs: string): string {
  const hash = createHash('sha256').update(`${userId}\0${projectId}\0${name}\0`);
  const fd = fs.openSync(abs, 'r');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytes: number;
    while ((bytes = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, bytes));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/** Materialize the exact source bytes for editing, without overwriting workspace files. */
export async function checkoutProjectFile(
  userId: string, projectId: string, name: string, destination: string,
  onCopied?: () => void,
): Promise<Result<{ name: string; bytes: number; revision: string }>> {
  const resolved = await resolveProjectFileAbsPath(userId, projectId, name);
  if (resolved.ok === false) return resolved;
  let copied = false;
  try {
    const checked = await validateProjectCopySource(resolved.absPath);
    if (checked.ok === false) return checked;
    // No await between the copy and receipt: renderer and bridge writes cannot
    // interleave. Hash the copy so the receipt always describes the bytes read.
    fs.copyFileSync(resolved.absPath, destination, fs.constants.COPYFILE_EXCL);
    copied = true;
    // The exclusive copy is committed even if the subsequent revision read fails.
    try { onCopied?.(); } catch { /* Observation must not change the checkout outcome. */ }
    return {
      ok: true, name, bytes: checked.bytes,
      revision: projectFileRevision(userId, projectId, safeFileName(name), destination),
    };
  } catch (error) {
    log.warn('project Library checkout failed', {
      user_id: maskId(userId), project_id: maskId(projectId), error: logErrorSummary(error),
    });
    if (copied) {
      return { ok: false, error: 'checkout_failed: copy completed but revision unavailable. Check the workspace copy before retrying.' };
    }
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      return { ok: false, error: 'checkout_failed: the workspace destination file already exists. Choose a new workspace filename.' };
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, error: 'checkout_failed: check the Library source and use an existing workspace parent folder.' };
    }
    return { ok: false, error: 'checkout_failed: could not copy the Library file. Check source access and workspace write access.' };
  }
}

/** Explicit compare-and-replace; the ordinary create-only copy path is unchanged. */
export async function replaceProjectFileFromPath(
  userId: string, projectId: string, source: string, name: string, expectedRevision: string,
): Promise<Result<{ name: string; bytes: number; revision: string }>> {
  if (!/^[a-f0-9]{64}$/.test(expectedRevision)) return { ok: false, error: 'invalid_revision: checkout the file first' };
  const resolved = await resolveProjectFileAbsPath(userId, projectId, name);
  if (resolved.ok === false) return resolved;
  let temp = '';
  try {
    const safeName = safeFileName(name);
    if (!fs.lstatSync(source).isFile() || fs.lstatSync(source).isSymbolicLink()) return { ok: false, error: 'source must be a regular file' };
    const checked = await validateProjectCopySource(source);
    if (checked.ok === false) return checked;
    if (checked.bytes > MAX_STANDARD_FILE_BYTES) return { ok: false, error: 'file_too_large' };
    temp = path.join(path.dirname(resolved.absPath), `.orkas-replace-${randomUUID()}.tmp`);
    fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL);
    if (projectFileRevision(userId, projectId, safeName, resolved.absPath) !== expectedRevision) {
      return { ok: false, error: 'conflict: Library file changed; checkout again before saving' };
    }
    const revision = projectFileRevision(userId, projectId, safeName, temp);
    // Keep compare + atomic publish synchronous so all main-process writers
    // (including UI text edits) observe a single uninterrupted replacement.
    fs.renameSync(temp, resolved.absPath);
    temp = '';
    try { invalidateFileCache(userId, resolved.absPath); } catch (error) {
      log.warn('project Library replacement cache invalidation failed', {
        user_id: maskId(userId), project_id: maskId(projectId), error: logErrorSummary(error),
      });
    }
    enqueueCommittedProjectSource(userId, projectId, safeName, 'upsert');
    _notifyDirty(userId, projectId);
    return { ok: true, name: safeName, bytes: checked.bytes, revision };
  } catch (error) {
    log.warn('project Library replacement failed', {
      user_id: maskId(userId), project_id: maskId(projectId), error: logErrorSummary(error),
    });
    return { ok: false, error: 'replace_failed: check the source file and retry' };
  } finally {
    if (temp) {
      try { fs.unlinkSync(temp); } catch (error) {
        log.warn('project Library replacement staging cleanup failed', {
          user_id: maskId(userId), project_id: maskId(projectId), error: logErrorSummary(error),
        });
      }
    }
  }
}

export async function readProjectTextFile(
  userId: string,
  projectId: string,
  name: string,
  preview = false,
): Promise<Result<{ content: string; name: string; truncated?: boolean; editRevision?: string }>> {
  const r = await resolveProjectFileAbsPath(userId, projectId, name);
  if (!r.ok) return { ok: false, error: (r as { error?: string }).error || 'not_found' };
  if (r.kind !== 'text') return { ok: false, error: 'binary file cannot be read as text' };
  let st: fs.Stats;
  try { st = fs.statSync(r.absPath); }
  catch { return { ok: false, error: 'not_found' }; }
  if (preview && /\.(csv|tsv)$/i.test(name)) {
    try {
      const { text, truncated, editRevision } = readTextPreview(r.absPath, true);
      return { ok: true, content: text, name, truncated, editRevision };
    } catch (err) { return { ok: false, error: (err as Error).message }; }
  }
  if (st.size > MAX_BYTES_TEXT) {
    return { ok: false, error: t('errors.file_too_large_mb', { mb: Math.round(MAX_BYTES_TEXT / 1024 / 1024) }) };
  }
  try {
    const { text, editRevision } = readEditableText(r.absPath, MAX_BYTES_TEXT);
    return { ok: true, content: text, name, editRevision };
  } catch (err) { return { ok: false, error: (err as Error).message }; }
}

export async function updateProjectTextFile(
  userId: string,
  projectId: string,
  name: string,
  content: string,
  editRevision: string,
): Promise<Result<{ name: string; editRevision: string }>> {
  const r = await resolveProjectFileAbsPath(userId, projectId, name);
  if (r.ok === false) {
    return { ok: false, error: r.error === 'not_found' ? FILE_EDIT_CONFLICT : r.error };
  }
  if (r.kind !== 'text') return { ok: false, error: 'binary file cannot be edited as text' };
  const body = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_BYTES_TEXT) {
    return { ok: false, error: t('errors.file_too_large_mb', { mb: Math.round(MAX_BYTES_TEXT / 1024 / 1024) }) };
  }
  let savedRevision: string;
  try { savedRevision = await replaceTextAtomic(r.absPath, body, editRevision, MAX_BYTES_TEXT); }
  catch (err) {
    const error = (err as Error).message;
    return { ok: false, error: error === TEXT_EDIT_TOO_LARGE
      ? t('errors.file_too_large_mb', { mb: Math.round(MAX_BYTES_TEXT / 1024 / 1024) })
      : error };
  }
  try { invalidateFileCache(userId, r.absPath); }
  catch (err) { log.warn('project file cache invalidation failed', { path: logPathRef(r.absPath), error: logErrorSummary(err) }); }
  enqueueCommittedProjectSource(userId, projectId, name, 'upsert');
  _notifyDirty(userId, projectId);
  return { ok: true, name, editRevision: savedRevision };
}

export async function renameProjectFile(
  userId: string,
  projectId: string,
  oldName: string,
  nextName: string,
  numberConflicts = false,
): Promise<Result<{ oldName: string; name: string; type: 'file' | 'dir'; info?: ProjectFileInfo }>> {
  let safeOld: string;
  let pid: string;
  try {
    safeOld = safeDirPath(oldName);
    pid = safeProjectId(projectId);
    if (!await projectExists(userId, pid)) return { ok: false, error: 'not_found' };
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  const root = path.resolve(projectFilesDir(userId, pid));
  let src: string;
  try { src = await resolveUnder(root, safeOld); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  let st: fs.Stats;
  try { st = fs.statSync(src); }
  catch { return { ok: false, error: 'not_found' }; }
  if (!st.isFile() && !st.isDirectory()) return { ok: false, error: 'not_found' };

  const type: 'file' | 'dir' = st.isDirectory() ? 'dir' : 'file';
  let safeNext: string;
  try {
    safeNext = type === 'dir' ? safeDirPath(nextName) : safeFileName(nextName);
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  if (safeOld === safeNext) {
    if (type === 'dir') return { ok: true, oldName: safeOld, name: safeNext, type };
    const current = infoFor(src, root);
    return current ? { ok: true, oldName: safeOld, name: safeNext, type, info: current } : { ok: false, error: 'not_found' };
  }
  if (type === 'dir' && safeNext.startsWith(`${safeOld}/`)) return { ok: false, error: 'forbidden' };

  let dst: string;
  try { dst = await resolveUnder(root, safeNext, numberConflicts); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.existsSync(path.dirname(dst))) return { ok: false, error: 'not_found' };
  const movedFiles = await filesUnderEntry(src, root);
  try {
    if (numberConflicts) {
      await resolveUnder(root, safeNext, true);
      if (getActiveUserId() !== userId) return { ok: false, error: 'account_changed' };
      const moved = moveLocalEntryToAvailablePathSync(src, numberedProjectPaths(dst, type === 'dir'), type === 'dir');
      if (!moved) return { ok: false, error: 'target_exists' };
      dst = moved;
      safeNext = relPathFor(root, moved);
    } else {
      if (fs.existsSync(dst) && !isSameFileWithDifferentCase(src, dst)) {
        return { ok: false, error: 'target_exists' };
      }
      fs.renameSync(src, dst);
    }
  }
  catch (err) { return { ok: false, error: (err as Error).message }; }

  for (const file of movedFiles) {
    const nextRel = type === 'dir'
      ? `${safeNext}${file.relPath.slice(safeOld.length)}`
      : safeNext;
    const nextAbs = path.resolve(root, nextRel);
    try { invalidateFileCache(userId, file.path); invalidateFileCache(userId, nextAbs); }
    catch (err) { log.warn('renamed project file cache invalidation failed', { path: logPathRef(file.relPath), error: logErrorSummary(err) }); }
    enqueueCommittedProjectSource(userId, pid, file.relPath, 'delete');
    enqueueCommittedProjectSource(userId, pid, nextRel, 'upsert');
  }
  _notifyDirty(userId, pid);
  if (type === 'dir') return { ok: true, oldName: safeOld, name: safeNext, type };
  const info = infoFor(dst, root);
  if (!info) return { ok: false, error: 'rename failed' };
  return { ok: true, oldName: safeOld, name: info.relPath, type, info };
}

export async function readProjectImage(
  userId: string,
  projectId: string,
  name: string,
): Promise<Result<{ base64: string; mediaType: string; bytes: number }>> {
  const r = await resolveProjectFileAbsPath(userId, projectId, name);
  if (!r.ok) return { ok: false, error: (r as { error?: string }).error || 'not_found' };
  if (r.kind !== 'image') return { ok: false, error: 'not an image' };
  const mediaType = IMAGE_MEDIA_TYPE[path.extname(r.absPath).toLowerCase()];
  if (!mediaType) return { ok: false, error: 'not an image' };
  try {
    const buf = fs.readFileSync(r.absPath);
    return { ok: true, base64: buf.toString('base64'), mediaType, bytes: buf.length };
  } catch (err) { return { ok: false, error: (err as Error).message }; }
}

export async function readProjectDocxHtml(
  userId: string,
  projectId: string,
  name: string,
): Promise<Result<{ html: string }>> {
  const r = await resolveProjectFileAbsPath(userId, projectId, name);
  if (!r.ok) return { ok: false, error: (r as { error?: string }).error || 'not_found' };
  if (r.kind !== 'docx') return { ok: false, error: 'not a docx file' };
  try {
    const { docxBufferToHtml } = await import('../util/extract-docx');
    const buf = fs.readFileSync(r.absPath);
    const html = await docxBufferToHtml(buf);
    return { ok: true, html };
  } catch (err) {
    log.warn('project DOCX preview failed', {
      project_id: maskId(projectId),
      path: logPathRef(name),
      error: logErrorSummary(err),
    });
    return { ok: false, error: (err as Error).message };
  }
}

export async function readProjectOfficeHtml(
  userId: string,
  projectId: string,
  name: string,
): Promise<Result<OfficePreviewResult>> {
  const r = await resolveProjectFileAbsPath(userId, projectId, name);
  if (!r.ok) return { ok: false, error: (r as { error?: string }).error || 'not_found' };
  const kind = officePreviewKindForExt(path.extname(r.absPath).toLowerCase());
  if (!kind) return { ok: false, error: 'not a supported office file' };
  try {
    const buf = fs.readFileSync(r.absPath);
    const preview = await officeFileToPreviewHtml(kind, path.basename(r.absPath), r.absPath, buf);
    return { ok: true, ...preview };
  } catch (err) {
    log.warn('project Office preview failed', {
      project_id: maskId(projectId),
      path: logPathRef(name),
      error: logErrorSummary(err),
    });
    return { ok: false, error: (err as Error).message };
  }
}

export async function getProjectFilesRoot(userId: string, projectId: string): Promise<string | null> {
  try {
    const pid = safeProjectId(projectId);
    if (!await projectExists(userId, pid)) return null;
    return projectFilesDir(userId, pid);
  } catch { return null; }
}

export async function isProjectFilePath(userId: string, projectId: string, absPath: string): Promise<boolean> {
  const root = await getProjectFilesRoot(userId, projectId);
  if (!root) return false;
  const rel = path.relative(path.resolve(root), path.resolve(absPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
