import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { BrowserWindow as ElectronBrowserWindow, Session } from 'electron';

import { isPathAllowed } from '../../util/path-sandbox';
import { hardenedWebPreferences } from '../../util/window-security';
import { runOfficeCli } from './office_engine';
import { hardenOfficeHtml, OFFICE_RENDER_ASSET_HOSTS } from './office_html_security';
import { PPTX_TEXT_COLLISION_SCRIPT, unassessedTextCollision, type TextCollisionAudit } from './pptx_text_collision';

const OFFICE_RENDER_TIMEOUT_MS = 60_000;
const DEFAULT_SCREENSHOT_WIDTH = 1600;
const DEFAULT_SCREENSHOT_HEIGHT = 1200;
const MAX_SCREENSHOT_DIMENSION = 1920;
const TRUSTED_RENDER_HOSTS = new Set(OFFICE_RENDER_ASSET_HOSTS);

type ElectronRuntime = {
  BrowserWindow?: new (options: Record<string, unknown>) => ElectronBrowserWindow;
  session?: {
    fromPartition(partition: string): Session;
  };
};

export interface OfficePageRendererDeps {
  loadElectron?: () => Promise<ElectronRuntime>;
  onTextCollisionAudit?: (audit: TextCollisionAudit) => void;
  /** Internal region evidence mode. Full Word pagination, no early-page shortcut.
   * No responsive HTML coordinates may be used with this fixed raster. */
  regionLayout?: {
    onLayout: (layout: { page: number; pageCount: number; width: number; height: number }) => void;
    onText?: (spans: OfficeRegionTextSpan[]) => void;
  };
}

export interface OfficeRegionTextSpan { text: string; x: number; y: number; width: number; height: number }

class OfficePageRenderError extends Error {
  readonly code?: string;
  readonly exitCode?: number;

  constructor(message: string, details: { code?: string; exitCode?: number }) {
    super(details.code ? `${details.code}: ${message}` : message);
    this.code = details.code;
    this.exitCode = details.exitCode;
  }
}

const READY_SCRIPT = `(async () => {
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  const images = Array.from(document.images || []);
  await Promise.all(images.map((img) => img.complete ? Promise.resolve() : new Promise((resolve) => {
    img.addEventListener('load', resolve, { once: true });
    img.addEventListener('error', resolve, { once: true });
  })));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return true;
})()`;

// The pinned Word preview skips pagination only for a page-1 screenshot.
// Use its normal paginator after fonts settle so page 1 and later pages share
// the same content partition. The hook schedules one synchronous pagination
// pass; the following timer waits for that pass before measuring/capturing.
const WORD_FIRST_PAGE_SCRIPT = `(async () => {
  const pages = window._requestedPages;
  if (typeof window._wordPaginate !== 'function'
    || !Array.isArray(pages) || pages.length !== 1 || pages[0] !== 1) return;
  window._wordPaginate();
  await new Promise((resolve) => setTimeout(resolve, 0));
})()`;

// The pinned Word paginator sets this title only after its unfiltered,
// synchronous screenshot layout finishes. A DOM count alone can be partial.
const WORD_PAGE_COUNT_SCRIPT = `(() => {
  if (!window._wpSync || window._requestedPages?.length || typeof window._wordPaginate !== 'function') return null;
  const count = document.querySelectorAll('.page').length;
  const ready = 'PAGES:' + count;
  return document.title === ready || document.title.startsWith(ready + '|MAP:') ? count : null;
})()`;

