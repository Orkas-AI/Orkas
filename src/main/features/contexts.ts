/**
 * Knowledge base — single-region model (user-owned directory tree).
 *
 * Per Phase 2 of the kb-vector plan, the two-region model has been retired:
 * there is no more `contexts_tmp/` staging + organizer pipeline. Users now
 * directly manage `<uid>/cloud/contexts/`:
 *   - `createContextDir` — new subdirectory
 *   - `writeContextFile`  — new / overwrite a text file
 *   - `updateContextFile` — edit an existing text file
 *   - `uploadContextFile` — save a binary upload (pdf / modern Office / image)
 *   - `renameContextEntry` — rename a file or directory
 *   - `deleteContextTarget` — delete a file or directory (recursive)
 *   - `listContextsTree`  — browse
 *   - `readContextFile`   — read a single file's text
 *
 * Each mutation triggers a `search.*` idx update and a `kb_indexer.enqueue`
 * call so the vector store reconciles with disk in the background.
 *
 * `_INDEX.md` is still written, but only at the root: it's a human-readable
 * overview for Finder browsing, not a model routing input (the model uses the
 * `library` search/read actions). Sub-directory index files are no longer
 * generated.
 */

import { FILE_EDIT_CONFLICT, readEditableText, readTextPreview } from '../util/text-preview';
import { isPathAllowed, resolveSandboxRoot } from '../util/path-sandbox';
import { isSameFileWithDifferentCase } from '../util/user-file-fs';
import { replaceTextAtomicSync, writeBytesAtomicSync, writeTextAtomicSync } from '../storage';
import { fileFailureKind } from '../util/app-error';
import type { BeforeLocalEntryDelete } from '../util/file-import';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { Semaphore } from 'async-mutex';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { shell } from 'electron';

import { userContextsDir } from '../paths';
import * as search from './search';
import * as kbIndexer from './kb_indexer';
import * as kbVector from './kb_vector';
import { createLogger } from '../logger';
import { t } from '../i18n';
import { getActiveUserId } from './users';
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
  moveLocalEntryToAvailablePathSync,
  withLocalImportLock,
} from '../util/file-import';
import { logErrorSummary, logPathRef, maskId } from '../util/log-redact';
import { numberedWritePathCandidates } from '../util/uniquify-path';
import { writeLibraryArchiveCopy, type LibraryArchiveConflict } from '../util/library-archive';

const log = createLogger('contexts');

/** Source bytes are authoritative; failed derived admission is recoverable by
 * ordinary reconciliation and must never turn a committed save into failure. */
function enqueueCommittedContextSource(uid: string, relPath: string, op: 'upsert' | 'delete'): void {
  try { kbIndexer.enqueue(uid, relPath, op); }
  catch (error) { log.warn('library indexing deferred after local source change', { error: logErrorSummary(error) }); }
}

function warnContextFailure(message: string, error: unknown): void {
  const { message_hash, message_chars } = logErrorSummary(error);
  log.warn(message, { message_hash, message_chars });
}

function contextsRoot(userId: string = getActiveUserId()): string {
  return userContextsDir(userId);
}

function isActiveUser(userId: string): boolean {
  try {
    return getActiveUserId() === userId;
  } catch {
    return false;
  }
}

export const CONTEXTS_INDEX_FILENAME = '_INDEX.md';

// Anything dot-prefixed is hidden from listings (includes `.kb/` where the
// vector DB lives, `.DS_Store`, any user-created hidden file).
const CONTEXTS_IGNORE: ReadonlySet<string> = new Set([
  '.DS_Store', '__pycache__', '.git', 'node_modules',
  CONTEXTS_INDEX_FILENAME,
]);

// Single file-name whitelist now shared with kb_indexer's `kindFor`. Text
// files must be UTF-8 (enforced by `writeContextFile` / `updateContextFile`);
// binaries bypass UTF-8 and go through `uploadContextFile` which writes byte-
// for-byte. Size cap defensive only — content gets chunked before hitting
// the LLM so no practical ceiling on "how big a file can the KB take".
const TEXT_EXTS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.jsonl', '.ndjson', '.rst', '.tex', '.srt', '.vtt', '.json', '.yaml', '.yml', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.conf',
  '.py', '.pyi', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql',
]);
const BINARY_EXTS: ReadonlySet<string> = new Set([
  '.pdf',
  '.docx', '.docm',
  '.xlsx', '.xlsm', '.xls',
  '.pptx', '.pptm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);
const ALLOWED_EXTS: ReadonlySet<string> = new Set([...TEXT_EXTS, ...BINARY_EXTS]);
const MAX_FILE_BYTES = 200 * 1024 * 1024; // 200MB — defensive cap per plan §3.3

/** Max basename / dirname length in **weighted code points**: CJK / Hangul /
 *  Kana count as 2, everything else (ASCII, Latin-extended, Cyrillic, emoji…)
 *  counts as 1. The split prevents a single uniform cap from either
 *  squashing English to a few words OR letting Chinese filenames balloon
 *  past readable. Budget 100:
 *    - pure Chinese: ~50 chars (a long sentence)
 *    - pure English: ~100 chars (descriptive long filename)
 *    - mixed:        weights add up
 *  Real FS basename limits (HFS+ / NTFS = 255 UTF-16 units) are far higher;
 *  this is a UX bound, not a FS bound. Applied to every path segment in
 *  `resolvePath`, so it covers writes / uploads / mkdir / rename through
 *  one chokepoint. */
const MAX_BASENAME_WEIGHT = 100;

/** Char-class regex for the "double-width" group: CJK Unified Ideographs
 *  (incl. extension A), Hangul, Hiragana, Katakana. Tested per code point. */
const DOUBLE_WIDTH_CHAR = /[㐀-鿿가-힯぀-ゟ゠-ヿ]/;

function _filenameWeight(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += DOUBLE_WIDTH_CHAR.test(ch) ? 2 : 1;
  }
  return w;
}

export interface ResultError {
  ok: false;
  error: string;
  code?: string;
  existingDir?: string;
}

export type Result<T = Record<string, unknown>> = ({ ok: true } & T) | ResultError;

export interface ContextNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: ContextNode[];
  bytes?: number;
  mtime?: number;
}

