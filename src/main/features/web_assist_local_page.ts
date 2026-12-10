/** Local HTML pages in the task browser. The user opens one from its preview;
 * the page is served from its own origin, `orkas-page://<grant>/<path>`, that
 * reaches only the page's folder. The browser session serves this scheme; no
 * other session can load it, and a website cannot guess a grant. The page runs
 * under the file preview's sandbox. Policy: core-agent-tool-contract-policy.md,
 * "Local pages in the task browser (2026-11-30)". */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { serveFileRange } from '../util/http-range';
import { LOCAL_PAGE_SCHEME } from '../util/local-page-scheme';
import { isFolderTooBroadToShare, isPathAllowed } from '../util/path-sandbox';
import { webContentCsp } from '../util/web-content-policy';
import { HTML_PREVIEW_SANDBOX_FLAGS } from '../util/window-security';
import { localMediaMimeFor, localPreviewAssetMimeFor } from './chat_attachments';

const MAX_GRANTS = 64;
const TOKEN = /^[0-9a-f]{32}$/;
const PAGE_EXTS = new Set(['.html', '.htm']);
// What the file preview serves for a page: documents, its web assets, and media.
const ASSET_EXTS = new Set(['.css', '.js', '.mjs', '.json', '.woff', '.woff2', '.ttf', '.otf']);
const SERVED_EXTS = new Set([
  ...PAGE_EXTS, '.pdf', ...ASSET_EXTS,
  '.png', '.jpg', '.jpeg', '.jpe', '.jfif', '.gif', '.webp', '.apng', '.avif', '.bmp', '.ico', '.svg',
  '.mp4', '.webm', '.mov', '.m4v', '.ogv', '.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.weba',
]);

interface LocalPageGrant {
  userId: string;
  /** Real path of the page's folder. */
  root: string;
  /** Set when the folder is too broad to share: only this real file is served. */
  file?: string;
}

/** Insertion order is recency: the least recently opened grant is evicted. */
const grants = new Map<string, LocalPageGrant>();

export type LocalPageGrantResult =
  | { ok: true; url: string; path: string }
  | { ok: false; code: 'bad_input' | 'not_found'; error: string };

function urlFor(token: string, root: string, file: string): string {
  const rel = path.relative(root, file).split(path.sep).map(encodeURIComponent).join('/');
  return `${LOCAL_PAGE_SCHEME}://${token}/${rel}`;
}

/** Let the task browser show the HTML page at `absPath` (the user's choice). */
export function grantLocalPage(userId: string, absPath: unknown): LocalPageGrantResult {
  if (typeof absPath !== 'string' || !absPath || !path.isAbsolute(absPath) || absPath.includes('\0')) {
    return { ok: false, code: 'bad_input', error: 'Open an HTML file by its absolute path.' };
  }
  if (!PAGE_EXTS.has(path.extname(absPath).toLowerCase())) {
    return { ok: false, code: 'bad_input', error: 'Only HTML pages open in the browser.' };
  }
  let file: string;
  try {
    file = fs.realpathSync(absPath);
    if (!fs.statSync(file).isFile()) throw new Error('not a file');
  } catch {
    return { ok: false, code: 'not_found', error: 'The page file was not found.' };
  }
  if (!PAGE_EXTS.has(path.extname(file).toLowerCase())) {
    return { ok: false, code: 'bad_input', error: 'Only HTML pages open in the browser.' };
  }
  const root = path.dirname(file);
  // A page saved directly in the home folder gets only itself, as its preview does.
  const only = isFolderTooBroadToShare(root) ? file : undefined;
  let token = [...grants.entries()].find(([, grant]) => grant.userId === userId && grant.root === root
    && grant.file === only)?.[0];
  if (token) grants.delete(token);
  else token = randomBytes(16).toString('hex');
  grants.set(token, { userId, root, ...(only ? { file: only } : {}) });
  while (grants.size > MAX_GRANTS) grants.delete(grants.keys().next().value!);
  return { ok: true, url: urlFor(token, root, file), path: file };
}

