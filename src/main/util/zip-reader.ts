import type AdmZip from 'adm-zip';
import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';

export const MAX_ZIP_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 500;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const inflate = promisify(inflateRaw);

type ZipReadErrorCode = 'E_ZIP_LIMIT' | 'E_ZIP_INVALID' | 'E_ZIP_UNSUPPORTED'
  | 'E_ZIP_ENCRYPTED' | 'E_ZIP_UNSAFE' | 'E_ZIP_ENTRY_NOT_FOUND';

export class ZipReadError extends Error {
  constructor(readonly code: ZipReadErrorCode, message: string) {
    super(message);
  }
}

type ZipReadResult =
  | { kind: 'directory'; entries: { name: string; size: number; compressedSize: number }[] }
  | { kind: 'entry'; name: string; data: Buffer };

export function checkZipSize(size: number): void {
  if (size > MAX_ZIP_BYTES) {
    throw new ZipReadError('E_ZIP_LIMIT', 'ZIP exceeds 8 MiB. Use a smaller ZIP or supply the required files separately.');
  }
}

function invalid(): never {
  throw new ZipReadError('E_ZIP_INVALID', 'Invalid or damaged ZIP. Use a fresh ZIP with unique file names.');
}

function unsupported(): never {
  throw new ZipReadError('E_ZIP_UNSUPPORTED', 'Use a single standard ZIP with UTF-8 names and stored or deflated entries.');
}

function unsafe(): never {
  throw new ZipReadError('E_ZIP_UNSAFE', 'Use regular files with unique relative paths and no links in the ZIP.');
}

function fileName(entry: AdmZip.IZipEntry): string {
  const raw = entry.rawEntryName;
  let name: string;
  try {
    name = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    // Legacy Chinese Windows archives may omit the UTF-8 flag and use GBK.
    if (entry.header.flags & 0x800) unsupported();
    try { name = new TextDecoder('gb18030', { fatal: true }).decode(raw); }
    catch { unsupported(); }
  }
  name = name.replace(/\\/g, '/');
  if (entry.isDirectory) name = name.slice(0, -1);
  if (/[:\x00-\x1f]/.test(name) || name.split('/').some(p => !p || p === '.' || p === '..')) unsafe();
  return name;
}

function directory(bytes: Buffer): AdmZip.IZipEntry[] {
  const Zip = require('adm-zip') as typeof import('adm-zip');
  // Use opaque keys for the library's lookup table. This avoids materializing
  // every implicit parent folder before validation, even for deeply nested paths.
  const options = {
    readEntries: false,
    decoder: {
      encode: (key: string) => Buffer.from(key, 'base64url'),
      decode: (raw: Buffer) => {
        if (raw.length > 1024) unsupported();
        return raw.toString('base64url');
      },
    },
  };
  const zip = new Zip(bytes, options);
  const count = zip.getEntryCount();
  if (count > MAX_ENTRIES) {
    throw new ZipReadError('E_ZIP_LIMIT', 'ZIP exceeds 500 entries. Split it into smaller archives.');
  }

  // Reject split archives and truncated/inconsistent directory records, even if
  // the library could still enumerate a subset of the files.
  let end = bytes.length - 22;
  const min = Math.max(0, end - 0xffff);
  while (end >= min && (bytes.readUInt32LE(end) !== 0x06054b50
    || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)) end--;
  if (end < min) invalid();
  if (bytes.readUInt32LE(end + 4) || bytes.readUInt16LE(end + 10) !== count) unsupported();
  const start = bytes.readUInt32LE(end + 16);
  if (start + bytes.readUInt32LE(end + 12) !== end) invalid();
  const entries = zip.getEntries();
  let cursor = start;
  let total = 0;
  for (const entry of entries) {
    const h = entry.header;
    const offset = h.offset;
    cursor += 46 + h.fileNameLength + h.extraLength + h.commentLength;
    if (cursor > end || offset + 30 > start) invalid();
    const flags = bytes.readUInt16LE(offset + 6);
    if ((h.flags | flags) & 0x41 || h.method === 99) {
      throw new ZipReadError('E_ZIP_ENCRYPTED', 'This ZIP is encrypted. Supply an unencrypted copy or the relevant files.');
    }
    if (h.diskNumStart || (h.method !== 0 && h.method !== 8)) unsupported();
    const type = (h.attr >>> 16) & 0xf000;
    if (type && type !== (entry.isDirectory ? 0x4000 : 0x8000)) unsafe();
    const nameEnd = offset + 30 + bytes.readUInt16LE(offset + 26);
    if (bytes.readUInt32LE(offset) !== 0x04034b50 || bytes.readUInt16LE(offset + 8) !== h.method
      || nameEnd + bytes.readUInt16LE(offset + 28) + h.compressedSize > start
      || !bytes.subarray(offset + 30, nameEnd).equals(entry.rawEntryName)) invalid();
    total += h.size;
    if (total > MAX_EXPANDED_BYTES) {
      throw new ZipReadError('E_ZIP_LIMIT', 'ZIP exceeds 64 MiB expanded. Split it into smaller archives.');
    }
  }
  if (cursor !== end) invalid();
  return entries;
}

/** Read only authorized bytes. Member names are lookup keys, never filesystem paths. */
export async function readZip(bytes: Buffer, entry?: string): Promise<ZipReadResult> {
  checkZipSize(bytes.length);
  try {
    const names = new Set<string>();
    const files = new Map<string, AdmZip.IZipEntry>();
    for (const item of directory(bytes)) {
      const name = fileName(item);
      const key = name.normalize('NFC');
      if (names.has(key)) unsafe();
      names.add(key);
      if (!item.isDirectory) files.set(name, item);
    }
    if (entry === undefined) {
      return {
        kind: 'directory',
        entries: Array.from(files, ([name, { header }]) => ({
          name, size: header.size, compressedSize: header.compressedSize,
        })),
      };
    }
    const selected = files.get(entry);
    if (!selected) {
      throw new ZipReadError('E_ZIP_ENTRY_NOT_FOUND', 'List the ZIP without archive_entry and use an exact file path from that list.');
    }
    const { method, size, crc, flags, offset, compressedSize } = selected.header;
    if (size > MAX_ZIP_BYTES) {
      throw new ZipReadError('E_ZIP_LIMIT', 'The selected file expands beyond 8 MiB. Supply it separately.');
    }
    // Streaming writers set bit 3 and defer these local values to a descriptor.
    if (!(flags & 8) && (bytes.readUInt32LE(offset + 14) !== crc
      || bytes.readUInt32LE(offset + 18) !== compressedSize || bytes.readUInt32LE(offset + 22) !== size)) invalid();
    const compressed = selected.getCompressedData();
    const data = method === 0 ? Buffer.from(compressed) : await inflate(compressed, { maxOutputLength: Math.max(size, 1) });
    if (data.length !== size || crc32(data) !== crc) invalid();
    return { kind: 'entry', name: entry, data };
  } catch (error) {
    if (error instanceof ZipReadError) throw error;
    invalid();
  }
}
