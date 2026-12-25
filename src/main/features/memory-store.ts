/**
 * One-entry-per-file memory stores (memory redesign phase 2, 2026-11-26).
 *
 * "About you" and project memory keep one entry per Markdown file. The first
 * line is the summary and details follow. Frontmatter records `updatedAt`
 * so the host can order entries by recency.
 *
 * The host renders the resident index from the first lines, newest first;
 * entries beyond the index budget are folded, never deleted, and stay
 * readable and searchable.
 *
 * Upgrade and older clients: every read imports entries of the old `§` files
 * (USER.md + MEMORY.md, or the project's MEMORY.md) that this store has not
 * seen, named by a hash of their text, so two devices importing the same
 * entry write the same file. A deletion leaves a `<id>.removed` marker so the
 * old file cannot bring the entry back. The old files are never rewritten.
 *
 * Personal and project entries store the current author alongside the edit time.
 */

import { logErrorSummary } from '../util/log-redact';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  userAboutMemoryDir, projectMemoryEntriesDir, userMemoryHistoryDir,
  userProfileFile, userMemoryFile, projectMemoryFile,
} from '../paths';
import { writeTextAtomicSync } from '../storage';
import { createLogger } from '../logger';

const log = createLogger('memory-store');

// ── Limits ────────────────────────────────────────────────────────────────

/** One entry; longer details belong in files the entry points to. */
export const ENTRY_CHAR_LIMIT = 4000;
/** Backstop that keeps listing and search bounded. */
export const STORE_FILE_LIMIT = 1000;
/** Summary shown in the resident index; the full entry is read on demand. */
export const INDEX_LINE_CHARS = 200;
/** Resident index budgets: the previous store limits, now spent on summaries. */
export const USER_INDEX_CHAR_LIMIT = 4000;
export const PROJECT_INDEX_CHAR_LIMIT = 2500;
const LEGACY_AUTHOR_RETENTION_MS = 30 * 24 * 3600 * 1000;
const ENTRY_AUTHORS = ['user', 'commander', 'agent', 'reflection', 'import'] as const;
export type EntryAuthor = typeof ENTRY_AUTHORS[number];

// ── Types ─────────────────────────────────────────────────────────────────

export type StoreRef = { kind: 'user' } | { kind: 'project'; projectId: string };

export interface StoredEntry {
  id: string;
  text: string;
  updatedAt: number;
  author?: EntryAuthor;
}

export interface WriteMeta {
  author: EntryAuthor;
  now?: number;
}

export interface StoreWriteResult {
  ok: boolean;
  error?: string;
  changed?: boolean;
  entry?: StoredEntry;
}

// ── Entry identity and file format ──────────────────────────────────────────

const ID_RE = /^[0-9a-f]{10}$/;

export function entryId(text: string): string {
  return createHash('sha256').update(text.trim(), 'utf8').digest('hex').slice(0, 10);
}

export function isEntryId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function parseAuthor(value: unknown): EntryAuthor | undefined {
  return ENTRY_AUTHORS.find((author) => author === value);
}

function serializeEntry({ text, updatedAt, author }: Omit<StoredEntry, 'id'>): string {
  const provenance = author ? `author: ${author}\n` : '';
  return `---\nupdatedAt: ${new Date(updatedAt).toISOString()}\n${provenance}---\n${text.trim()}\n`;
}

