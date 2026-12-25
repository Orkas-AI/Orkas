import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { historyProcessEntries } from '../chat-history-records';
import { chatSearchTextParts, makeSnippet, type ChatSnippet } from './snippet';

const MAX_TEXT_BYTES = 64 * 1024 * 1024;
const MAX_STORED_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 1024 * 1024;
const CHUNK_CHARS = 128 * 1024;
type Chunk = [offset: number, bytes: number, filter?: string];
const FILTER_BYTES = 1024;
function gramBit(a: number, b: number): number {
  return (Math.imul(a, 131) ^ Math.imul(b, 2654435761)) & (FILTER_BYTES * 8 - 1);
}
// v3 stores a public process entry once. Its full searchable event may
// wrap the displayed content as JSON, or differ enough to need a literal.
type Entry = [number, string] | [number, string, string] | [number, string, string, string, boolean];
function packEntry(index: number, content: string, full: string): Entry {
  if (full === content) return [index, content];
  const label = '[process ' + index + '] ';
  if (content.startsWith(label)) {
    const body = content.slice(label.length);
    for (const quoted of [true, false]) {
      const part = quoted ? JSON.stringify(body) : body;
      const at = full.indexOf(part);
      if (at >= 0) return [index, content, full.slice(0, at), full.slice(at + part.length), quoted];
    }
  }
  return [index, content, full];
}

function fullText(entry: Entry): string {
  if (entry.length === 2) return entry[1];
  if (entry.length === 3) return entry[2];
  const label = '[process ' + entry[0] + '] ';
  if (!entry[1].startsWith(label)) throw Error('Invalid process prefix');
  const body = entry[1].slice(label.length);
  return entry[2] + (entry[4] ? JSON.stringify(body) : body) + entry[3];
}

function processFilter(batch: Array<string | Entry>): string {
  const bits = Buffer.alloc(FILTER_BYTES);
  for (const value of batch) {
    const text = (typeof value === 'string' ? value : value[1]).toLowerCase();
    for (let i = 0; i < text.length; i++) {
      const a = text.charCodeAt(i), single = gramBit(a, 65536);
      bits[single >>> 3] |= 1 << (single & 7);
      if (i + 1 < text.length) {
        const pair = gramBit(a, text.charCodeAt(i + 1));
        bits[pair >>> 3] |= 1 << (pair & 7);
      }
    }
  }
  return bits.toString('base64');
}
function mayContain(bits: Buffer, term: string): boolean {
  if (!term.length) return true;
  for (let i = 0; i < Math.max(1, term.length - 1); i++) {
    const bit = gramBit(term.charCodeAt(i), term.length === 1 ? 65536 : term.charCodeAt(i + 1));
    if (!(bits[bit >>> 3] & (1 << (bit & 7)))) return false;
  }
  return true;
}
interface Projection {
  version: 2 | 3;
  parts: Chunk[];
  process: Chunk[];
  visible: boolean;
  msg_id?: string;
}

/** Store independently compressed public-text blocks. The source projector can
 * stop after its display window/first full-coverage process match, so decoding
 * one entire execution trail would repeat the original foreground bottleneck. */
export function buildChatProjection(message: any): { text: string; payload?: Buffer } {
  if (!message) return { text: '' };
  const parts = [...chatSearchTextParts(message, false)].filter(Boolean);
  const first = parts.length;
  for (const entry of historyProcessEntries(message)) parts.push(entry.text);
  const text = parts.join('\n');
  // Oversized outputs remain fully indexed and use the source reader.
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) return { text };
  const visible = !message.deleted_at && !message.dispatch && parts.some(part => !!part.trim());
  // Stream the content-only view so it never duplicates an entire trail in memory.
  function* entries(): Generator<[number, string]> {
    for (const { index, text } of historyProcessEntries(message, true)) yield [index, text];
  }
  return { text, payload: encodeProjection(parts, first, entries(), visible, message.id) };
}

function encodeProjection(parts: string[], first: number, entries: Iterable<[number, string]>,
  visible: boolean, id?: string): Buffer | undefined {
  if (first < 0) return undefined;
  const blocks: Buffer[] = [];
  let offset = 0;
  const encode = (values: Iterable<string | Entry>, process = false): Chunk[] => {
    const chunks: Chunk[] = [];
    let batch: Array<string | Entry> = [], chars = 0;
    const flush = () => {
      if (!batch.length) return;
      const encoded = JSON.stringify(batch);
      if (Buffer.byteLength(encoded) > MAX_TEXT_BYTES) throw Error('Projection block too large');
      const block = deflateRawSync(encoded, { level: 1 });
      chunks.push(process && chars > 4096 ? [offset, block.length, processFilter(batch)] : [offset, block.length]); blocks.push(block); offset += block.length;
      if (offset > MAX_STORED_BYTES) throw Error('Projection too large');
      batch = []; chars = 0;
    };
    for (const value of values) {
      const size = typeof value === 'string' ? value.length : value[1].length
        + (value[2]?.length || 0) + (value[3]?.length || 0);
      if (batch.length && chars + size > CHUNK_CHARS) flush();
      batch.push(value); chars += size;
      if (chars >= CHUNK_CHARS || batch.length >= 64) flush();
    }
    flush();
    return chunks;
  };
  try {
    const projection: Projection = {
      version: first < parts.length ? 3 : 2, parts: encode(parts.slice(0, first)),
      process: encode((function* () {
        let i = first;
        for (const [index, content] of entries) yield packEntry(index, content, parts[i++]);
        if (i !== parts.length) throw Error('Mismatched process entries');
      })(), true),
      visible, ...(typeof id === 'string' && id ? { msg_id: id } : {}),
    };
    const header = Buffer.from(JSON.stringify(projection));
    if (header.length > MAX_HEADER_BYTES || 4 + header.length + offset > MAX_STORED_BYTES) return undefined;
    const length = Buffer.alloc(4); length.writeUInt32LE(header.length);
    return Buffer.concat([length, header, ...blocks]);
  } catch { return undefined; }
}

