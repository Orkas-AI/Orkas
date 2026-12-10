/** Task browser history for the user's address suggestions and Settings.
 *
 * Machine-local (`userWebAssistHistoryFile`), never cloud-synced, and never
 * logged beyond counts: visited pages are private. Bounded to the newest
 * MAX_ENTRIES within MAX_AGE_MS, with writes coalesced. Requester-delegated
 * design (browser review item 12, 2026-11-28). */
import * as fs from 'node:fs';
import { userWebAssistHistoryFile } from '../paths';
import { readJsonSync, writeJsonSync } from '../storage';
import { safeExternalHttpUrl } from '../util/window-security';
import { createLogger } from '../logger';

const log = createLogger('web-assist-history');

export const MAX_HISTORY_ENTRIES = 1000;
export const MAX_HISTORY_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const SAVE_DELAY_MS = 1000;
const TITLE_LIMIT = 200;

export interface WebAssistVisit { id: string; url: string; title: string; at: number }

// Settings cursors only live for the lifetime of the app. The sequence keeps
// their position stable when visible visits are deleted or new ones arrive.
interface StoredVisit extends WebAssistVisit { sequence: number }
interface Store { entries: StoredVisit[]; nextSequence: number; timer?: ReturnType<typeof setTimeout> }
const stores = new Map<string, Store>();

function cleanTitle(value: unknown): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, TITLE_LIMIT);
}

function prune(entries: StoredVisit[], now = Date.now()): StoredVisit[] {
  const recent = entries.filter(entry => now - entry.at <= MAX_HISTORY_AGE_MS);
  return recent.length > MAX_HISTORY_ENTRIES ? recent.slice(recent.length - MAX_HISTORY_ENTRIES) : recent;
}

function store(userId: string, now = Date.now()): Store | undefined {
  let current = stores.get(userId);
  if (!current) {
    // Only a missing file is a new history. Leave unreadable data in place
    // and retry on the next operation instead of caching an empty replacement.
    let raw: { version?: number; entries: unknown[] };
    try {
      raw = readJsonSync(userWebAssistHistoryFile(userId), { strict: true });
      if (!Array.isArray(raw?.entries) || (raw.version !== undefined && raw.version !== 1)) return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      raw = { entries: [] };
    }
    const entries = raw.entries.flatMap((value: any) => {
      const url = safeExternalHttpUrl(value?.url);
      const at = Number(value?.at);
      return url && Number.isFinite(at) ? [{ id: `${at}:${url}`, url, title: cleanTitle(value?.title), at }] : [];
    }).sort((a, b) => a.at - b.at).map((entry, index) => ({ ...entry, sequence: index + 1 }));
    current = { entries, nextSequence: entries.length + 1 };
    stores.set(userId, current);
  }
  const recent = prune(current.entries, now);
  if (recent.length !== current.entries.length) {
    current.entries = recent;
    scheduleSave(userId, current);
  }
  return current;
}

function writeEntries(userId: string, entries: WebAssistVisit[]): void {
  writeJsonSync(userWebAssistHistoryFile(userId), {
    version: 1, entries: entries.map(({ url, title, at }) => ({ url, title, at })),
  });
}

function cancelSave(current: Store): void {
  if (current.timer) clearTimeout(current.timer);
  current.timer = undefined;
}

function scheduleSave(userId: string, current: Store): void {
  cancelSave(current);
  current.timer = setTimeout(() => {
    current.timer = undefined;
    try { writeEntries(userId, current.entries); }
    catch { log.warn('browser history save failed', { entries: current.entries.length }); }
  }, SAVE_DELAY_MS);
}

/** A committed top-level page. A repeat of the newest page refreshes it. */
export function recordWebAssistVisit(userId: string, rawUrl: unknown, title: unknown, now = Date.now()): void {
  const url = safeExternalHttpUrl(rawUrl);
  if (!url) return;
  const current = store(userId, now);
  if (!current) return;
  const last = current.entries[current.entries.length - 1];
  if (last?.url === url) {
    last.at = now; last.id = `${now}:${url}`;
    if (cleanTitle(title)) last.title = cleanTitle(title);
  } else {
    current.entries.push({ id: `${now}:${url}`, url, title: cleanTitle(title), at: now, sequence: current.nextSequence++ });
  }
  current.entries = prune(current.entries, now);
  scheduleSave(userId, current);
}