function parseEntry(raw: string): Omit<StoredEntry, 'id'> | null {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    const text = normalized.trim();
    return text ? { text, updatedAt: 0 } : null;
  }
  const end = normalized.indexOf('\n---\n', 3);
  if (end < 0) return null;
  let updatedAt = 0;
  let author: EntryAuthor | undefined;
  for (const line of normalized.slice(4, end).split('\n')) {
    const m = /^updatedAt\s*:\s*(.+)$/.exec(line.trim());
    if (m) {
      const ms = Date.parse(m[1].trim().replace(/^['"]|['"]$/g, ''));
      if (Number.isFinite(ms)) updatedAt = ms;
    }
    if (line.startsWith('author:')) author = parseAuthor(line.slice('author:'.length).trim());
  }
  const text = normalized.slice(end + 5).trim();
  return text ? { text, updatedAt, ...(author ? { author } : {}) } : null;
}

/** First non-empty line, the entry's summary. */
export function entrySummary(text: string): string {
  return text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}

/** Split an old `§`-separated store into entry texts, in file order. */
export function parseSectionFile(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw.split(/\n?§\n?/).map((text) => text.trim()).filter(Boolean);
}

// ── Locations ──────────────────────────────────────────────────────────────

export function storeDir(uid: string, ref: StoreRef): string {
  return ref.kind === 'user' ? userAboutMemoryDir(uid) : projectMemoryEntriesDir(uid, ref.projectId);
}

function legacySources(uid: string, ref: StoreRef): string[] {
  return ref.kind === 'user'
    ? [userProfileFile(uid), userMemoryFile(uid)]
    : [projectMemoryFile(uid, ref.projectId)];
}

function legacyHistoryFile(uid: string, ref: StoreRef): string {
  const key = ref.kind === 'user' ? 'about' : `project-${ref.projectId}`;
  return path.join(userMemoryHistoryDir(uid), `${key}.jsonl`);
}

export function indexCharLimit(ref: StoreRef): number {
  return ref.kind === 'user' ? USER_INDEX_CHAR_LIMIT : PROJECT_INDEX_CHAR_LIMIT;
}

// ── Reading ──────────────────────────────────────────────────────────────────

interface DirSnapshot {
  entries: StoredEntry[];
  removed: Set<string>;
}

const dirCache = new Map<string, { mtimeMs: number; snapshot: DirSnapshot }>();
const legacyCache = new Map<string, { mtimeMs: number; size: number; texts: string[] }>();

function readDir(dir: string, requireComplete = false): DirSnapshot {
  let mtimeMs: number;
  try { mtimeMs = fs.statSync(dir).mtimeMs; }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { entries: [], removed: new Set() };
  }
  const cached = dirCache.get(dir);
  // Atomic writers replace files by rename, which
  // changes the directory's modification time.
  if (!requireComplete && cached && cached.mtimeMs === mtimeMs) return cached.snapshot;
  const entries: StoredEntry[] = [];
  const removed = new Set<string>();
  const names = fs.readdirSync(dir);
  for (const name of names) {
    if (name.endsWith('.removed') && ID_RE.test(name.slice(0, -8))) { removed.add(name.slice(0, -8)); continue; }
    if (!name.endsWith('.md') || !ID_RE.test(name.slice(0, -3))) continue;
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    const parsed = parseEntry(raw);
    if (parsed) entries.push({ id: name.slice(0, -3), ...parsed });
    else if (requireComplete) throw new Error('unreadable memory entry');
  }
  sortNewestFirst(entries);
  const snapshot = { entries, removed };
  dirCache.set(dir, { mtimeMs, snapshot });
  return snapshot;
}

function sortNewestFirst(entries: StoredEntry[]): void {
  entries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

function readLegacyTexts(file: string): string[] {
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const cached = legacyCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.texts;
  const texts = parseSectionFile(fs.readFileSync(file, 'utf8'));
  legacyCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, texts });
  return texts;
}

/** Entries of a one-file-per-entry store, newest first, after importing any
 *  entry of the old files it has not seen. */
export function readStore(uid: string, ref: StoreRef, now = Date.now()): StoredEntry[] {
  importLegacyEntries(uid, ref, now);
  return [...readDir(storeDir(uid, ref)).entries];
}

/** Import old-file entries not yet present or removed. Later entries of the
 *  old files count as more recent, so the initial order follows the files. */
