import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { downloadBinaryWithProxyPolicy, isPublicRemoteIp, publicHttpsDownloadUrl } from '../../util/proxy-dispatcher';
import { receiveLocalCliDownload } from './local-cli-downloads';
import { WPS365_EXPORT_FORMATS } from './wps365-policy';

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const WPS_STORAGE_DOMAIN = /(?:^|\.)(?:wps\.cn|kdocs\.cn|wps365\.com|wps\.com)$/;

export const WPS365_FILE_TOOLS = new Set(['drive_file_download', 'airpage_export_create', 'airpage_export_get']);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function providerData(raw: unknown): Record<string, unknown> {
  const result = record(raw);
  const content = Array.isArray(result?.content) && result.content.length === 1 ? record(result.content[0]) : undefined;
  let envelope = record(result?.structuredContent);
  try {
    if (!envelope && content?.type === 'text' && typeof content.text === 'string') envelope = record(JSON.parse(content.text));
  } catch {
    // The transport may return a native CLI error instead of an API envelope.
  }
  const data = record(envelope?.data);
  if (envelope?.code !== 0 || !data) throw new Error('WPS did not return a valid file result.');
  return data;
}

function storageUrlAllowed(url: URL): boolean {
  return !!publicHttpsDownloadUrl(url.href) && !url.port && !url.hash && WPS_STORAGE_DOMAIN.test(url.hostname);
}

function localFilename(value: unknown, extension?: string): string {
  const name = typeof value === 'string'
    ? value.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/^\.+|[. ]+$/g, '').trim() : '';
  const suffix = extname(name);
  if (extension && suffix.toLowerCase() !== extension) return `WPS document${extension}`;
  if (!name || !suffix || suffix.length > 20) throw new Error('WPS did not return a usable file name.');
  return name.slice(0, -suffix.length).slice(0, 150) + suffix;
}

function readExportJson(content: string): Buffer {
  if (Buffer.byteLength(content) > MAX_DOWNLOAD_BYTES) throw new Error('The WPS export exceeds the download limit.');
  try {
    JSON.parse(content);
    return Buffer.from(content);
  } catch {
    const decoded = Buffer.from(content, 'base64');
    try {
      if (decoded.toString('base64') !== content) throw new Error();
      JSON.parse(decoded.toString('utf8'));
      return decoded;
    } catch {
      throw new Error('WPS did not return a valid JSON document.');
    }
  }
}

function toolResult(value: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

export function wps365ExportFormat(args: Record<string, unknown>): string {
  const format = args.format ?? 'docx';
  if (typeof format !== 'string' || !WPS365_EXPORT_FORMATS.includes(format)) throw new Error('Choose DOCX, PDF or JSON for WPS export.');
  return format;
}

export async function receiveWps365File(
  userId: string,
  conversationId: string | undefined,
  name: string,
  args: Record<string, unknown>,
  raw: unknown,
  readFileDetails: () => Promise<unknown>,
  assertActive: () => void,
  signal?: AbortSignal,
): Promise<unknown> {
  // Upstream diagnostics can contain signed URLs. Return only a closed failure.
  if (record(raw)?.isError) return { ...toolResult({ error: 'WPS could not prepare the file. Check access and try again.' }), isError: true };
  const data = providerData(raw);
  const drive = name === 'drive_file_download';
  const format = drive ? '' : wps365ExportFormat(args);
  const state = Object.fromEntries(['task_id', 'status', 'version'].flatMap(key =>
    typeof data[key] === 'number' || typeof data[key] === 'string' ? [[key, data[key]]] : []));
  const inlineJson = name === 'airpage_export_create' && format === 'json' && typeof data.content === 'string'
    ? data.content : undefined;
  const url = typeof data.url === 'string' && data.url ? publicHttpsDownloadUrl(data.url) : undefined;
  if (data.url && (!url || !storageUrlAllowed(url))) throw new Error('WPS returned an unsupported download address.');
  if (!url && inlineJson === undefined) {
    if (!drive && (typeof data.task_id === 'string' || typeof data.status === 'string')) {
      return toolResult({ ...state, download_ready: false });
    }
    throw new Error('WPS did not return a download address.');
  }
  return receiveLocalCliDownload(userId, conversationId, async directory => {
    const file = drive ? providerData(await readFileDetails()) : undefined;
    if (typeof file?.size === 'number' && file.size > MAX_DOWNLOAD_BYTES) throw new Error('The WPS file exceeds the download limit.');
    const filename = localFilename(drive ? file?.name : data.file_name, format ? '.' + format : undefined);
    assertActive();
    const deadline = AbortSignal.timeout(10 * 60_000);
    let body: Buffer;
    if (url) {
      try {
        ({ body } = await downloadBinaryWithProxyPolicy(url.href, {
          label: 'WPS document', maxBytes: MAX_DOWNLOAD_BYTES,
          isAllowedDirectAddress: isPublicRemoteIp, validateRedirectUrl: storageUrlAllowed,
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        }));
      } catch {
        assertActive();
        throw new Error('The WPS file could not be downloaded. Request a new download and try again.');
      }
    } else {
      body = readExportJson(inlineJson!);
    }
    const hashes = Array.isArray(data.hashes) ? data.hashes : [];
    const hash = hashes.map(record).find(value => value?.type === 'sha256');
    if (hash && (typeof hash.sum !== 'string' || hash.sum.toLowerCase() !== createHash('sha256').update(body).digest('hex'))) {
      throw new Error('The WPS download did not pass its file integrity check.');
    }
    assertActive();
    const saved = join(directory, filename);
    await writeFile(saved, body, { flag: 'wx', mode: 0o600 });
    return toolResult({ result: { ok: true, data: { ...state, saved_path: saved, size_bytes: body.length,
      ...(format === 'pdf' ? { content_type: 'application/pdf' } : {}),
    } } });
  }, assertActive, format === 'pdf');
}
