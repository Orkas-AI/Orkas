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
import { isFolderTooBroadToShare, isPathAllowed, resolveSandboxRoot } from '../util/path-sandbox';
import { webContentCsp } from '../util/web-content-policy';
import { HTML_PREVIEW_SANDBOX_FLAGS } from '../util/window-security';
import { localMediaMimeFor, localPreviewAssetMimeFor } from './chat_attachments';
import {
  BRIDGE_JS, BRIDGE_RELPATH, isReservedArtifactAsset, resolveArtifactFilePath, SERVED_EXTS as ARTIFACT_EXTS,
} from './chat_artifacts';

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
  /** An artifact grants its public bundle, never general access to its storage folder. */
  artifact?: { cid: string; artifactId: string; requestedRoot: string };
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
  return registerPage({ userId, root, ...(only ? { file: only } : {}) }, file);
}

export function grantArtifactPage(userId: string, cid: string, artifactId: unknown): LocalPageGrantResult {
  if (typeof artifactId !== 'string') return { ok: false, code: 'bad_input', error: 'Invalid artifact.' };
  const entry = resolveArtifactFilePath(userId, cid, artifactId, 'index.html');
  if (!entry.ok) return { ok: false, code: 'not_found', error: 'The artifact was not found.' };
  const requestedRoot = path.dirname(entry.absPath);
  const root = resolveSandboxRoot(requestedRoot);
  return registerPage({ userId, root, artifact: { cid, artifactId, requestedRoot } }, path.join(root, 'index.html'));
}

function registerPage(source: LocalPageGrant, file: string): LocalPageGrantResult {
  let token = [...grants.entries()].find(([, grant]) => grant.userId === source.userId && grant.root === source.root
    && grant.file === source.file && grant.artifact?.cid === source.artifact?.cid
    && grant.artifact?.artifactId === source.artifact?.artifactId)?.[0];
  if (token) grants.delete(token);
  else token = randomBytes(16).toString('hex');
  grants.set(token, source);
  while (grants.size > MAX_GRANTS) grants.delete(grants.keys().next().value!);
  return { ok: true, url: urlFor(token, source.root, file), path: file };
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

/** Keep private storage paths and temporary grants out of the address bar and annotations. */
export function localPageAddress(raw: unknown): string | null {
  const page = parse(raw);
  if (!page) return null;
  const app = page.grant.artifact;
  if (!app) return page.target;
  const rel = path.relative(page.grant.root, page.target).split(path.sep).map(encodeURIComponent).join('/');
  return `chat-app://cid/${encodeURIComponent(app.cid)}/${encodeURIComponent(app.artifactId)}/${rel}`;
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
  const artifact = page.grant.artifact;
  let artifactMime: string | undefined;
  if (artifact) {
    const rel = path.relative(page.grant.root, page.target).split(path.sep).join('/');
    // Only the legacy postMessage helper is virtual. A browser tab has no SDK host or IPC bridge.
    if (rel === BRIDGE_RELPATH) return new Response(BRIDGE_JS, { headers: {
      'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    } });
    if (isReservedArtifactAsset(rel)) return refuse(403);
    const asset = resolveArtifactFilePath(userId, artifact.cid, artifact.artifactId, rel);
    if (!asset.ok || asset.absPath !== path.join(artifact.requestedRoot, rel)) return refuse(404);
    artifactMime = asset.mime;
  }
  const allowedExtensions = artifact ? ARTIFACT_EXTS : SERVED_EXTS;
  const ext = path.extname(page.target).toLowerCase();
  if (!allowedExtensions.has(ext)) return refuse(403);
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
  if (artifact && isReservedArtifactAsset(rel.split(path.sep).join('/'))) return refuse(403);
  if (!page.grant.file && rel.split(path.sep).some(segment => segment.startsWith('.'))) return refuse(403);
  if (!allowedExtensions.has(path.extname(real).toLowerCase())) return refuse(403);
  const type = artifactMime ?? (ASSET_EXTS.has(ext) ? localPreviewAssetMimeFor(real) : localMediaMimeFor(real));
  const served = serveFileRange(request, real, type, stat.size, stat.mtimeMs);
  const headers = new Headers(served.headers);
  if (artifact) headers.set('Cache-Control', 'no-store');
  // The page and its documents keep the file preview's sandbox: an opaque
  // origin without cookies, storage or Orkas access. Local loads are limited
  // to this grant's origin; Web resources load as in the preview.
  if (PAGE_EXTS.has(ext) || ext === '.svg' || ext === '.xml') {
    headers.set('Content-Security-Policy',
      `${webContentCsp(`${LOCAL_PAGE_SCHEME}://${page.token}`)}; sandbox ${HTML_PREVIEW_SANDBOX_FLAGS}`);
  }
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(served.body, { status: served.status, statusText: served.statusText, headers });
}