export function importLegacyEntries(uid: string, ref: StoreRef, now = Date.now()): number {
  const dir = storeDir(uid, ref);
  const texts = legacySources(uid, ref).flatMap(readLegacyTexts);
  if (!texts.length) return 0;
  const { entries, removed } = readDir(dir);
  const known = new Set(entries.map((entry) => entry.id));
  const knownTexts = new Set(entries.map((entry) => entry.text));
  const pending: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const id = entryId(text);
    if (known.has(id) || removed.has(id) || knownTexts.has(text) || seen.has(id)) continue;
    seen.add(id);
    pending.push(text);
  }
  if (!pending.length) return 0;
  if (entries.length + pending.length > STORE_FILE_LIMIT) {
    log.warn('memory import skipped: store file limit reached', { pending: pending.length });
    return 0;
  }
  pending.forEach((text, index) => {
    const id = entryId(text);
    const updatedAt = now - (pending.length - index);
    writeEntryFile(uid, ref, id, text, updatedAt, 'import');
  });
  log.info('imported memory entries from the previous format', { count: pending.length, scope: ref.kind });
  return pending.length;
}

// ── Writing ──────────────────────────────────────────────────────────────────

function writeEntryFile(uid: string, ref: StoreRef, id: string, text: string, updatedAt: number, author: EntryAuthor): StoredEntry {
  const dir = storeDir(uid, ref);
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(path.join(dir, `${id}.removed`), { force: true });
  const entry = { id, text, updatedAt, author };
  writeTextAtomicSync(path.join(dir, `${id}.md`), serializeEntry(entry));
  dirCache.delete(dir);
  return entry;
}

function fullStoreError(meta: WriteMeta): StoreWriteResult {
  if (meta.author === 'reflection') return { ok: false, error: 'Memory full. Skip the new entry.' };
  return { ok: false, error: `memory full: memory holds ${STORE_FILE_LIMIT} entries; remove obsolete entries first` };
}

function structuralError(text: string): string | null {
  if (!text) return 'empty content';
  if (text.length > ENTRY_CHAR_LIMIT) {
    return `entry exceeds ${ENTRY_CHAR_LIMIT} characters: split it into separate entries or drop details kept elsewhere`;
  }
  return null;
}

/** Add an entry. Adding text identical to an existing entry is a no-op. */
export function createEntry(uid: string, ref: StoreRef, content: string, meta: WriteMeta): StoreWriteResult {
  const text = content.trim();
  const invalid = structuralError(text);
  if (invalid) return { ok: false, error: invalid };
  const now = meta.now ?? Date.now();
  const entries = readStore(uid, ref, now);
  const duplicate = entries.find((entry) => entry.text === text);
  if (duplicate) return { ok: true, changed: false, entry: duplicate };
  if (entries.length >= STORE_FILE_LIMIT) return fullStoreError(meta);
  let id = entryId(text);
  // A different text with the same short id (or an updated entry that kept
  // its original id) must not be overwritten.
  for (let n = 1; entries.some((entry) => entry.id === id); n++) id = entryId(`${text}\0${n}`);
  return { ok: true, changed: true, entry: writeEntryFile(uid, ref, id, text, now, meta.author) };
}

/** Replace an entry's text, keeping its id. */
export function updateEntry(uid: string, ref: StoreRef, id: string, content: string, meta: WriteMeta): StoreWriteResult {
  const text = content.trim();
  const invalid = structuralError(text);
  if (invalid) return { ok: false, error: invalid };
  const now = meta.now ?? Date.now();
  const entries = readStore(uid, ref, now);
  const current = entries.find((entry) => entry.id === id);
  if (!current) return { ok: false, error: 'memory entry not found' };
  if (current.text === text) return { ok: true, changed: false, entry: current };
  return { ok: true, changed: true, entry: writeEntryFile(uid, ref, id, text, now, meta.author) };
}