// XLSX HTML contains every worksheet and defaults to the first, even when
// OfficeCLI receives --page. Select its zero-based sheet identity explicitly;
// missing or hidden selections must not silently capture another worksheet.
function worksheetSelectionScript(page: string): string {
  return `(() => {
    const index = Number(${JSON.stringify(page)}) - 1;
    if (!Number.isSafeInteger(index) || index < 0) return false;
    const sheets = Array.from(document.querySelectorAll('.sheet-content'));
    const matches = sheets.filter(sheet => sheet.getAttribute('data-sheet') === String(index));
    if (matches.length !== 1) return false;
    const target = matches[0];
    sheets.forEach(sheet => sheet.classList.toggle('active', sheet === target));
    document.querySelectorAll('.sheet-tab').forEach(tab => {
      tab.classList.toggle('active', tab.getAttribute('data-sheet') === String(index));
    });
    window.scrollTo(0, 0);
    return sheets.every(sheet => (sheet.offsetParent !== null) === (sheet === target));
  })()`;
}

const CONTENT_SIZE_SCRIPT = `(() => {
  const visible = (element) => element && element.offsetParent !== null;
  const slide = Array.from(document.querySelectorAll('.slide')).find(visible);
  const page = Array.from(document.querySelectorAll('.page')).find(visible);
  const target = slide || page;
  if (!target && !Array.from(document.querySelectorAll('.sheet-content')).some(visible)) {
    return { missingPage: true };
  }
  if (!target) return { width: 1600, height: 1200 };
  return {
    width: Math.max(1, Math.ceil(target.offsetWidth || 0)),
    height: Math.max(1, Math.ceil(target.offsetHeight || 0)),
  };
})()`;

function wordRegionLayoutScript(page: number): string {
  return `(async () => {
    // orkas-word-region-layout:v1
    if (typeof window._wordPaginate !== 'function') return { missingPage: true };
    window._requestedPages = null;
    // The generated viewer already paginated at load. A second pass mutates
    // inline auto-spacing and no longer matches the document the user selected.
    await new Promise(resolve => setTimeout(resolve, 0));
    const pages = Array.from(document.querySelectorAll('.page'));
    if (!pages.length || pages.length > 250) return { missingPage: true };
    // OfficeCLI adds overflow pages in document order without data-page.
    // Its original first-page attribute cannot identify generated pages.
    const target = pages[${page} - 1];
    if (!target) return { missingPage: true };
    // Keep the document's shared font/style nodes and page-selector context.
    // Removing sibling pages can discard embedded fonts or change :nth-child
    // layout, so the resulting raster no longer matches the original viewer.
    for (const child of document.body.children) {
      if (child !== target && !child.contains(target)) child.style.visibility = 'hidden';
    }
    for (const sibling of pages) if (sibling !== target) sibling.style.visibility = 'hidden';
    target.style.visibility = 'visible';
    target.style.position = 'fixed';
    target.style.left = '0'; target.style.top = '0';
    document.body.style.display = 'block';
    for (const node of [document.documentElement, document.body]) {
      node.style.margin = '0'; node.style.padding = '0';
    }
    target.style.margin = '0';
    target.style.display = 'block';
    target.style.boxShadow = 'none';
    const rect = target.getBoundingClientRect();
    const width = Math.ceil(rect.width), height = Math.ceil(rect.height);
    if (rect.left !== 0 || rect.top !== 0 || width < 1 || height < 1 || width > 1920 || height > 1920) return { missingPage: true };
    // Retain the fractional CSS page height: rounding it to raster pixels
    // moves bottom-anchored footers. Only the capture dimensions are rounded.
    target.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    window.scrollTo(0, 0);
    return { page: ${page}, pageCount: pages.length, width, height };
  })()`;
}

