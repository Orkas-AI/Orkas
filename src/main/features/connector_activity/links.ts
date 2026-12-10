import { z } from 'zod';

const MAX_URLS = 60;
const MAX_URL_LENGTH = 2048;
const LARK_INLINE_URL = /https?:\/\/[^\s<>"'`，。；、！？（）【】《》]+/giu;
const WEB_RESOURCE = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/[1-9]\d*\/?$/;
const API_RESOURCE = /^\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(pulls|issues)\/([1-9]\d*)\/?$/;

export const activityUrlsSchema = z.array(z.string().max(MAX_URL_LENGTH)).max(MAX_URLS).optional().catch(undefined);

/** Resolve only actual GitHub resource fields to browser URLs. */
export function githubActivityUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try { url = new URL(value); }
  catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.origin === 'https://github.com' && WEB_RESOURCE.test(url.pathname)) {
    return url.origin + url.pathname.replace(/\/$/, '');
  }
  if (url.origin !== 'https://api.github.com') return null;
  const resource = API_RESOURCE.exec(url.pathname);
  if (!resource) return null;
  const kind = resource[2] === 'pulls' ? 'pull' : 'issues';
  return `https://github.com/${resource[1]}/${kind}/${resource[3]}`;
}

export function activitySourceUrls(sourceId: string, values: Iterable<unknown>): string[] {
  const documentDomain = sourceId === 'feishu' ? 'feishu.cn' : sourceId === 'lark' ? 'larksuite.com' : null;
  if (sourceId !== 'github' && sourceId !== 'sharepoint' && !documentDomain) return [];
  const urls = new Set<string>();
  for (const value of values) {
    const url = documentDomain ? larkDocumentUrl(value, documentDomain)
      : sourceId === 'github' ? githubActivityUrl(value) : sharePointActivityUrl(value);
    if (url) urls.add(url);
    if (urls.size >= MAX_URLS) break;
  }
  return [...urls];
}

function larkDocumentUrl(value: unknown, domain: string): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search && !url.hash
      && (url.hostname === domain || url.hostname.endsWith(`.${domain}`))
      && /^\/(?:docx?|docs|wiki)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return url.href;
  } catch { /* Malformed source link. */ }
  return null;
}

export function larkDocumentCandidates(preview: string): string[] {
  const urls: string[] = [];
  for (const match of preview.matchAll(LARK_INLINE_URL)) {
    // The poller bounds previews at 600 characters. A link that runs into
    // that boundary could be missing part of its document ID.
    if (preview.length === 600 && match.index + match[0].length === preview.length) continue;
    urls.push(match[0].replace(/[),.;!?]+$/u, ''));
  }
  return urls;
}

export function larkSourceExcerpt(preview: string): string {
  // Links travel separately after source-specific validation.
  return preview.replace(LARK_INLINE_URL, '[link]').trim();
}

export function sharePointActivityUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname);
    const listItem = /\/DispForm\.aspx$/i.test(path) && /^\?ID=[1-9]\d*$/i.test(url.search);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
      && /^[a-z0-9][a-z0-9-]*\.sharepoint\.com$/.test(url.hostname) && !path.startsWith('/:')
      && (!url.search || listItem) && url.href.length <= MAX_URL_LENGTH) return url.href;
  } catch { /* Malformed provider metadata. */ }
  return null;
}