/** Delete an entry. A user deletion also removes any snapshots from older versions. */
export function deleteEntry(uid: string, ref: StoreRef, id: string, meta: WriteMeta): StoreWriteResult {
  const now = meta.now ?? Date.now();
  if (meta.author !== 'user') return removeEntryFile(uid, ref, id, now);
  const entry = readStore(uid, ref, now).find(item => item.id === id);
  if (!entry) return { ok: false, error: 'memory entry not found' };
  const result = applyEntryBatch(uid, ref, [{ op: 'remove', id }], { ...meta, now });
  return result.ok ? { ...result, entry } : result;
}

function removeEntryFile(uid: string, ref: StoreRef, id: string, now: number): StoreWriteResult {
  const entries = readStore(uid, ref, now);
  const current = entries.find((entry) => entry.id === id);
  if (!current) return { ok: false, error: 'memory entry not found' };
  const dir = storeDir(uid, ref);
  fs.rmSync(path.join(dir, `${id}.md`), { force: true });
  // The marker keeps an old-format copy of this entry from being imported again.
  writeTextAtomicSync(path.join(dir, `${id}.removed`), '');
  dirCache.delete(dir);

  return { ok: true, changed: true, entry: current };
}

export type BatchStep =
  | { op: 'add'; text: string }
  | { op: 'replace'; id: string; text: string }
  | { op: 'remove'; id: string };

class BatchStepError extends Error {}

