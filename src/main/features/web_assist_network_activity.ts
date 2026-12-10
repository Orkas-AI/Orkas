/** In-flight HTTP(S) requests per task-browser page, for "has the page gone
 *  still" decisions. Fed by the session's existing webRequest listeners
 *  (Electron keeps one listener per event, so this module owns none): the
 *  start from web_assist's onBeforeRequest, the end from the page-error
 *  module's onCompleted/onErrorOccurred. Read-only; it never changes,
 *  blocks or delays a request, and keeps no URL, header or body. */

interface PageActivity { inflight: Set<number>; lastAt: number }

const pages = new Map<number, PageActivity>();
/** Bounds for pages that never report an end (a destroyed page, a stream). */
const MAX_TRACKED_PAGES = 200;
const MAX_INFLIGHT_PER_PAGE = 1_000;

function tracked(details: { webContentsId?: number; url?: string; resourceType?: string }): boolean {
  return Number.isSafeInteger(details.webContentsId)
    && /^https?:/i.test(String(details.url || ''))
    // A WebSocket stays open by design; it is not a pending page update.
    && details.resourceType !== 'webSocket';
}

function prune(now: number): void {
  if (pages.size <= MAX_TRACKED_PAGES) return;
  for (const [id, page] of pages) {
    if (!page.inflight.size && now - page.lastAt > 60_000) pages.delete(id);
    if (pages.size <= MAX_TRACKED_PAGES) return;
  }
}

export function noteWebAssistRequestStart(details: { id?: number; webContentsId?: number; url?: string; resourceType?: string }, now = Date.now()): void {
  if (!tracked(details) || !Number.isSafeInteger(details.id)) return;
  let page = pages.get(details.webContentsId!);
  if (!page) { page = { inflight: new Set(), lastAt: now }; pages.set(details.webContentsId!, page); prune(now); }
  if (page.inflight.size < MAX_INFLIGHT_PER_PAGE) page.inflight.add(details.id!);
  page.lastAt = now;
}

export function noteWebAssistRequestEnd(details: { id?: number; webContentsId?: number; url?: string; resourceType?: string }, now = Date.now()): void {
  if (!tracked(details)) return;
  const page = pages.get(details.webContentsId!);
  if (!page) return;
  if (Number.isSafeInteger(details.id)) page.inflight.delete(details.id!);
  page.lastAt = now;
}

/** Requests still open and the last start/end time; a page never seen is quiet. */
export function webAssistNetworkActivity(webContentsId: number): { inflight: number; lastAt: number } {
  const page = pages.get(webContentsId);
  return { inflight: page?.inflight.size ?? 0, lastAt: page?.lastAt ?? 0 };
}

export function forgetWebAssistNetworkActivity(webContentsId: number): void {
  pages.delete(webContentsId);
}