function officeRegionLayoutScript(page: number, spreadsheet: boolean): string {
  return `(() => {
    const sheets = Array.from(document.querySelectorAll('.sheet-content'));
    const pages = ${spreadsheet} ? sheets.map(s => s.querySelector('table')) : Array.from(document.querySelectorAll('.main > .slide-container .slide'));
    if (!pages.length || pages.length > 250 || pages.some(p => !p)) return {missingPage:true};
    const target = pages[${page}-1];
    if (!target || target.offsetParent === null) return {missingPage:true};
    if (${spreadsheet}) {
      const sheet=sheets[${page}-1];
      // Grid evidence cannot silently erase a floating chart/picture that may
      // cover those cells. Reject any visible content outside the grid branch.
      for(let parent=target.parentElement;parent&&sheet.contains(parent);parent=parent.parentElement) {
        if(Array.from(parent.children).some(child=>child!==target&&!child.contains(target)&&child.offsetParent!==null))
          return {missingPage:true};
      }
    }
    const width = Math.ceil(target.offsetWidth), height = Math.ceil(target.offsetHeight);
    if (width < 1 || height < 1 || width > 1920 || height > 1920) return {missingPage:true};
    for (const element of document.body.querySelectorAll('*')) {
      if (element !== target && !element.contains(target) && !target.contains(element)) element.style.visibility='hidden';
    }
    for (let parent=target.parentElement;parent;parent=parent.parentElement) {
      parent.style.transform='none'; parent.style.overflow='visible';
    }
    target.style.setProperty('transform','none','important');
    target.style.position='fixed'; target.style.left='0'; target.style.top='0'; target.style.margin='0';
    target.style.width=width+'px'; target.style.height=height+'px';
    target.style.boxShadow='none'; target.style.visibility='visible';
    target.querySelectorAll('th').forEach(e=>e.style.position='static');
    document.documentElement.style.overflow='hidden'; document.body.style.overflow='hidden';
    window.scrollTo(0,0);
    return {page:${page},pageCount:pages.length,width,height};
  })()`;
}

function wordRegionTextScript(width: number, height: number, page: number, kind = 'word'): string {
  return `(() => {
    const kind=${JSON.stringify(kind)};
    const target = kind==='word' ? document.querySelectorAll('.page')[${page} - 1]
      : kind==='spreadsheet' ? document.querySelectorAll('.sheet-content')[${page}-1]?.querySelector('table')
      : document.querySelectorAll('.main > .slide-container .slide')[${page}-1];
    if (!target) return null;
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    const spans = [];
    let node, visited = 0, characters = 0;
    while ((node = walker.nextNode())) {
      if (++visited > 20000) return null;
      if (!node.parentElement || node.parentElement.closest('script,style')) continue;
      if (kind==='spreadsheet' && node.parentElement.closest('th,.sr-only')) continue;
      const text = node.textContent || '';
      if ((characters += text.length) > 100000) return null;
      // Token ranges are a conservative extraction boundary, not a guess about
      // document meaning. A multiline token keeps its whole bounding rectangle.
      const tokens = text.matchAll(/\\S+/gu);
      for (const token of tokens) {
        const range = document.createRange();
        range.setStart(node, token.index);
        range.setEnd(node, token.index + token[0].length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          spans.push({ text: token[0], x: rect.left / ${width}, y: rect.top / ${height},
            width: rect.width / ${width}, height: rect.height / ${height} });
          if (spans.length > 20000) return null;
        }
      }
    }
    return spans;
  })()`;
}

function withTimeout<T>(promise: Promise<T>, code: string, message: string, timeoutMs = OFFICE_RENDER_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new OfficePageRenderError(message, { code })), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new OfficePageRenderError('Office preview render aborted', { code: 'E_OFFICE_ABORTED' });
}

function normalizeContentSize(value: unknown): { width: number; height: number } {
  const candidate = value && typeof value === 'object'
    ? value as { width?: unknown; height?: unknown }
    : {};
  let width = Math.max(1, Number(candidate.width) || DEFAULT_SCREENSHOT_WIDTH);
  let height = Math.max(1, Number(candidate.height) || DEFAULT_SCREENSHOT_HEIGHT);
  const max = Math.max(width, height);
  if (max > MAX_SCREENSHOT_DIMENSION) {
    const scale = MAX_SCREENSHOT_DIMENSION / max;
    width *= scale;
    height *= scale;
  }
  return { width: Math.round(width), height: Math.round(height) };
}