/** A page's title arrives after it commits; it names the newest visit of that page. */
export function titleWebAssistVisit(userId: string, rawUrl: unknown, title: unknown): void {
  const url = safeExternalHttpUrl(rawUrl);
  const clean = cleanTitle(title);
  if (!url || !clean) return;
  const current = store(userId);
  if (!current) return;
  for (let i = current.entries.length - 1; i >= Math.max(0, current.entries.length - 5); i -= 1) {
    if (current.entries[i].url !== url) continue;
    if (current.entries[i].title !== clean) { current.entries[i].title = clean; scheduleSave(userId, current); }
    return;
  }
}

function matches(entry: WebAssistVisit, terms: string[]): boolean {
  const haystack = `${entry.title}\n${entry.url}`.toLowerCase();
  return terms.every(term => haystack.includes(term));
}

const termsOf = (query: unknown) => String(query ?? '').toLowerCase().split(/\s+/u).filter(Boolean).slice(0, 8);

/** Address-bar suggestions: distinct pages matching every word, newest first. */
export function suggestWebAssistHistory(userId: string, query: unknown, limit = 8): Array<{ url: string; title: string }> {
  const terms = termsOf(query);
  if (!terms.length) return [];
  const seen = new Set<string>();
  const out: Array<{ url: string; title: string }> = [];
  const entries = store(userId)?.entries;
  if (!entries) return [];
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const entry = entries[i];
    if (seen.has(entry.url) || !matches(entry, terms)) continue;
    seen.add(entry.url);
    out.push({ url: entry.url, title: entry.title });
  }
  return out;
}

/** Settings list: newest first, optionally filtered, with an exclusive cursor. */
export function listWebAssistHistory(
  userId: string, query?: unknown, limit = 200, before?: number,
): { entries: WebAssistVisit[]; total: number; nextCursor?: number } {
  const terms = termsOf(query);
  const current = store(userId);
  if (!current) throw new Error('Browser history unavailable');
  const pageSize = Math.max(1, Math.min(500, limit));
  const entries: WebAssistVisit[] = [];
  let total = terms.length ? 0 : current.entries.length;
  let lastSequence = 0;
  let hasMore = false;
  for (let i = current.entries.length - 1; i >= 0; i -= 1) {
    const entry = current.entries[i];
    if (terms.length) {
      if (!matches(entry, terms)) continue;
      total += 1;
    }
    if (before !== undefined && entry.sequence >= before) continue;
    if (entries.length === pageSize) {
      hasMore = true;
      if (!terms.length) break;
      continue;
    }
    const { id, url, title, at, sequence } = entry;
    entries.push({ id, url, title, at });
    lastSequence = sequence;
  }
  return hasMore ? { entries, total, nextCursor: lastSequence } : { entries, total };
}

export function deleteWebAssistHistory(userId: string, ids: unknown): number {
  const wanted = new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').slice(0, 500) : []);
  const current = store(userId);
  if (!current) throw new Error('Browser history unavailable');
  const kept = current.entries.filter(entry => !wanted.has(entry.id));
  const removed = current.entries.length - kept.length;
  if (removed) {
    try { writeEntries(userId, kept); }
    catch { throw new Error('Browser history deletion failed'); }
    cancelSave(current);
    current.entries = kept;
  }
  return removed;
}

export function clearWebAssistHistory(userId: string): void {
  try { fs.rmSync(userWebAssistHistoryFile(userId), { force: true }); }
  catch {
    try { writeEntries(userId, []); }
    catch { throw new Error('Browser history removal failed'); }
  }
  const current = stores.get(userId);
  if (current) {
    cancelSave(current);
    current.entries = [];
  }
}
