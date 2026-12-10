/**
 * Internal, path-free document evidence owner. This module is NOT an IPC or
 * permission boundary: callers must authorize each source read and persist
 * immutable evidence through the conversation's existing storage owners.
 * Only cropRegionPage's output belongs in new model input, never a page raster.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import AdmZip from 'adm-zip';
import type { Metadata } from 'sharp';
import { createLogger } from '../../logger';
import { encodeImage, imageMetadata } from '../../util/sharp-runtime';
import { renderOfficePageToPng } from '../office/office_page_renderer';
import { closeOfficeFile } from '../office/office_engine';
import type { RegionSource } from './region-question-state';

export const REGION_DOCUMENT_RENDERER = 'region-raster-v1';
export const REGION_DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;
const MAX_PIXELS = 4_000_000;
const MAX_TEXT = 20_000;
const MAX_PNG_BYTES = 16 * 1024 * 1024;
const RENDER_TIMEOUT_MS = 30_000;
const log = createLogger('region-document');
const wordFailureCodes = new Set(['E_OFFICE_RENDER_LOAD_TIMEOUT', 'E_OFFICE_RENDER_READY_TIMEOUT',
  'E_OFFICE_RENDER_PAGINATION_TIMEOUT', 'E_OFFICE_RENDER_RESIZE_TIMEOUT',
  'E_OFFICE_RENDER_TEXT_TIMEOUT', 'E_OFFICE_RENDER_TEXT_UNAVAILABLE',
  'E_OFFICE_RENDER_CAPTURE_TIMEOUT', 'E_OFFICE_RENDER_EMPTY', 'E_OFFICE_RENDERER_UNAVAILABLE']);
const codes = new Set(['document_limit', 'invalid_page', 'encrypted_document', 'unsupported_document', 'cancelled', 'render_timeout', 'renderer_busy']);
export class RegionDocumentError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'RegionDocumentError'; }
}
export interface RegionRect { x: number; y: number; width: number; height: number }
export interface RegionTextBox extends RegionRect { text: string }
export interface RegionDocumentPage {
  format: RegionSource['format'];
  contentHash: string;
  rendererVersion: string;
  page: number;
  pageCount: number;
  width: number;
  height: number;
  png: Buffer;
  pageHash: string;
  /** Empty does not imply OCR succeeded. No OCR is performed by this owner. */
  text: RegionTextBox[];
  textExtraction: 'pdf_spans' | 'word_spans' | 'office_spans' | 'unavailable';
}
export interface RegionCrop {
  png: Buffer;
  imageHash: string;
  text: string;
  textAvailability: 'available' | 'none_in_region' | 'unavailable';
  width: number;
  height: number;
}
function fail(code: string): never { throw new RegionDocumentError(code); }
export function regionContentHash(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function dimensions(width: number, height: number): boolean {
  return [width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1920) && width * height <= MAX_PIXELS;
}
function selection(rect: RegionRect): boolean {
  return !!rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    && rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0
    && rect.x + rect.width <= 1 && rect.y + rect.height <= 1;
}

// Keep admission bounded. A caller can keep its draft and explicitly retry
// when a renderer slot is occupied.
let activePdfJobs = 0;
let activeWordJobs = 0;

/** Render an immutable copy, never the live source path or an Office resident's
 * unsaved state. The caller must compare this content hash before submission. */
export async function renderRegionWordPage(bytes: Buffer, page: number, signal?: AbortSignal): Promise<RegionDocumentPage> {
  return renderRegionOfficePage(bytes, page, 'docx', signal);
}

export async function renderRegionOfficePage(bytes: Buffer, page: number,
  format: Exclude<RegionSource['format'], 'pdf'>, signal?: AbortSignal): Promise<RegionDocumentPage> {
  if (signal?.aborted) fail('cancelled');
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail('unsupported_document');
  if (bytes.length > REGION_DOCUMENT_MAX_BYTES) fail('document_limit');
  if (!Number.isSafeInteger(page) || page < 1 || page > 250) fail('invalid_page');
  if (activeWordJobs >= 1) fail('renderer_busy');
  const snapshot = Buffer.from(bytes);
  try {
    const zip = new AdmZip(snapshot);
    const entries = zip.getEntries();
    if (entries.length > 5000 || entries.reduce((sum, e) => sum + e.header.size, 0) > 100 * 1024 * 1024) fail('document_limit');
    const mainPart = format.startsWith('doc') ? 'word/document.xml'
      : format.startsWith('xls') ? 'xl/workbook.xml' : 'ppt/presentation.xml';
    if (!zip.getEntry(mainPart) || !zip.getEntry('[Content_Types].xml')
      || entries.some(e => e.header.flags & 1)) fail('unsupported_document');
  } catch (error) {
    if (error instanceof RegionDocumentError) throw error;
    return fail('unsupported_document');
  }
  activeWordJobs++;
  let root: string | undefined;
  let file: string | undefined;
  try {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-word-region-'));
    root = directory;
    // Match the ordinary preview's standard-extension, non-executing copy.
    const extension = format.startsWith('doc') ? 'docx' : format.startsWith('xls') ? 'xlsx' : 'pptx';
    const snapshotFile = path.join(directory, 'source.' + extension);
    file = snapshotFile;
    await fs.writeFile(snapshotFile, snapshot, { mode: 0o600 });
    let layout: { pageCount: number } | undefined;
    let text: RegionTextBox[] | undefined;
    const renderPage = () => renderOfficePageToPng(snapshotFile, directory, String(page), signal, {
      regionLayout: { onLayout: value => { layout = value; }, onText: value => { text = value; } },
    });
    let png: Buffer;
    try {
      png = await renderPage();
    } catch (error) {
      if (signal?.aborted || !(error instanceof Error) || (error as { exitCode?: number }).exitCode !== 3
        || !/\(main pipe busy or unresponsive\)/i.test(error.message)) throw error;
      // Only the read-only view of this temporary copy can be retried.
      await closeOfficeFile(snapshotFile, directory);
      if (signal?.aborted) fail('cancelled');
      log.info('retrying Office region view after resident delivery failure', { format, page });
      png = await renderPage();
    }
    if (signal?.aborted) fail('cancelled');
    if (!layout) fail('invalid_page');
    if (!text) fail('invalid_page');
    const result = await wordRasterRegionPage(snapshot, page, layout.pageCount, png);
    return { ...result, format, text, textExtraction: format.startsWith('doc') ? 'word_spans' : 'office_spans' };
  } catch (error) {
    if (error instanceof RegionDocumentError) throw error;
    const code = (error as { code?: string })?.code;
    if (signal?.aborted || code === 'E_OFFICE_ABORTED') return fail('cancelled');
    if (code === 'E_OFFICE_RENDER_PAGE_UNAVAILABLE') return fail('invalid_page');
    const exitCode = (error as { exitCode?: unknown })?.exitCode;
    log.warn('Word region rendering failed', {
      error_code: typeof code === 'string' && wordFailureCodes.has(code) ? code : 'word_render_failed',
      exit_code: typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? exitCode : null,
    });
    return fail('unsupported_document');
  } finally {
    try { if (file && root) await closeOfficeFile(file, root); }
    finally {
      // Windows can retain an Office source handle briefly after close. Retry
      // only this owned temporary cleanup, never the question or model work.
      try { if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
      finally { activeWordJobs--; }
    }
  }
}

export async function renderRegionPdfPage(bytes: Buffer, page: number, signal?: AbortSignal): Promise<RegionDocumentPage> {
  if (signal?.aborted) fail('cancelled');
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail('unsupported_document');
  if (bytes.length > REGION_DOCUMENT_MAX_BYTES) fail('document_limit');
  if (!Number.isSafeInteger(page) || page < 1 || page > 250) fail('invalid_page');
  if (bytes.subarray(0, 1024).indexOf('%PDF-') < 0) fail('unsupported_document');
  if (activePdfJobs >= 2) fail('renderer_busy');
  activePdfJobs++;
  let worker: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const contentHash = regionContentHash(bytes);
    // Skia's native addon can crash during worker-thread DLL unload on Windows.
    // A separate process keeps that native failure outside the desktop host.
    const environment: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete environment.NODE_OPTIONS;
    delete environment.NODE_PATH;
    try {
      worker = fork(path.join(__dirname, 'region-pdf-worker.js'), [], {
        execPath: process.execPath, execArgv: ['--max-old-space-size=256', '--max-semi-space-size=32'],
        env: environment, serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    } catch { return fail('unsupported_document'); }
    closed = new Promise(resolve => worker!.once('close', () => resolve()));
    // Capture bounded parser diagnostics without exposing document-authored text.
    // Any diagnostic marks this render unusable instead of silently accepting
    // a repaired/partial rendering as faithful region evidence.
    let diagnosticBytes = 0;
    const pending = new Promise<any>((resolve, reject) => {
      let settled = false;
      let receipt: any;
      const settle = (error?: RegionDocumentError, value?: unknown) => {
        if (settled) return;
        settled = true;
        if (error) reject(error); else resolve(value);
      };
      for (const stream of [worker!.stdout, worker!.stderr]) {
        stream?.on('data', (chunk: Buffer) => {
          diagnosticBytes += chunk.length;
          settle(new RegionDocumentError('unsupported_document'));
          worker?.kill();
        });
      }
      worker!.once('message', value => {
        if (value && typeof value === 'object' && 'ok' in value && value.ok === true) receipt = value;
        else {
          const code = value && typeof value === 'object' && 'code' in value && typeof value.code === 'string' && codes.has(value.code)
            ? value.code : 'unsupported_document';
          settle(new RegionDocumentError(code));
        }
      });
      worker!.once('error', () => settle(new RegionDocumentError('unsupported_document')));
      // A message and stdout have different delivery channels. Wait for exit,
      // which follows drained stdio, so a late parser warning cannot be missed.
      worker!.once('close', code => {
        if (code === 0 && receipt?.ok && !diagnosticBytes) settle(undefined, receipt);
        else settle(new RegionDocumentError('unsupported_document'));
      });
      timer = setTimeout(() => settle(new RegionDocumentError('render_timeout')), RENDER_TIMEOUT_MS);
      abort = () => settle(new RegionDocumentError('cancelled'));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else worker!.send({ bytes: Buffer.from(bytes), page }, error => {
        if (error) settle(new RegionDocumentError('unsupported_document'));
      });
    });
    const result = await pending;
    const png = Buffer.from(result.png);
    if (!dimensions(result.width, result.height) || !png.length || png.length > MAX_PNG_BYTES
      || !Number.isSafeInteger(result.pageCount) || result.pageCount < page || result.pageCount > 250
      || !Array.isArray(result.text) || result.text.length > 20_000) fail('invalid_page');
    return { format: 'pdf', contentHash, rendererVersion: REGION_DOCUMENT_RENDERER, page,
      pageCount: result.pageCount, width: result.width, height: result.height, png,
      pageHash: regionContentHash(png), text: result.text, textExtraction: 'pdf_spans' };
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill();
    await closed;
    activePdfJobs--;
  }
}

/** Internal bridge for a page raster from the existing hardened Word renderer.
 * Bind the exact source bytes, not a filename or a renderer-provided hash. The
 * normalized coordinates require a proven equivalent original-viewer layout;
 * never apply them to unvalidated responsive reflow. Different fonts/layout
 * fail crop equality.
 */
export async function wordRasterRegionPage(sourceBytes: Buffer, page: number, pageCount: number, png: Buffer): Promise<RegionDocumentPage> {
  if (!Buffer.isBuffer(sourceBytes) || !sourceBytes.length || sourceBytes.length > REGION_DOCUMENT_MAX_BYTES) fail('document_limit');
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(pageCount) || page < 1 || pageCount < page || pageCount > 250) fail('invalid_page');
  if (!Buffer.isBuffer(png) || !png.length || png.length > MAX_PNG_BYTES) fail('invalid_page');
  let metadata: Metadata;
  try { metadata = await imageMetadata(png, { limitInputPixels: MAX_PIXELS }); }
  catch { return fail('invalid_page'); }
  if (metadata.format !== 'png' || !dimensions(metadata.width!, metadata.height!)) fail('invalid_page');
  return { format: 'docx', contentHash: regionContentHash(sourceBytes), rendererVersion: REGION_DOCUMENT_RENDERER,
    page, pageCount, png: Buffer.from(png), pageHash: regionContentHash(png), width: metadata.width!, height: metadata.height!,
    text: [], textExtraction: 'unavailable' };
}

export async function cropRegionPage(page: RegionDocumentPage, rect: RegionRect): Promise<RegionCrop> {
  if (!selection(rect)) fail('invalid_region');
  if (!page || !Buffer.isBuffer(page.png) || !page.png.length || page.png.length > MAX_PNG_BYTES
    || !dimensions(page.width, page.height) || page.pageHash !== regionContentHash(page.png)
    || !Array.isArray(page.text) || page.text.length > 20_000
    || !['pdf_spans', 'word_spans', 'office_spans', 'unavailable'].includes(page.textExtraction)) fail('invalid_page');
  // Round INWARD. Outward rounding would add pixels outside the declared scope.
  const left = Math.ceil(rect.x * page.width);
  const top = Math.ceil(rect.y * page.height);
  const width = Math.floor((rect.x + rect.width) * page.width) - left;
  const height = Math.floor((rect.y + rect.height) * page.height) - top;
  if (width < 2 || height < 2) fail('invalid_region');
  const spans: string[] = [];
  let textLength = 0;
  for (const box of page.text) {
    if (!box || typeof box.text !== 'string' || box.text.length > MAX_TEXT
      || ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) fail('invalid_page');
    // Use the actual inward-rounded crop, not the original fractional bounds.
    if (box.x * page.width >= left && box.y * page.height >= top
      && (box.x + box.width) * page.width <= left + width && (box.y + box.height) * page.height <= top + height) {
      textLength += box.text.length + (spans.length ? 1 : 0);
      if (textLength > MAX_TEXT) fail('region_text_limit');
      spans.push(box.text);
    }
  }
  let png: Buffer;
  try {
    const metadata = await imageMetadata(page.png, { limitInputPixels: MAX_PIXELS });
    if (metadata.format !== 'png' || metadata.width !== page.width || metadata.height !== page.height) fail('invalid_page');
    const crop = await encodeImage(page.png, { limitInputPixels: MAX_PIXELS, extract: { left, top, width, height }, format: 'png' });
    png = crop.data;
  } catch (error) {
    if (error instanceof RegionDocumentError) throw error;
    return fail('invalid_page');
  }
  return { png, imageHash: regionContentHash(png), text: spans.join('\n'), width, height,
    textAvailability: page.textExtraction === 'unavailable' ? 'unavailable' : spans.length ? 'available' : 'none_in_region' };
}

/** A changed Word/PDF layout must never claim the old rectangle is reliable. */
export async function verifyRegionCrop(page: RegionDocumentPage, rect: RegionRect, expectedImageHash: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(expectedImageHash)) return false;
  return (await cropRegionPage(page, rect)).imageHash === expectedImageHash;
}