function listNames(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** Apply validated edits as one change. If a step fails, roll back the entries
 *  and removal markers the batch wrote. */
export function applyEntryBatch(uid: string, ref: StoreRef, steps: readonly BatchStep[], meta: WriteMeta): StoreWriteResult {
  const now = meta.now ?? Date.now();
  const dir = storeDir(uid, ref);
  const saved = new Map<string, string>();
  let listing: Set<string>;
  try {
    readStore(uid, ref, now); // Finish legacy import before snapshotting the batch.
    listing = new Set(listNames(dir));
    for (const step of steps) {
      if (step.op === 'add') continue;
      const name = `${step.id}.md`;
      if (listing.has(name)) saved.set(name, fs.readFileSync(path.join(dir, name), 'utf8'));
    }
  } catch {
    return { ok: false, error: 'memory snapshot unavailable; batch not started' };
  }
  let changed = false;
  try {
    for (const step of steps) {
      const stepMeta = { ...meta, now };
      const res = step.op === 'add' ? createEntry(uid, ref, step.text, stepMeta)
        : step.op === 'replace' ? updateEntry(uid, ref, step.id, step.text, stepMeta)
        : removeEntryFile(uid, ref, step.id, now);
      if (!res.ok) throw new BatchStepError(res.error ?? 'memory could not be saved');
      changed = changed || !!res.changed;
    }
    if (meta.author === 'user') {
      const removedIds = new Set(steps.flatMap((step) => step.op === 'remove' ? [step.id] : []));
      if (removedIds.size) purgeLegacyHistory(uid, ref, removedIds);
    }
  } catch (err) {
    try {
      for (const name of listNames(dir)) {
        if (listing.has(name) || !(name.endsWith('.md') || name.endsWith('.removed'))) continue;
        fs.rmSync(path.join(dir, name), { force: true });

      }
      for (const name of listing) {
        if (name.endsWith('.removed') && !fs.existsSync(path.join(dir, name))) {
          writeTextAtomicSync(path.join(dir, name), '');

        }
      }
      for (const [name, bytes] of saved) {
        writeTextAtomicSync(path.join(dir, name), bytes);

      }
    } catch (restoreErr) {
      dirCache.delete(dir);
      log.warn('memory batch could not be fully undone', { code: (restoreErr as NodeJS.ErrnoException).code ?? 'unknown' });
      return { ok: false, error: 'memory could not be fully restored; reload before retrying' };
    }
    dirCache.delete(dir);
    if (err instanceof BatchStepError) return { ok: false, error: err.message };
    log.warn('memory batch failed and was undone', { code: (err as NodeJS.ErrnoException).code ?? 'unknown' });
    return { ok: false, error: 'memory could not be saved; no batch changes saved' };
  }
  return { ok: true, changed };
}

// ── Index, read and search ─────────────────────────────────────────────────

export interface IndexView {
  lines: string[];
  /** Entries not listed because the index budget ran out. */
  folded: number;
}

/** Resident index lines, newest first, until `charLimit` is spent. */
export function renderIndex(entries: readonly StoredEntry[], charLimit: number): IndexView {
  const lines: string[] = [];
  let used = 0;
  let index = 0;
  for (; index < entries.length; index++) {
    const entry = entries[index];
    const summary = entrySummary(entry.text);
    const shown = summary.length > INDEX_LINE_CHARS ? `${summary.slice(0, INDEX_LINE_CHARS)}…` : summary;
    const more = shown !== entry.text.trim() ? ' (+)' : '';
    const line = `- [${entry.id}] ${shown}${more}`;
    if (lines.length && used + line.length + 1 > charLimit) break;
    lines.push(line);
    used += line.length + 1;
  }
  return { lines, folded: entries.length - index };
}

export interface SearchHit {
  id: string;
  summary: string;
  snippet: string;
}

interface SearchPage {
  hits: SearchHit[];
  totalMatched: number;
}

/** Keyword search (requester-confirmed 2026-11-27). An entry matching any
 *  term is a candidate; it scores the rarity of the terms it contains, so a
 *  word few entries hold outweighs one most entries share. Models write
 *  several keywords, some absent from the entry; requiring every term found
 *  nothing then. Ties keep the input order (newest first). Case-insensitive
 *  substring matching, no stemming or vectors. Keywords are separated by
 *  whitespace, list punctuation or full-width quotes and brackets; ASCII
 *  quotes and brackets and sentence marks around a keyword are not part of
 *  it. Punctuation inside one ("v2.8.0", "2026-11-10", "don't") stays. */
const TERM_SEPARATORS = /[\s,，、;；|/“”‘’「」『』《》（）【】]+/u;
const TERM_EDGES = /^["'([]+|["')\]?？!！。.:：]+$/gu;
const MAX_SEGMENT_QUERY_CHARS = 1024;
const MAX_SEGMENT_TERMS = 24;

/** Local word segmentation for a query with no ordinary keyword matches.
 * Keep dates, versions, identifiers and other structured literals intact;
 * never widen a query into arbitrary one-letter matches. */
function segmentedTerms(terms: readonly string[], queryLength: number): string[] {
  if (queryLength > MAX_SEGMENT_QUERY_CHARS || typeof Intl.Segmenter !== 'function') return [];
  const segmenter = new Intl.Segmenter('und', { granularity: 'word' });
  const result = new Set<string>();
  for (const term of terms) {
    if (!/^[\p{L}\p{M}]+$/u.test(term)) continue;
    for (const { segment, isWordLike } of segmenter.segment(term)) {
      if (!isWordLike || segment === term || (segment.match(/\p{L}/gu)?.length ?? 0) < 2) continue;
      result.add(segment);
      if (result.size >= MAX_SEGMENT_TERMS) return [...result];
    }
  }
  return [...result];
}

export function searchEntries(entries: readonly StoredEntry[], query: string, limit = 10): SearchPage {
  const terms = [...new Set(query.toLowerCase().split(TERM_SEPARATORS)
    .map((term) => term.replace(TERM_EDGES, '')).filter(Boolean))];
  if (!terms.length || !entries.length) return { hits: [], totalMatched: 0 };
  const lowered = entries.map((entry) => entry.text.toLowerCase());
  const exact = rankSearchEntries(entries, lowered, terms, limit);
  if (exact.totalMatched) return exact;
  const fallback = segmentedTerms(terms, query.length);
  return fallback.length ? rankSearchEntries(entries, lowered, fallback, limit) : exact;
}

function rankSearchEntries(entries: readonly StoredEntry[], lowered: readonly string[], terms: readonly string[], limit: number): SearchPage {
  const weight = new Map(terms.map((term) => {
    const df = lowered.filter((text) => text.includes(term)).length;
    return [term, df ? Math.log(1 + entries.length / df) : 0] as const;
  }));
  // Already-proven absent terms cannot affect ranking; skip the second scan
  // for them, particularly for a long segmented query against a large store.
  const matchingTerms = terms.filter(term => weight.get(term)! > 0);
  if (!matchingTerms.length) return { hits: [], totalMatched: 0 };
  const scored: Array<{ index: number; score: number; anchor: string }> = [];
  lowered.forEach((text, index) => {
    const matched = matchingTerms.filter((term) => text.includes(term));
    if (!matched.length) return;
    const anchor = matched.reduce((best, term) => (weight.get(term)! > weight.get(best)! ? term : best));
    scored.push({ index, score: matched.reduce((sum, term) => sum + weight.get(term)!, 0), anchor });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const hits = scored.slice(0, Math.max(0, limit)).map(({ index, anchor }) => {
    const entry = entries[index];
    const at = lowered[index].indexOf(anchor);
    const start = Math.max(0, at - 60);
    const end = Math.min(entry.text.length, at + anchor.length + 60);
    return {
      id: entry.id,
      summary: entrySummary(entry.text).slice(0, INDEX_LINE_CHARS),
      snippet: `${start > 0 ? '…' : ''}${entry.text.slice(start, end).replace(/\s+/g, ' ')}${end < entry.text.length ? '…' : ''}`,
    };
  });
  return { hits, totalMatched: scored.length };
}

// Read existing journals for author labels on pre-upgrade entries, and honor
// user deletion of those entries. New writes do not create snapshots.
function readLegacyHistory(uid: string, ref: StoreRef): { id: string; at: number; author?: unknown; line: string }[] {
  let raw: string;
  try { raw = fs.readFileSync(legacyHistoryFile(uid, ref), 'utf8'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return raw.split('\n').flatMap((line) => {
    try {
      const record = JSON.parse(line);
      return isEntryId(record?.id) && Number.isFinite(record.at)
        ? [{ id: record.id, at: record.at, author: record.author, line }] : [];
    } catch { return []; } // Skip torn records.
  });
}

export function withLegacyEntryAuthors<T extends StoredEntry>(uid: string, ref: StoreRef, entries: T[], now = Date.now()): T[] {
  const missing = new Map(entries.filter((entry) => !entry.author && now - entry.updatedAt <= LEGACY_AUTHOR_RETENTION_MS)
    .map((entry) => [entry.id, entry.updatedAt]));
  if (!missing.size) return entries;
  const authors = new Map<string, EntryAuthor>();
  try {
    for (const record of readLegacyHistory(uid, ref)) {
      const author = parseAuthor(record.author);
      if (author && missing.get(record.id) === record.at) authors.set(record.id, author);
    }
  } catch (err) {
    log.warn('legacy memory provenance unavailable', { error: logErrorSummary(err, { closed: true }) });
    return entries;
  }
  return entries.map((entry) => {
    const author = authors.get(entry.id);
    return author ? { ...entry, author } : entry;
  });
}

function purgeLegacyHistory(uid: string, ref: StoreRef, ids: ReadonlySet<string>): void {
  const records = readLegacyHistory(uid, ref);
  const kept = records.filter((record) => !ids.has(record.id));
  if (kept.length === records.length) return;
  writeTextAtomicSync(legacyHistoryFile(uid, ref), kept.map((record) => record.line + '\n').join(''));
}

/** Test seam: forget caches between isolated workspaces. */
export function _resetMemoryStoreCachesForTests(): void {
  dirCache.clear();
  legacyCache.clear();
}
