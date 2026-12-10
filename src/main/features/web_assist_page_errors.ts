/** Page errors for task browser callers: console errors and failed requests.
 *
 * Read-only and bounded. Only the page's own site is kept, so third-party ad
 * and tracker failures do not reach the caller. Entries are page data and are
 * returned under the observation's existing untrusted-content provenance. No
 * JavaScript evaluation, request/response bodies, headers or timings. */
import { isIP } from 'node:net';
import { get as registrableDomain } from 'psl';
import type { Session, WebContents } from 'electron';
import { displayBrowserUrl } from './web_assist_url';
import { noteWebAssistRequestEnd } from './web_assist_network_activity';

export const PAGE_ERROR_BUFFER = 20;
export const PAGE_ERRORS_PER_OBSERVE = 5;
export const PAGE_ERROR_TEXT = 300;

/** Request types whose failure can break what the page shows or does. */
const REQUEST_TYPES = new Set(['mainFrame', 'subFrame', 'stylesheet', 'script', 'image', 'font', 'xhr', 'media']);
/** Navigation cancels and client blocks are not page failures. */
const IGNORED_NET_ERRORS = new Set(['net::ERR_ABORTED', 'net::ERR_BLOCKED_BY_CLIENT']);
export type PageErrorEntry =
  | { type: 'console'; message: string; source?: string; count?: number }
  | { type: 'request'; status: number | string; method: string; url: string; resource: string; count?: number };

interface Stored { key: string; seq: number; count: number; entry: PageErrorEntry }
interface TabErrors { entries: Stored[]; seq: number; reported: number }

const tabs = new WeakMap<WebContents, TabErrors>();
const tabsById = new Map<number, WebContents>();
const sessions = new WeakSet<Session>();

function bounded(text: unknown): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > PAGE_ERROR_TEXT ? `${value.slice(0, PAGE_ERROR_TEXT - 1)}…` : value;
}

function safeUrl(raw: string): string {
  try { return bounded(displayBrowserUrl(raw)); } catch { return ''; }
}

function hostOf(raw: string): string {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname.replace(/^\[|\]$/g, '').toLowerCase() : '';
  } catch { return ''; }
}

function siteOf(host: string): string {
  if (!host || isIP(host)) return host;
  return registrableDomain(host) || host;
}

/** Same site, ignoring scheme and port: a local app calling its API on another
 * port is the same site. */
export function sameWebAssistSite(pageUrl: string, otherUrl: string): boolean {
  const page = hostOf(pageUrl), other = hostOf(otherUrl);
  return !!page && !!other && siteOf(page) === siteOf(other);
}

function record(contents: WebContents, key: string, entry: PageErrorEntry): void {
  const state = tabs.get(contents);
  if (!state) return;
  state.seq += 1;
  const existing = state.entries.find(item => item.key === key);
  if (existing) {
    existing.count += 1;
    existing.seq = state.seq;
    return;
  }
  state.entries.push({ key, seq: state.seq, count: 1, entry });
  if (state.entries.length > PAGE_ERROR_BUFFER) {
    state.entries.sort((a, b) => a.seq - b.seq);
    state.entries.splice(0, state.entries.length - PAGE_ERROR_BUFFER);
  }
}

/** Collect for one task tab until its contents are destroyed. */
export function attachWebAssistPageErrors(contents: WebContents): void {
  if (tabs.has(contents)) return;
  tabs.set(contents, { entries: [], seq: 0, reported: 0 });
  // No 'destroyed' listener of our own: a task page already carries about ten
  // module teardown listeners, and an eleventh crossed Node's default limit
  // (MaxListenersExceededWarning, 2026-11-28). `tabs` is weak; the id index
  // drops destroyed pages here, so it stays as small as the live tab set.
  for (const [id, known] of tabsById) if (known.isDestroyed()) tabsById.delete(id);
  tabsById.set(contents.id, contents);
  contents.on('console-message', (details) => {
    if (details?.level !== 'error') return;
    const page = contents.getURL();
    const source = String(details.sourceId || '');
    if (source && hostOf(source) && !sameWebAssistSite(page, source)) return;
    const message = bounded(details.message);
    if (!message) return;
    const where = source && hostOf(source) ? `${safeUrl(source)}${details.lineNumber ? `:${details.lineNumber}` : ''}` : '';
    record(contents, `console\0${message}\0${where}`, { type: 'console', message, ...(where ? { source: where } : {}) });
  });
  // A new document starts a new error list; its own load failure is recorded after this.
  contents.on('did-start-navigation', (_event, _url, sameDocument, mainFrame) => {
    if (!mainFrame || sameDocument) return;
    const state = tabs.get(contents);
    if (state) { state.entries = []; state.reported = state.seq; }
  });
}

function recordRequest(details: {
  webContentsId?: number; url: string; method: string; resourceType: string;
}, status: number | string): void {
  if (!details.webContentsId || !REQUEST_TYPES.has(details.resourceType)) return;
  const contents = tabsById.get(details.webContentsId);
  if (!contents || contents.isDestroyed()) return;
  const page = details.resourceType === 'mainFrame' ? details.url : contents.getURL();
  if (!sameWebAssistSite(page, details.url)) return;
  const url = safeUrl(details.url);
  record(contents, `request\0${status}\0${details.method}\0${url}`, {
    type: 'request', status, method: String(details.method || 'GET'), url, resource: details.resourceType,
  });
}

/** One owner per session: Electron keeps one listener per webRequest event.
 * Read-only listeners; they never change, block or delay a request. They also
 * end the in-flight count that web_assist_network_activity keeps. */
export function configureWebAssistPageErrorRequests(ses: Session): void {
  if (sessions.has(ses)) return;
  sessions.add(ses);
  const filter = { urls: ['http://*/*', 'https://*/*'] };
  ses.webRequest.onErrorOccurred(filter, (details) => {
    noteWebAssistRequestEnd(details);
    if (IGNORED_NET_ERRORS.has(details.error)) return;
    recordRequest(details, String(details.error || '').replace(/^net::/, '') || 'failed');
  });
  // A completed request also carries `error` ("net::OK"); only its status counts.
  ses.webRequest.onCompleted(filter, (details) => {
    noteWebAssistRequestEnd(details);
    if (!(Number(details.statusCode) >= 400)) return;
    recordRequest(details, Number(details.statusCode));
  });
}

/** Entries new since this page's previous observe, newest first. */
export function takeWebAssistPageErrors(contents: WebContents | undefined): { page_errors?: PageErrorEntry[]; page_errors_more?: number } {
  const state = contents ? tabs.get(contents) : undefined;
  if (!state) return {};
  const fresh = state.entries.filter(item => item.seq > state.reported).sort((a, b) => b.seq - a.seq);
  state.reported = state.seq;
  if (!fresh.length) return {};
  const shown = fresh.slice(0, PAGE_ERRORS_PER_OBSERVE).map(item => (item.count > 1 ? { ...item.entry, count: item.count } : item.entry));
  return { page_errors: shown, ...(fresh.length > shown.length ? { page_errors_more: fresh.length - shown.length } : {}) };
}