function readHeader(payload: Buffer): Projection | undefined {
  if (payload.length < 4 || payload.length > MAX_STORED_BYTES) return undefined;
  const length = payload.readUInt32LE(0), base = 4 + length;
  if (length > MAX_HEADER_BYTES || base > payload.length) return undefined;
  const value: Projection = JSON.parse(payload.subarray(4, base).toString('utf8'));
  const validChunks = (chunks: unknown): chunks is Chunk[] => Array.isArray(chunks) && chunks.every(chunk =>
    Array.isArray(chunk) && (chunk.length === 2 || (chunk.length === 3 && typeof chunk[2] === 'string' && Buffer.from(chunk[2], 'base64').length === FILTER_BYTES)) && Number.isSafeInteger(chunk[0]) && chunk[0] >= 0
    && Number.isSafeInteger(chunk[1]) && chunk[1] > 0 && base + chunk[0] + chunk[1] <= payload.length);
  if (!value || (value.version !== 2 && value.version !== 3) || typeof value.visible !== 'boolean'
      || !validChunks(value.parts) || !validChunks(value.process)
      || (value.msg_id !== undefined && typeof value.msg_id !== 'string')) return undefined;
  return value;
}

function readBlock(payload: Buffer, [offset, bytes]: Chunk, budget?: { remaining: number }): unknown[] {
  const start = 4 + payload.readUInt32LE(0) + offset;
  const decoded = inflateRawSync(payload.subarray(start, start + bytes), {
    maxOutputLength: budget?.remaining ?? MAX_TEXT_BYTES,
  });
  if (budget) budget.remaining -= decoded.length;
  const block = JSON.parse(decoded.toString('utf8'));
  if (!Array.isArray(block)) throw Error('Invalid projection block');
  return block;
}

function isEntry(item: unknown, version: number): item is Entry {
  return Array.isArray(item) && Number.isSafeInteger(item[0]) && item[0] >= 0 && typeof item[1] === 'string'
    && (item.length === 2 || (version === 3 && typeof item[2] === 'string'
      && (item.length === 3 || (item.length === 5 && typeof item[3] === 'string' && typeof item[4] === 'boolean'))));
}

// Best effort only. Bound the cumulative expansion of a legacy record and
// leave oversized or malformed caches intact for normal source replacement.
export function shrinkChatProjection(payload: Buffer): Buffer | undefined {
  try {
    const value = readHeader(payload);
    if (value?.version !== 2 || !value.process.length || value.parts.length + value.process.length > 128) return;
    const budget = { remaining: 2 * 1024 * 1024 };
    const read = (chunk: Chunk) => readBlock(payload, chunk, budget);
    const parts = value.parts.flatMap(read), entries = value.process.flatMap(read);
    if (!parts.every(item => typeof item === 'string')
        || !entries.every((item): item is [number, string] => isEntry(item, 2))) return;
    const smaller = encodeProjection(parts, parts.length - entries.length, entries, value.visible, value.msg_id);
    return smaller && smaller.length < payload.length ? smaller : undefined;
  } catch { return undefined; }
}

/** Stop reconstructing full events once the display window is known. The
 * remaining process blocks can then use the content-only coverage filter. */
export function projectEncodedChatSnippet(payload: Buffer, tokens: readonly string[]): ChatSnippet | undefined {
  try {
    const value = readHeader(payload);
    if (!value) return;
    const result: ChatSnippet = { snippet: '', visible: value.visible };
    if (value.msg_id) result.msg_id = value.msg_id;
    if (value.process.length) result.has_process = true;
    const terms = [...new Set(tokens)];
    let coverage = 0;
    let needFull = value.version === 3;
    function* processParts(): Generator<string> {
      for (const chunk of value.process) {
        if (!needFull) {
          if (coverage === terms.length) break;
          if (chunk[2]) {
            const bits = Buffer.from(chunk[2], 'base64');
            if (terms.filter(term => mayContain(bits, term)).length <= coverage) continue;
          }
        }
        for (const entry of readBlock(payload, chunk)) {
          if (!isEntry(entry, value.version)) throw Error('Invalid process entry');
          if (coverage < terms.length) {
            const lower = entry[1].toLowerCase();
            const matched = terms.reduce((count, term) => count + Number(lower.includes(term)), 0);
            if (matched > coverage) {
              coverage = matched;
              result.process_index = entry[0];
              result.process_snippet = makeSnippet([entry[1]], tokens);
            }
          }
          if (needFull) yield fullText(entry);
          else if (coverage === terms.length) return;
        }
      }
    }
    const trail = processParts();
    function* parts(): Generator<string> {
      for (const chunk of value.parts) {
        for (const part of readBlock(payload, chunk)) {
          if (typeof part !== 'string') throw Error('Invalid projection part');
          yield part;
        }
      }
      // Do not close the shared iterator on an early snippet return.
      if (needFull) for (let item = trail.next(); !item.done; item = trail.next()) yield item.value;
    }
    result.snippet = makeSnippet(parts(), tokens);
    needFull = false;
    if (coverage < terms.length) trail.next();
    return result;
  } catch { return undefined; }
}