function renderRequestAllowed(raw: string, renderRoot: string): boolean {
  if (/^(?:data|blob|about):/i.test(raw)) return true;
  if (raw.startsWith('file:')) {
    try {
      const requested = fs.realpathSync(fileURLToPath(raw));
      return isPathAllowed(requested, [renderRoot]);
    } catch {
      return false;
    }
  }
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && TRUSTED_RENDER_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function isolateRenderSession(ses: Session, renderRoot: string): void {
  ses.webRequest.onBeforeRequest((details, callback) => callback({
    cancel: !renderRequestAllowed(String(details.url || ''), renderRoot),
  }));
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.on('will-download', (event) => event.preventDefault());
}

async function clearRenderSession(ses: Session): Promise<void> {
  try { ses.webRequest.onBeforeRequest(null); } catch { /* best effort */ }
  try { ses.removeAllListeners('will-download'); } catch { /* best effort */ }
  try { ses.setPermissionCheckHandler(null); } catch { /* best effort */ }
  try { ses.setPermissionRequestHandler(null); } catch { /* best effort */ }
  try { ses.setDevicePermissionHandler(null); } catch { /* best effort */ }
  try { ses.setDisplayMediaRequestHandler(null); } catch { /* best effort */ }
  await Promise.allSettled([ses.clearCache(), ses.clearStorageData()]);
}

/**
 * Render one Office page with Orkas's embedded Electron/Chromium runtime.
 * OfficeCLI only emits trusted-layout HTML here; it never enters its own
 * screenshot backend, so it cannot discover or launch an installed browser.
 */
export function renderOfficePageToPng(
  file: string,
  cwd: string,
  page: string,
  signal?: AbortSignal,
  deps: OfficePageRendererDeps = {},
): Promise<Buffer> {
  return renderOfficePreview({ file, cwd, page }, signal, deps);
}

export function countWordPreviewPages(bytes: Buffer, signal?: AbortSignal): Promise<number> {
  return renderOfficePreview({ bytes }, signal, {});
}

type PagePreview = { file: string; cwd: string; page: string };
type WordPageCount = { bytes: Buffer };

function renderOfficePreview(source: PagePreview, signal: AbortSignal | undefined, deps: OfficePageRendererDeps): Promise<Buffer>;
function renderOfficePreview(source: WordPageCount, signal: AbortSignal | undefined, deps: OfficePageRendererDeps): Promise<number>;
async function renderOfficePreview(
  source: PagePreview | WordPageCount,
  signal: AbortSignal | undefined,
  deps: OfficePageRendererDeps,
): Promise<Buffer | number> {
  assertNotAborted(signal);
  const countOnly = 'bytes' in source;
  const page = countOnly ? undefined : source.page;
  const regionPage = Number(page);
  const extension = countOnly ? '.docx' : path.extname(source.file).toLowerCase();
  const regionKind = extension === '.xlsx' ? 'spreadsheet' : extension === '.pptx' ? 'presentation' : 'word';
  if (deps.regionLayout && (!['.docx', '.xlsx', '.pptx'].includes(extension)
    || !Number.isSafeInteger(regionPage) || regionPage < 1 || regionPage > 250)) {
    throw new OfficePageRenderError('Region preview requires a valid Word page', { code: 'E_OFFICE_RENDER_PAGE_UNAVAILABLE' });
  }
  const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'orkas-office-render-'));
  const htmlPath = path.join(tempDir, 'preview.html');
  let win: ElectronBrowserWindow | null = null;
  let ses: Session | null = null;
  let onAbort: (() => void) | null = null;
  try {
    // A resident opened on the original path can serve stale in-memory bytes.
    // Count an isolated read-only revision without opening or closing that resident.
    const file = countOnly ? path.join(tempDir, 'document.docx') : source.file;
    if (countOnly) await fs.promises.writeFile(file, source.bytes, { mode: 0o600, signal });
    const rendered = await runOfficeCli(
      ['view', file, 'html', '-o', htmlPath, ...(deps.regionLayout || countOnly ? [] : ['--page', page])],
      { cwd: countOnly ? tempDir : source.cwd, timeoutMs: OFFICE_RENDER_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    );
    if (rendered.code !== 0 || !fs.existsSync(htmlPath)) {
      throw new OfficePageRenderError(
        rendered.stderr || rendered.stdout || (rendered.code !== 0
          ? `OfficeCLI exited ${rendered.code}` : 'OfficeCLI did not produce preview HTML'),
        { exitCode: rendered.code },
      );
    }
    assertNotAborted(signal);

    // file: responses cannot carry a CSP header. Install the policy before
    // Chromium parses any generated script, preserving Office layout assets.
    const html = await fs.promises.readFile(htmlPath, 'utf8');
    // Region coordinates must not depend on live font CSS responses. Use the
    // installed font set and inline paginator; keep the existing network-asset
    // policy unchanged for ordinary Office screenshots.
    await fs.promises.writeFile(htmlPath, hardenOfficeHtml(html, !deps.regionLayout));
    assertNotAborted(signal);

    const electron = await (deps.loadElectron?.() ?? import('electron') as Promise<ElectronRuntime>);
    const BrowserWindow = electron.BrowserWindow;
    if (!BrowserWindow || !electron.session) {
      throw new OfficePageRenderError('Electron BrowserWindow is unavailable', { code: 'E_OFFICE_RENDERER_UNAVAILABLE' });
    }

    const partition = `office-render-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    ses = electron.session.fromPartition(partition);
    isolateRenderSession(ses, fs.realpathSync(tempDir));
    win = new BrowserWindow({
      show: false,
      width: DEFAULT_SCREENSHOT_WIDTH,
      height: DEFAULT_SCREENSHOT_HEIGHT,
      useContentSize: true,
      backgroundColor: '#ffffff',
      webPreferences: hardenedWebPreferences({ session: ses, backgroundThrottling: false }),
    });
    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event: { preventDefault(): void }, target: string) => {
      if (target !== `${pathToFileURL(htmlPath).toString()}#screenshot`) event.preventDefault();
    });
    if (signal) {
      onAbort = () => {
        try { win?.destroy(); } catch { /* best effort */ }
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const entryUrl = `${pathToFileURL(htmlPath).toString()}#screenshot`;
    await withTimeout(win.loadURL(entryUrl), 'E_OFFICE_RENDER_LOAD_TIMEOUT', 'preview HTML did not load');
    await withTimeout(
      win.webContents.executeJavaScript(READY_SCRIPT, true),
      'E_OFFICE_RENDER_READY_TIMEOUT', 'fonts or images did not settle',
    );
    assertNotAborted(signal);

    if (countOnly) {
      const count = await withTimeout(win.webContents.executeJavaScript(WORD_PAGE_COUNT_SCRIPT, true),
        'E_OFFICE_RENDER_PAGINATION_TIMEOUT', 'preview pagination did not settle');
      assertNotAborted(signal);
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
        throw new OfficePageRenderError('Complete Word preview pagination was not available', { code: 'E_OFFICE_PAGINATION_UNAVAILABLE' });
      }
      return count;
    }

    await withTimeout(
      win.webContents.executeJavaScript(WORD_FIRST_PAGE_SCRIPT, true),
      'E_OFFICE_RENDER_PAGINATION_TIMEOUT', 'preview pagination did not settle',
    );
    assertNotAborted(signal);

    if (extension === '.xlsx') {
      const selected = await withTimeout(
        win.webContents.executeJavaScript(worksheetSelectionScript(page), true),
        'E_OFFICE_RENDER_SELECTION_TIMEOUT', 'worksheet selection did not settle',
      );
      assertNotAborted(signal);
      if (selected !== true) {
        throw new OfficePageRenderError(`worksheet ${page} has no unique visible selection.`, { code: 'E_OFFICE_RENDER_PAGE_UNAVAILABLE' });
      }
    }

    const layout = deps.regionLayout
      ? await withTimeout(win.webContents.executeJavaScript(regionKind === 'word'
        ? wordRegionLayoutScript(regionPage) : officeRegionLayoutScript(regionPage, regionKind === 'spreadsheet'), true),
        'E_OFFICE_RENDER_PAGINATION_TIMEOUT', 'region pagination did not settle')
      : await win.webContents.executeJavaScript(CONTENT_SIZE_SCRIPT, true);
    if (layout?.missingPage || (deps.regionLayout && (!layout
      || layout.page !== regionPage || !Number.isSafeInteger(layout.pageCount) || layout.pageCount < regionPage || layout.pageCount > 250
      || ![layout.width, layout.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1920)))) {
      throw new OfficePageRenderError(`page ${page} has no visible Office page or worksheet.`, { code: 'E_OFFICE_RENDER_PAGE_UNAVAILABLE' });
    }
    const size = normalizeContentSize(layout);
    win.setContentSize(size.width, size.height, false);
    await withTimeout(
      win.webContents.executeJavaScript(READY_SCRIPT, true),
      'E_OFFICE_RENDER_RESIZE_TIMEOUT', 'resized preview did not settle',
    );
    assertNotAborted(signal);

    let regionText: OfficeRegionTextSpan[] | undefined;
    if (deps.regionLayout?.onText) {
      const spans = await withTimeout(win.webContents.executeJavaScript(wordRegionTextScript(size.width, size.height, regionPage, regionKind), true),
        'E_OFFICE_RENDER_TEXT_TIMEOUT', 'region text collection did not settle');
      if (!Array.isArray(spans) || spans.length > 20_000 || spans.some(span => !span || typeof span.text !== 'string'
        || ![span.x, span.y, span.width, span.height].every(Number.isFinite) || span.width <= 0 || span.height <= 0)) {
        throw new OfficePageRenderError('Region text could not be collected reliably', { code: 'E_OFFICE_RENDER_TEXT_UNAVAILABLE' });
      }
      regionText = spans;
    }

    if (deps.onTextCollisionAudit) {
      let audit = unassessedTextCollision('collection_failed');
      try {
        const collected = await withTimeout(
          win.webContents.executeJavaScript(PPTX_TEXT_COLLISION_SCRIPT, true),
          'E_OFFICE_TEXT_AUDIT_TIMEOUT', 'text layout collection timed out',
          2_000,
        );
        if (collected && ['checked', 'partial', 'not_assessed'].includes(collected.status)) audit = collected;
      } catch { /* Preserve the image and report incomplete diagnostic coverage. */ }
      assertNotAborted(signal);
      deps.onTextCollisionAudit(audit);
    }

    const image = await withTimeout(
      win.webContents.capturePage({ x: 0, y: 0, width: size.width, height: size.height }),
      'E_OFFICE_RENDER_CAPTURE_TIMEOUT', 'preview screenshot timed out',
    );
    // capturePage uses the display's backing scale on Retina Macs. Normalize
    // back to the requested CSS-pixel dimensions so a 1280x720 slide does not
    // unexpectedly become a 2560x1440 payload (and exceed multimodal limits).
    const capturedSize = image.getSize();
    const normalizedImage = capturedSize.width === size.width && capturedSize.height === size.height
      ? image
      : image.resize({ width: size.width, height: size.height, quality: 'best' });
    const png = normalizedImage.toPNG();
    if (!png.length) throw new OfficePageRenderError('preview screenshot was empty', { code: 'E_OFFICE_RENDER_EMPTY' });
    deps.regionLayout?.onLayout({ page: regionPage, pageCount: layout.pageCount, width: size.width, height: size.height });
    if (regionText) deps.regionLayout?.onText?.(regionText);
    return png;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { win?.destroy(); } catch { /* best effort */ }
    if (ses) await clearRenderSession(ses);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
