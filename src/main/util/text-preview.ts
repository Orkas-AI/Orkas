import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { fileSnapshotSignature } from './file-snapshot';

export const TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

export const FILE_EDIT_CONFLICT = 'file_edit_conflict';
export const TEXT_EDIT_TOO_LARGE = 'too_large';
const UTF8_BOM = Buffer.from('\uFEFF');

function editIdentity(stat: fs.Stats): string {
  // A rename or moving a Library file must preserve the draft's base version.
  // Device, inode and birth time still distinguish a replacement at the same name.
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.size}:`;
}

export function textEditRevision(stat: fs.Stats, bytes: Buffer): string {
  return editIdentity(stat) + createHash('sha256').update(bytes).digest('hex');
}

function readPrefix(fd: number, limit: number): Buffer {
  const bytes = Buffer.allocUnsafe(limit);
  let size = 0;
  while (size < bytes.length) {
    const count = fs.readSync(fd, bytes, size, bytes.length - size, size);
    if (!count) break;
    size += count;
  }
  return bytes.subarray(0, size);
}

function startsWithUtf8Bom(bytes: Buffer): boolean {
  return bytes.subarray(0, UTF8_BOM.length).equals(UTF8_BOM);
}

export function readTextEditBom(absPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    return startsWithUtf8Bom(readPrefix(fd, UTF8_BOM.length));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error(FILE_EDIT_CONFLICT);
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function stableTextRevision(absPath: string, fd: number, before: fs.Stats, bytes: Buffer): string {
  const revision = textEditRevision(before, bytes);
  const stamp = fileSnapshotSignature(before);
  const after = fs.statSync(absPath, { throwIfNoEntry: false });
  if (bytes.length !== before.size || fileSnapshotSignature(fs.fstatSync(fd)) !== stamp
      || !after || fileSnapshotSignature(after) !== stamp) {
    throw new Error(FILE_EDIT_CONFLICT);
  }
  return revision;
}

/** Read the exact bytes that back an editor and issue their revision together. */
export function readEditableText(absPath: string, maxBytes: number, stripBom = true) {
  const fd = fs.openSync(absPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw new Error('not_found');
    const bytes = maxBytes === Infinity ? fs.readFileSync(fd) : readPrefix(fd, Math.min(maxBytes + 1, before.size + 1));
    if (bytes.length > maxBytes || before.size > maxBytes) throw new Error(TEXT_EDIT_TOO_LARGE);
    let text = bytes.toString('utf8');
    if (stripBom && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { text, size: bytes.length, editRevision: stableTextRevision(absPath, fd, before, bytes) };
  } finally { fs.closeSync(fd); }
}

/** Check the same opened file that will be modified, or the Library target
 * immediately before publishing an atomic replacement. */
export function matchesTextEditRevision(
  absPath: string,
  expected: string,
  maxBytes: number,
  { openedFd, utf8Bom }: { openedFd?: number; utf8Bom?: boolean } = {},
): boolean {
  let fd = openedFd;
  try {
    fd ??= fs.openSync(absPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes || !expected.startsWith(editIdentity(before))) return false;
    const bytes = readPrefix(fd, before.size + 1);
    if (utf8Bom !== undefined && startsWithUtf8Bom(bytes) !== utf8Bom) return false;
    return stableTextRevision(absPath, fd, before, bytes) === expected;
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.message === FILE_EDIT_CONFLICT) return false;
    throw error;
  } finally {
    if (openedFd === undefined && fd !== undefined) fs.closeSync(fd);
  }
}

/** Read a bounded prefix without splitting UTF-8 code points. Callers own path
 * authorization. Partial results must never be offered as editable originals. */
export function readTextPreview(absPath: string, includeRevision = false): { text: string; truncated: boolean; editRevision?: string } {
  const fd = fs.openSync(absPath, 'r');
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw new Error('not a file');
    const bytes = readPrefix(fd, Math.min(TEXT_PREVIEW_BYTES, before.size) + 1);
    const truncated = before.size > TEXT_PREVIEW_BYTES || bytes.length > TEXT_PREVIEW_BYTES;
    const actual = bytes.subarray(0, TEXT_PREVIEW_BYTES);
    const decoder = new StringDecoder('utf8');
    let text = decoder.write(actual);
    if (!truncated) text += decoder.end();
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return includeRevision && !truncated
      ? { text, truncated, editRevision: stableTextRevision(absPath, fd, before, actual) }
      : { text, truncated };
  } finally { fs.closeSync(fd); }
}