export interface ContextIndexEntry {
  path: string;
  title: string;
}

interface IndexCache {
  userId: string;
  mtime: number;
  rootMarkdown: string;
  flatMarkdown: string;
  entries: ContextIndexEntry[];
}

// ── Path safety ──────────────────────────────────────────────────────────

interface ResolveOpts {
  mustExist?: boolean;
  userId?: string;
  createOnly?: boolean;
}

function contextPathSegments(relpath: string): string[] {
  const s = String(relpath || '').trim().replace(/^\/+|\/+$/g, '');
  return s ? s.split('/') : [];
}

export function hasHiddenContextPathSegment(relpath: string): boolean {
  return contextPathSegments(relpath).some((p) => p.startsWith('.'));
}

/**
 * Resolve a user-supplied relative path safely under contextsRoot().
 * Returns absolute path; throws on traversal, absolute inputs, empty
 * segments, or (when mustExist) missing files.
 */
function resolvePath(
  relpath: string,
  { mustExist = false, userId = getActiveUserId(), createOnly = false }: ResolveOpts = {},
): string {
  if (typeof relpath !== 'string') throw new Error('path required');
  const s = relpath.trim().replace(/^\/+|\/+$/g, '');
  if (!s) return path.resolve(contextsRoot(userId));
  const parts = contextPathSegments(s);
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new Error('invalid path segment');
  if (parts.some((p) => p.includes('\x00'))) throw new Error('invalid character');
  // Reject any segment starting with '.' — keeps `.kb/` (vector db) and other
  // hidden dirs off-limits to user mutations.
  if (hasHiddenContextPathSegment(s)) throw new Error('hidden entries are reserved');
  // Length cap (per-segment, weighted — see MAX_BASENAME_WEIGHT).
  // The first offending segment is surfaced verbatim so the user knows which
  // part of the path is too long (file basename vs. some parent dir).
  for (const p of parts) {
    if (_filenameWeight(p) > MAX_BASENAME_WEIGHT) {
      throw new Error(t('errors.kb_name_too_long', { name: p }));
    }
  }
  const root = path.resolve(contextsRoot(userId));
  const target = path.resolve(root, s);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escapes contexts root');
  // A create-only operation can skip an occupied leaf without following it.
  if (!isPathAllowed(createOnly ? path.dirname(target) : target, [root])) {
    throw Object.assign(new Error('path escapes contexts root'), { code: 'E_LIBRARY_PATH_SCOPE' });
  }
  if (mustExist && !fs.existsSync(target)) {
    const err = new Error(`not found: ${s}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }
  return target;
}

/** Absolute path of a context file for a user-supplied relpath, with the same
 *  safety checks as readContextFile (traversal / hidden / must-exist). Used by
 *  the "ask the commander about this file" flow to import the KB file as a chat
 *  attachment. Throws on an invalid or missing path. */
export function resolveContextFileAbsPath(relpath: string): string {
  const target = resolvePath(relpath);
  try { fs.statSync(target); }
  catch (error) {
    // existsSync erases EACCES/EPERM. Retain diagnosis while preserving the
    // established caller-visible missing-file error and relative path.
    const relative = relpath.trim().replace(/^\/+|\/+$/g, '');
    throw Object.assign(new Error(`not found: ${relative}`), {
      code: 'ENOENT', failure_kind: fileFailureKind(error),
    });
  }
  return target;
}

/** Resolve either a file or folder for internal Library transfer workflows.
 * Renderer callers still pass only relative paths through IPC; absolute paths
 * never cross the bridge. */
export function resolveContextEntryAbsPath(relpath: string, userId?: string): string {
  return resolvePath(relpath, { mustExist: true, userId });
}

function extOf(name: string): string {
  return path.extname(name).toLowerCase();
}

function isAllowedName(name: string): boolean {
  return ALLOWED_EXTS.has(extOf(name));
}

export function isSupportedContextFileName(name: string): boolean {
  return isAllowedName(name);
}

// ── Listing / Reading ────────────────────────────────────────────────────

const contextTreeIo = new Semaphore(8);
const contextTreeReads = new Map<string, Promise<ContextNode[]>>();

export function listContextsTree(): Promise<ContextNode[]> {
  const root = contextsRoot();
  const existing = contextTreeReads.get(root);
  if (existing) return existing;

  async function walk(d: string, rel = ''): Promise<ContextNode[]> {
    let items;
    try {
      items = (await contextTreeIo.runExclusive(() => fsp.readdir(d, { withFileTypes: true }))).sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });
    } catch { return []; }

    const readItem = async (e: fs.Dirent): Promise<ContextNode | null> => {
      if (CONTEXTS_IGNORE.has(e.name) || e.name.startsWith('.')) return null;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        // Folders carry an mtime too so the renderer can order them by recency
        // alongside files. A directory's mtime moves when entries are added or
        // removed directly inside it — close enough for "recently touched".
        let dirMtime = 0;
        try { dirMtime = (await contextTreeIo.runExclusive(() => fsp.stat(full))).mtimeMs / 1000; } catch { /* ignore */ }
        return { name: e.name, path: relPath, type: 'dir', mtime: dirMtime, children: await walk(full, relPath) };
      } else if (e.isFile()) {
        // Show every supported KB file kind in the tree — text + binary both
        // get vectorized, both deserve to be visible.
        if (!isAllowedName(e.name)) return null;
        let size = 0; let mtime = 0;
        try { const st = await contextTreeIo.runExclusive(() => fsp.stat(full)); size = st.size; mtime = st.mtimeMs / 1000; }
        catch { /* ignore */ }
        return { name: e.name, path: relPath, type: 'file', bytes: size, mtime };
      }
      return null;
    };
    const out: Array<ContextNode | null> = new Array(items.length).fill(null);
    let next = 0;
    // Bound producers too: a wide folder must not allocate one pending
    // promise/semaphore waiter for every file before the first stat finishes.
    await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await readItem(items[index]);
      }
    }));
    return out.filter((node): node is ContextNode => node !== null);
  }
  const pending = fsp.mkdir(root, { recursive: true }).then(() => walk(root)).finally(() => {
    if (contextTreeReads.get(root) === pending) contextTreeReads.delete(root);
  });
  contextTreeReads.set(root, pending);
  return pending;
}

export function readContextFile(relpath: string, preview = false): Result<{ content: string; path: string; truncated?: boolean; editRevision?: string }> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  const ext = extOf(p);
  if (!TEXT_EXTS.has(ext)) {
    return { ok: false, error: `binary file cannot be read as text: ${ext}` };
  }
  try {
    if (preview && /\.(csv|tsv)$/i.test(p)) {
      const { text, truncated, editRevision } = readTextPreview(p, true);
      return { ok: true, content: text, path: relpath, truncated, editRevision };
    }
    const { text, editRevision } = readEditableText(p, Infinity, false);
    return { ok: true, content: text, path: relpath, editRevision };
  }
  catch (err) { return { ok: false, error: (err as Error).message }; }
}

/** Convert a .docx file to HTML for inline preview (via mammoth). Refuses
 *  anything outside .docx — this is a "render" endpoint, not a generic
 *  binary reader. Caller decides how to style / sanitize the output. */
export async function readContextDocxHtml(relpath: string): Promise<Result<{ html: string }>> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  if (extOf(p) !== '.docx') return { ok: false, error: 'not a docx file' };
  try {
    const { docxBufferToHtml } = await import('../util/extract-docx');
    const buf = fs.readFileSync(p);
    const html = await docxBufferToHtml(buf);
    return { ok: true, html };
  } catch (err) {
    warnContextFailure('context Word preview failed', err);
    return { ok: false, error: (err as Error).message };
  }
}

/** Convert a modern Office file to a full, sandbox-friendly HTML preview.
 *  Word, spreadsheet, and presentation files use the bundled layout renderer
 *  with a lightweight content fallback. */
export async function readContextOfficeHtml(
  relpath: string,
): Promise<Result<OfficePreviewResult>> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  const kind = officePreviewKindForExt(extOf(p));
  if (!kind) return { ok: false, error: 'not a supported office file' };
  try {
    const buf = fs.readFileSync(p);
    const preview = await officeFileToPreviewHtml(kind, path.basename(p), p, buf);
    return { ok: true, ...preview };
  } catch (err) {
    log.warn('context Office preview failed', {
      path: logPathRef(relpath),
      error: logErrorSummary(err),
    });
    return { ok: false, error: (err as Error).message };
  }
}

/** Read an image (png/jpg/jpeg/webp/gif) back as base64 for inline viewer
 *  display. Refuses anything outside the image extension set so callers
 *  can't use it as a generic binary exfil. */
export function readContextImage(relpath: string): Result<{ base64: string; mediaType: string; bytes: number }> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  const ext = extOf(p);
  const mediaType = IMAGE_MEDIA_TYPE[ext];
  if (!mediaType) return { ok: false, error: `not a supported image format: ${ext}` };
  try {
    const buf = fs.readFileSync(p);
    return { ok: true, base64: buf.toString('base64'), mediaType, bytes: buf.length };
  } catch (err) { return { ok: false, error: (err as Error).message }; }
}

/** Reveal a Library file in the OS file manager.
 *  The path is validated against the Library root first, so a caller can't
 *  escape the contexts tree. */
export async function showContextFileInSystem(relpath: string): Promise<Result> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  try {
    shell.showItemInFolder(p);
    return { ok: true };
  } catch (err) {
    warnContextFailure('context file reveal failed', err);
    return { ok: false, error: (err as Error).message };
  }
}

const IMAGE_MEDIA_TYPE: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

// ── Mutations (user-facing) ──────────────────────────────────────────────

/**
 * Create or overwrite a text file at `relpath`. Accepts any supported text
 * extension. Triggers KB reindex of the new content.
 */
/**
 * Reject any write/upload whose content sha1 is already tracked anywhere in
 * the KB — including the same path. Policy is "no duplicate bytes, period":
 * user either edits the existing file (via `updateContextFile` which isn't
 * gated here) or picks a different source. A same-path re-upload of
 * identical content is treated as a duplicate too so the user gets explicit
 * feedback rather than a silent no-op.
 *
 * Path-based imports serialize their duplicate-check/copy critical section so
 * renderer windows and native pickers cannot exploit the indexer's short row-
 * creation delay. In-memory upload callers remain synchronous after hashing.
 */
function checkDuplicateContent(sha1: string): Result<null> | null {
  let existing: kbVector.KbFileRow | null;
  try {
    existing = kbVector.findBySha1(getActiveUserId(), sha1);
  } catch (err) {
    warnContextFailure('duplicate content check skipped', err);
    return null;
  }
  if (!existing) return null;
  const existingDir = path.posix.dirname(existing.rel_path.replace(/\\/g, '/'));
  return {
    ok: false,
    error: t('errors.kb_duplicate_sha1'),
    code: 'duplicate_content',
    existingDir: existingDir === '.' ? '' : existingDir,
  };
}

function kbKindForContextName(name: string): kbVector.KbKind {
  const ext = extOf(name);
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx' || ext === '.docm') return 'docx';
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls') return 'spreadsheet';
  if (ext === '.pptx' || ext === '.pptm') return 'presentation';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
  return 'text';
}

function writeContextSourceAtomic(target: string, data: string | Uint8Array): void {
  // Authorization already checked the resolved target. Preserve supported
  // internal file aliases, including aliases whose target is still missing.
  const resolved = resolveSandboxRoot(target);
  let mode: number | undefined;
  if (fs.existsSync(resolved)) {
    fs.accessSync(resolved, fs.constants.W_OK);
    mode = fs.statSync(resolved).mode & 0o777;
  }
  if (typeof data === 'string') writeTextAtomicSync(resolved, data, 'utf8', { replacementMode: mode });
  else writeBytesAtomicSync(resolved, data, { replacementMode: mode });
}

export function writeContextFile(
  relpath: string, content: string, archive?: { keepBoth: boolean },
): Result<{ path: string }> | LibraryArchiveConflict {
  let p: string;
  try { p = resolvePath(relpath, { createOnly: !!archive }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  const ext = extOf(p);
  if (!TEXT_EXTS.has(ext)) {
    return { ok: false, error: `unsupported text extension: ${ext || '(none)'}` };
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (!archive && fs.existsSync(p) && !fs.statSync(p).isFile()) {
    return { ok: false, error: 'path is a directory' };
  }
  const body = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_FILE_BYTES) {
    return { ok: false, error: `file exceeds ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB limit` };
  }
  // Content-level dedup: reject if the same bytes are already tracked at a
  // different path. Skips the root-index file (never vectorised) and empty
  // content (sha1 of an empty string is meaningless for dedup).
  const isIndex = path.basename(p) === CONTEXTS_INDEX_FILENAME;
  if (archive && isIndex) return { ok: false, error: t('errors.cant_edit_index') };
  const resolvingCollision = archive && (archive.keepBoth || fs.lstatSync(p, { throwIfNoEntry: false }));
  if (!resolvingCollision && !isIndex && body.length > 0) {
    const sha1 = crypto.createHash('sha1').update(body, 'utf8').digest('hex');
    const dup = checkDuplicateContent(sha1);
    if (dup) return dup;
  }
  try {
    if (archive) {
      const saved = writeLibraryArchiveCopy(p, Buffer.from(body, 'utf8'),
        archive.keepBoth ? numberedContextPaths(p, false) : null, MAX_FILE_BYTES);
      if (saved.ok === false) return saved;
      relpath = path.relative(contextsRoot(), saved.path).split(path.sep).join('/');
    } else {
      writeContextSourceAtomic(p, body);
    }
  }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  invalidateIndex();
  if (path.basename(p) !== CONTEXTS_INDEX_FILENAME) {
    const uid = getActiveUserId();
    search.upsertContext(uid, relpath);
    enqueueCommittedContextSource(uid, relpath, 'upsert');
  }
  return { ok: true, path: relpath };
}

/**
 * Edit an existing text file — refuses to create new files and refuses to
 * touch the root `_INDEX.md` (auto-generated).
 */
export function updateContextFile(relpath: string, content: string, editRevision: string): Result<{ path: string; editRevision: string }> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) {
    const e = err as NodeJS.ErrnoException;
    return { ok: false, error: e.code === 'ENOENT' ? FILE_EDIT_CONFLICT : e.message };
  }
  const ext = extOf(p);
  if (!TEXT_EXTS.has(ext)) {
    return { ok: false, error: `binary file cannot be edited as text: ${ext}` };
  }
  if (path.basename(p) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_edit_index') };
  }
  const body = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_FILE_BYTES) {
    return { ok: false, error: `file exceeds ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB limit` };
  }
  let savedRevision: string;
  try { savedRevision = replaceTextAtomicSync(resolveSandboxRoot(p), body, editRevision, MAX_FILE_BYTES); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  invalidateIndex();
  const uid = getActiveUserId();
  search.upsertContext(uid, relpath);
  enqueueCommittedContextSource(uid, relpath, 'upsert');
  return { ok: true, path: relpath, editRevision: savedRevision };
}

/**
 * Save an uploaded binary (pdf / modern Office / image) at `relpath`. Text types are
 * accepted too — the buffer is written byte-for-byte; UTF-8 validation is
 * the caller's job (text uploads usually go through `writeContextFile`
 * after the renderer reads the file as string).
 */
export function uploadContextFile(relpath: string, raw: Buffer | Uint8Array | null | undefined): Result<{ path: string; bytes: number }> {
  let p: string;
  try { p = resolvePath(relpath); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  const ext = extOf(p);
  if (!ALLOWED_EXTS.has(ext)) {
    const allowed = [...ALLOWED_EXTS].sort().join(', ');
    return { ok: false, error: t('errors.contexts.formats_only', { allowed }) };
  }
  if (path.basename(p) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_edit_index') };
  }
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (buf.length > MAX_FILE_BYTES) {
    return { ok: false, error: `file exceeds ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB limit` };
  }
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
    return { ok: false, error: 'path is a directory' };
  }
  // Content-level dedup: reject identical content already tracked at a
  // different path. Empty uploads skip (no signal).
  if (buf.length > 0) {
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    const dup = checkDuplicateContent(sha1);
    if (dup) return dup;
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  try { writeContextSourceAtomic(p, buf); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  invalidateIndex();
  const uid = getActiveUserId();
  search.upsertContext(uid, relpath);
  enqueueCommittedContextSource(uid, relpath, 'upsert');
  return { ok: true, path: relpath, bytes: buf.length };
}

/**
 * Import a user-selected local file without materialising it as ArrayBuffer →
 * binary string → base64 → Buffer across the renderer/main IPC boundary.
 * Hashing and copying are streamed/asynchronous, so a large PDF does not block
 * Electron's main event loop or multiply its bytes in the JS heap.
 */
export async function importContextFileFromPath(
  relpath: string,
  sourceAbs: string,
): Promise<Result<{ path: string; bytes: number }>> {
  const startedAt = Date.now();
  const uid = getActiveUserId();
  let target: string;
  try { target = resolvePath(relpath); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'E_LIBRARY_PATH_SCOPE') {
      try {
        // Preserve the import validator's established symlink/access codes
        // when the shared real-path boundary rejects the target earlier.
        const root = contextsRoot(uid);
        await assertLocalImportTarget(root, path.resolve(root, relpath));
      } catch (targetError) {
        const code = (targetError as NodeJS.ErrnoException).code;
        return { ok: false, error: (targetError as Error).message,
          code: typeof code === 'string' ? code : 'E_IMPORT_TARGET' };
      }
    }
    return { ok: false, error: (err as Error).message, code: 'E_IMPORT_TARGET' };
  }
  if (!isAllowedName(path.basename(target))) {
    return { ok: false, error: t('errors.contexts.formats_only', { allowed: [...ALLOWED_EXTS].sort().join(', ') }), code: 'E_IMPORT_EXT' };
  }
  if (path.basename(target) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_edit_index'), code: 'E_IMPORT_TARGET' };
  }
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    return { ok: false, error: 'path is a directory', code: 'E_IMPORT_TARGET' };
  }
  try {
    const source = await inspectLocalImportSource(sourceAbs, MAX_FILE_BYTES);
    const result = await withLocalImportLock(`contexts:${uid}`, async () => {
      const dup = source.bytes > 0 ? checkDuplicateContent(source.sha1) : null;
      if (dup) return dup;
      await assertLocalImportTarget(contextsRoot(), target);
      await copyLocalFileAtomic(source.absPath, target, source);
      try {
        // Publish a pending row before releasing the import lock. Without this,
        // a second same-content import can arrive before the async index worker
        // creates its row and both copies slip past content deduplication.
        await kbVector.setFileStatus(uid, relpath, 'pending', {
          kind: kbKindForContextName(relpath),
          bytes: source.bytes,
          mtime: source.mtimeMs / 1000,
          sha1: source.sha1,
        });
      } catch (err) {
        // The vector DB is derived state: keep the successfully copied source
        // file and let enqueue/reconcile rebuild it rather than failing import.
        log.warn('failed to publish pending library row after import', {
          user_id: maskId(uid),
          path: logPathRef(relpath),
          error: logErrorSummary(err),
        });
      }
      invalidateIndex();
      search.upsertContext(uid, relpath);
      enqueueCommittedContextSource(uid, relpath, 'upsert');
      return { ok: true as const, path: relpath, bytes: source.bytes };
    });
    if (!result.ok) return result;
    log.info('imported local library file', {
      user_id: maskId(uid),
      path: logPathRef(relpath),
      ext: extOf(relpath),
      bytes: source.bytes,
      duration_ms: Date.now() - startedAt,
    });
    return result;
  } catch (err) {
    log.warn('local library file import failed', {
      user_id: maskId(uid),
      path: logPathRef(relpath),
      ext: extOf(relpath),
      duration_ms: Date.now() - startedAt,
      error: logErrorSummary(err),
    });
    return {
      ok: false,
      error: (err as Error).message || String(err),
      code: typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : 'E_IMPORT_FAILED',
    };
  }
}

/** User-facing delete — files or dirs (recursive), refuses to touch the root index. */
export function deleteContextTarget(relpath: string, userId?: string): Result;
export function deleteContextTarget(relpath: string, userId: string, beforeDelete: BeforeLocalEntryDelete): Result | Promise<Result>;
export function deleteContextTarget(
  relpath: string, userId: string = getActiveUserId(), beforeDelete?: BeforeLocalEntryDelete,
): Result | Promise<Result> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true, userId }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (p === path.resolve(contextsRoot(userId))) return { ok: false, error: 'path required' };
  if (path.basename(p) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_delete_index') };
  }
  const droppedRels = _collectRelsUnder(p, relpath);
  const remove = (confirm?: () => boolean): Result => {
    try {
      const st = fs.statSync(p);
      if (confirm && !confirm()) return { ok: false, error: 'source_changed' };
      if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
      else fs.unlinkSync(p);
    } catch (err) { return { ok: false, error: (err as Error).message }; }
    invalidateIndex(userId);
    for (const r of droppedRels) {
      search.dropContext(userId, r);
      enqueueCommittedContextSource(userId, r, 'delete');
    }
    return { ok: true };
  };
  const check = beforeDelete?.();
  if (check === false) return { ok: false, error: 'source_changed' };
  if (check && check !== true) return check.then(remove);
  return remove();
}

/** Walk a path that's about to be deleted; collect every KB-supported doc-id we hold. */
function _collectRelsUnder(absPath: string, rel: string): string[] {
  const out: string[] = [];
  let st: fs.Stats;
  try { st = fs.statSync(absPath); } catch { return out; }
  if (st.isFile()) {
    if (isAllowedName(path.basename(absPath))) out.push(rel);
    return out;
  }
  const stack: Array<{ abs: string; rel: string }> = [{ abs: absPath, rel }];
  while (stack.length) {
    const cur = stack.pop()!;
    let items: fs.Dirent[];
    try { items = fs.readdirSync(cur.abs, { withFileTypes: true }); } catch { continue; }
    for (const e of items) {
      if (CONTEXTS_IGNORE.has(e.name) || e.name.startsWith('.')) continue;
      const childRel = cur.rel ? `${cur.rel}/${e.name}` : e.name;
      const childAbs = path.join(cur.abs, e.name);
      if (e.isDirectory()) stack.push({ abs: childAbs, rel: childRel });
      else if (e.isFile() && isAllowedName(e.name)) out.push(childRel);
    }
  }
  return out;
}

export function createContextDir(relpath: string): Result<{ path: string; existed?: boolean }> {
  let p: string;
  try { p = resolvePath(relpath); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (fs.existsSync(p)) {
    if (fs.statSync(p).isDirectory()) return { ok: true, path: relpath, existed: true };
    return { ok: false, error: 'path exists and is not a directory' };
  }
  try { fs.mkdirSync(p, { recursive: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  invalidateIndex();
  return { ok: true, path: relpath };
}

function validateContextCopySource(sourceAbs: string): Result<{ fileCount: number; bytes: number }> {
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
        if (entry.name.startsWith('.') || CONTEXTS_IGNORE.has(entry.name)) {
          return { ok: false, error: 'unsupported_destination' };
        }
        stack.push(path.join(current, entry.name));
      }
      continue;
    }
    if (!st.isFile()) return { ok: false, error: 'unsupported_destination' };
    if (!isAllowedName(path.basename(current)) || st.size > MAX_FILE_BYTES) {
      return { ok: false, error: 'unsupported_destination' };
    }
    fileCount += 1;
    bytes += st.size;
  }
  return { ok: true, fileCount, bytes };
}

function numberedContextPaths(target: string, directory: boolean): Iterable<string> {
  return numberedWritePathCandidates(target, (stem, suffix, ext) => {
    const tail = directory ? suffix : suffix + ext;
    let remaining = MAX_BASENAME_WEIGHT - _filenameWeight(tail);
    let name = '';
    for (const char of directory ? stem + ext : stem) {
      remaining -= _filenameWeight(char);
      if (remaining < 0 || Buffer.byteLength(name + char + tail) > 255) break;
      name += char;
    }
    return name + tail;
  });
}

/** Copy a trusted internal source entry into the global Library without the
 * upload-time content-dedup gate. An explicit Copy action is allowed to create
 * duplicate bytes under a new user-chosen path. */
export function copyContextEntryFromPath(
  sourceAbs: string,
  targetRel: string,
  userId: string = getActiveUserId(),
  onCopied?: (absolutePath: string) => void,
  numberConflicts = false,
): Result<{ path: string; fileCount: number; bytes: number }> {
  let targetAbs: string;
  try { targetAbs = resolvePath(targetRel, { userId, createOnly: numberConflicts }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!numberConflicts && fs.existsSync(targetAbs)) return { ok: false, error: 'target_exists' };
  const targetParent = path.dirname(targetAbs);
  try {
    if (!fs.statSync(targetParent).isDirectory()) return { ok: false, error: 'not_found' };
  } catch { return { ok: false, error: 'not_found' }; }

  let sourceStat: fs.Stats;
  try { sourceStat = fs.lstatSync(sourceAbs); }
  catch { return { ok: false, error: 'not_found' }; }
  if (sourceStat.isSymbolicLink() || (!sourceStat.isFile() && !sourceStat.isDirectory())) {
    return { ok: false, error: 'unsupported_destination' };
  }
  if (sourceStat.isFile() && !isAllowedName(path.basename(targetAbs))) {
    return { ok: false, error: 'unsupported_destination' };
  }
  const checked = validateContextCopySource(sourceAbs);
  if (checked.ok === false) return { ok: false, error: checked.error };
  let copiedPath: string | undefined;
  for (const candidate of numberConflicts ? numberedContextPaths(targetAbs, sourceStat.isDirectory()) : [targetAbs]) {
    try {
      if (numberConflicts && fs.lstatSync(candidate, { throwIfNoEntry: false })) continue;
      copyLocalEntryExclusiveSync(sourceAbs, candidate, sourceStat.isDirectory());
      onCopied?.(candidate);
      copiedPath = candidate;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ERR_FS_CP_EEXIST') return { ok: false, error: (err as Error).message };
    }
  }
  if (!copiedPath) return { ok: false, error: 'target_exists' };
  const copiedRel = copiedPath === targetAbs ? targetRel
    : path.posix.join(path.posix.dirname(targetRel), path.basename(copiedPath));

  invalidateIndex(userId);
  for (const rel of _collectRelsUnder(copiedPath, copiedRel)) {
    search.upsertContext(userId, rel);
    enqueueCommittedContextSource(userId, rel, 'upsert');
  }
  return { ok: true, path: copiedRel, fileCount: checked.fileCount, bytes: checked.bytes };
}

export function renameContextEntry(
  srcRel: string,
  dstRel: string,
  userId: string = getActiveUserId(),
  numberConflicts = false,
): Result<{ src: string; dst: string }> {
  let src: string; let dst: string;
  try {
    src = resolvePath(srcRel, { mustExist: true, userId });
    dst = resolvePath(dstRel, { userId, createOnly: numberConflicts });
  }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!numberConflicts && fs.existsSync(dst) && !isSameFileWithDifferentCase(src, dst)) {
    return { ok: false, error: 'destination already exists' };
  }
  let srcStat: fs.Stats;
  try {
    srcStat = fs.statSync(src);
    if (srcStat.isDirectory() && fs.lstatSync(src).isDirectory() && isPathAllowed(dst, [src])) {
      return { ok: false, error: 'cannot move a directory into itself' };
    }
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  const srcIsFile = srcStat.isFile();
  if (srcIsFile && !isAllowedName(path.basename(dst))) {
    return { ok: false, error: 'destination has unsupported extension' };
  }
  const oldRels = _collectRelsUnder(src, srcRel);
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (numberConflicts) {
      const moved = moveLocalEntryToAvailablePathSync(src, numberedContextPaths(dst, srcStat.isDirectory()), srcStat.isDirectory());
      if (!moved) return { ok: false, error: 'target_exists' };
      dst = moved;
      dstRel = path.posix.join(path.posix.dirname(dstRel), path.basename(moved));
    } else {
      fs.renameSync(src, dst);
    }
  }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  invalidateIndex(userId);
  for (const r of oldRels) {
    search.dropContext(userId, r);
    enqueueCommittedContextSource(userId, r, 'delete');
  }
  for (const r of _collectRelsUnder(dst, dstRel)) {
    search.upsertContext(userId, r);
    enqueueCommittedContextSource(userId, r, 'upsert');
  }
  return { ok: true, src: srcRel, dst: dstRel };
}

// ── Body helpers ────────────────────────────────────────────────────────
// No frontmatter. Files are plain markdown/text; `_INDEX.md` + first heading
// is enough for human browsing, the `library` search action covers model routing. Anything
// legacy organizer emitted as frontmatter is stripped on read.

export function stripLegacyFrontmatter(text: string): string {
  if (typeof text !== 'string' || !text.startsWith('---\n')) return text || '';
  const m = text.match(/^---\n[\s\S]*?\n---\n?/);
  return m ? text.slice(m[0].length) : text;
}

export function firstHeading(text: string, maxChars = 100): string {
  const body = stripLegacyFrontmatter(text);
  for (const line of body.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    if (s.startsWith('#')) return s.replace(/^#+/, '').trim().slice(0, maxChars);
    return s.slice(0, maxChars);
  }
  return '';
}

// ── Index ────────────────────────────────────────────────────────────────
// Single root `_INDEX.md` for human browsing. No subdirectory index files.
// Rebuilt after any mutation; slim/flat views derived for the chat prompt
// and the organizer-view backward-compat caller.

const indexCache: IndexCache = {
  userId: '', mtime: 0, rootMarkdown: '', flatMarkdown: '', entries: [],
};

export function invalidateIndex(userId: string = getActiveUserId()): void {
  contextTreeReads.delete(contextsRoot(userId));
  if (indexCache.userId === userId) indexCache.mtime = 0;
  try { rebuildIndex(userId); }
  catch (err) { warnContextFailure('context index rebuild failed', err); }
}

interface WalkNode { name: string; rel: string; full: string }

function walkContextNodes(root: string, relBase = ''): { dirs: WalkNode[]; files: WalkNode[] } {
  const dirs: WalkNode[] = [];
  const files: WalkNode[] = [];
  let items: fs.Dirent[];
  try { items = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch { return { dirs, files }; }
  for (const e of items) {
    if (CONTEXTS_IGNORE.has(e.name) || e.name.startsWith('.')) continue;
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    const full = path.join(root, e.name);
    if (e.isDirectory()) dirs.push({ name: e.name, rel, full });
    else if (e.isFile() && isAllowedName(e.name)) files.push({ name: e.name, rel, full });
  }
  return { dirs, files };
}

function collectAllEntries(root: string, relBase = ''): ContextIndexEntry[] {
  const out: ContextIndexEntry[] = [];
  const { dirs, files } = walkContextNodes(root, relBase);
  for (const f of files) {
    let title = '';
    if (TEXT_EXTS.has(extOf(f.name))) {
      try { title = firstHeading(fs.readFileSync(f.full, 'utf8')); }
      catch { /* ignore */ }
    }
    out.push({ path: f.rel, title });
  }
  for (const d of dirs) out.push(...collectAllEntries(d.full, d.rel));
  return out;
}

export function rebuildIndex(userId: string = getActiveUserId()): IndexCache {
  const root = contextsRoot(userId);
  fs.mkdirSync(root, { recursive: true });
  const allEntries = collectAllEntries(root, '');

  // Root-level view: subdirs with counts + root-level files with titles.
  const { dirs: rootDirs, files: rootFiles } = walkContextNodes(root, '');
  const dirCounts = new Map<string, number>();
  for (const e of allEntries) {
    const top = e.path.includes('/') ? e.path.split('/')[0] : '';
    if (top) dirCounts.set(top, (dirCounts.get(top) || 0) + 1);
  }

  // Root _INDEX.md (human-readable overview).
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const lines: string[] = [];
  lines.push(`# ${t('contexts.index.heading')}`, '');
  lines.push(`_${t('contexts.index.maintained_note', { stamp })}_`, '');
  lines.push(`> ${t('contexts.index.model_access_note')}`, '');
  if (!rootDirs.length && !rootFiles.length) {
    lines.push(t('contexts.index.empty_section'));
  } else {
    if (rootDirs.length) {
      lines.push(`## ${t('contexts.index.dirs_heading')}`);
      for (const d of rootDirs) {
        const n = dirCounts.get(d.name) || 0;
        lines.push(`- 📁 \`${d.name}/\` — ${t('contexts.index.file_count', { count: n })}`);
      }
      lines.push('');
    }
    if (rootFiles.length) {
      lines.push(`## ${t('contexts.index.root_files_heading')}`);
      for (const f of rootFiles) {
        const entry = allEntries.find((e) => e.path === f.name);
        lines.push(`- \`${f.name}\`${entry?.title ? ` — ${entry.title}` : ''}`);
      }
      lines.push('');
    }
  }
  const rootMd = lines.join('\n').trimEnd() + '\n';
  try {
    // Publish the generated directory entry, never follow an old index link.
    writeTextAtomicSync(path.join(root, CONTEXTS_INDEX_FILENAME), rootMd);
  } catch (err) {
    warnContextFailure('failed to write root Library index', err);
  }

  // The overview is derived from owned files. A failed cache publication must
  // not read an old destination that may be a link to unrelated content.

  const flatLines = allEntries.length
    ? allEntries.map((e) => `- \`${e.path}\`${e.title ? ` — ${e.title}` : ''}`).join('\n')
    : t('contexts.index.empty_kb');

  const rebuilt: IndexCache = {
    userId,
    mtime: Date.now(),
    rootMarkdown: rootMd,
    flatMarkdown: flatLines,
    entries: allEntries,
  };
  if (isActiveUser(userId)) Object.assign(indexCache, rebuilt);
  return rebuilt;
}

export async function getContextIndexMarkdown(): Promise<string> {
  const userId = getActiveUserId();
  if (indexCache.userId !== userId || indexCache.mtime === 0) rebuildIndex(userId);
  return indexCache.rootMarkdown;
}

export async function getContextIndexEntries(): Promise<ContextIndexEntry[]> {
  const userId = getActiveUserId();
  if (indexCache.userId !== userId || indexCache.mtime === 0) rebuildIndex(userId);
  return [...indexCache.entries];
}
