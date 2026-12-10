/** Optional assertion on a browser-observed download in ordinary preview.
 * No file is saved and no remote or local-file URL is dereferenced. */
export const HTML_PREVIEW_DOWNLOAD_TEXT_BYTES = 16 * 1024;
export const HTML_PREVIEW_DOWNLOAD_URL_CHARS = 64 * 1024;
export const HTML_PREVIEW_DOWNLOAD_VALUE_LIMIT = 1000;

export interface HtmlPreviewDownloadCheck {
  filename: string;
  mime_type?: string;
  text_contains?: string;
}

export interface HtmlPreviewDownloadCheckEvidence {
  status: 'passed' | 'failed' | 'incomplete';
  expected: HtmlPreviewDownloadCheck;
  observedCount: number;
  actual?: { filename: string; mimeType: string; totalBytes: number; urlKind: string };
  textMatched?: boolean;
  reason?: string;
}

export function parseHtmlPreviewDownloadCheck(raw: unknown): HtmlPreviewDownloadCheck | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'download_check must be an object';
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !['filename', 'mime_type', 'text_contains'].includes(key)))
    return 'download_check contains an unexpected field';
  for (const key of ['filename', 'mime_type', 'text_contains'] as const) {
    if (key !== 'filename' && value[key] === undefined) continue;
    if (typeof value[key] !== 'string' || !value[key].length || value[key].length > HTML_PREVIEW_DOWNLOAD_VALUE_LIMIT)
      return `download_check.${key} must be a non-empty string up to 1000 characters`;
  }
  return {
    filename: value.filename as string,
    ...(value.mime_type === undefined ? {} : { mime_type: value.mime_type as string }),
    ...(value.text_contains === undefined ? {} : { text_contains: value.text_contains as string }),
  };
}

/** The URL comes from the browser's canceled download receipt, not a caller
 * URL. Inline bytes are decoded only under strict size and type limits. */
export async function matchObservedInlineText(
  rawUrl: string, mimeType: string, expected: string,
): Promise<{ matched: boolean; totalBytes: number } | undefined> {
  if (!rawUrl.startsWith('data:') || rawUrl.length > HTML_PREVIEW_DOWNLOAD_URL_CHARS
    || (!mimeType.toLowerCase().startsWith('text/') && mimeType.toLowerCase() !== 'application/json')) return undefined;
  try {
    const response = await fetch(rawUrl, { signal: AbortSignal.timeout(1000) });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > HTML_PREVIEW_DOWNLOAD_TEXT_BYTES) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { matched: text.includes(expected), totalBytes: bytes.length };
  } catch { return undefined; }
}