interface ParsedPage { token: string; grant: LocalPageGrant; target: string }

function parse(raw: unknown): ParsedPage | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== `${LOCAL_PAGE_SCHEME}:` || url.username || url.password || url.port) return null;
  const token = url.hostname;
  const grant = TOKEN.test(token) ? grants.get(token) : undefined;
  if (!grant) return null;
  let segments: string[];
  try { segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { return null; }
  if (segments.some(segment => segment.includes('\0'))) return null;
  const target = path.resolve(grant.root, ...segments);
  const rel = path.relative(grant.root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (grant.file && target !== grant.file) return null;
  return { token, grant, target };
}

/** The local file a live page address names, or null. Lexical: no disk access. */
export function localPageFilePath(raw: unknown): string | null {
  return parse(raw)?.target ?? null;
}

/** A live page address, normalized, or null. */
export function localPageUrl(raw: unknown): string | null {
  return parse(raw) ? new URL(raw as string).href : null;
}

/** The address of `absPath` within the same grant as `currentUrl`, so the
 * address bar can move between pages of one folder; null outside it. */
export function localPageUrlInGrant(currentUrl: unknown, absPath: unknown): string | null {
  const current = parse(currentUrl);
  if (!current || typeof absPath !== 'string' || !path.isAbsolute(absPath) || absPath.includes('\0')) return null;
  const target = path.resolve(absPath);
  const rel = path.relative(current.grant.root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (current.grant.file && target !== current.grant.file) return null;
  return urlFor(current.token, current.grant.root, target);
}

/** Account switch: the previous account's pages stop resolving. */
export function forgetLocalPages(userId?: string): void {
  for (const [token, grant] of grants) if (userId === undefined || grant.userId === userId) grants.delete(token);
}

function refuse(status: number): Response {
  return new Response(null, { status, headers: { 'X-Content-Type-Options': 'nosniff' } });
}

/** The `orkas-page` handler of one account's browser session. Containment is
 * checked before existence, so a page cannot probe outside its folder; hidden
 * entries (`.git`, `.env*`, …) below the folder are never served. */
export function serveLocalPage(userId: string, request: Request): Response {
  const page = parse(request.url);
  if (!page || page.grant.userId !== userId) return refuse(404);
  if (request.method !== 'GET') return refuse(405);
  const ext = path.extname(page.target).toLowerCase();
  if (!SERVED_EXTS.has(ext)) return refuse(403);
  let real: string;
  let stat: fs.Stats;
  try {
    real = fs.realpathSync(page.target);
    stat = fs.statSync(real);
  } catch {
    return refuse(404);
  }
  if (!stat.isFile()) return refuse(404);
  if (page.grant.file ? real !== page.grant.file : !isPathAllowed(real, [page.grant.root], { rootsResolved: true })) {
    return refuse(403);
  }
  const rel = path.relative(page.grant.root, real);
  if (!page.grant.file && rel.split(path.sep).some(segment => segment.startsWith('.'))) return refuse(403);
  if (!SERVED_EXTS.has(path.extname(real).toLowerCase())) return refuse(403);
  const type = ASSET_EXTS.has(ext) ? localPreviewAssetMimeFor(real) : localMediaMimeFor(real);
  const served = serveFileRange(request, real, type, stat.size, stat.mtimeMs);
  const headers = new Headers(served.headers);
  // The page and its documents keep the file preview's sandbox: an opaque
  // origin without cookies, storage or Orkas access. Local loads are limited
  // to this grant's origin; Web resources load as in the preview.
  if (PAGE_EXTS.has(ext) || ext === '.svg') {
    headers.set('Content-Security-Policy',
      `${webContentCsp(`${LOCAL_PAGE_SCHEME}://${page.token}`)}; sandbox ${HTML_PREVIEW_SANDBOX_FLAGS}`);
  }
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(served.body, { status: served.status, statusText: served.statusText, headers });
}
