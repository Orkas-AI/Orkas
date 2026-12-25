'use strict';
/**
 * PDF engine process for `edit_pdf` and `pdf_render` (model/core-agent/pdf-tools.ts).
 *
 * pdf-lib, pdfjs-dist and the native @napi-rs/canvas parse documents a user or a web page supplied,
 * so they run in a child of the desktop app using Electron's Node. Only document bytes, page
 * images and tool parameters cross; the caller resolves paths, checks access, reads
 * the inputs and writes the result.
 *
 * Messages: `{ id, operation: 'edit' | 'render', options }` answered by `{ id, ok, result }` or
 * `{ id, ok: false, code, message? }`; `{ id, operation: 'cancel' }` stops request `id` (no answer).
 * `message` carries the same parameter and document errors the tools reported before; never paths.
 */

const { fork } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const REQUEST_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 30_000;
const MAX_PAGE_COUNT = 2_000;
const MAX_RENDER_PIXELS = 8 * 1024 * 1024;
const MAX_RENDER_DIMENSION = 4096;
const MAX_TEXT_CHARS = 2_000;
const MAX_MESSAGE_CHARS = 2_000;
const ERROR_CODES = new Set(['E_BAD_INPUT', 'E_PDF_LIMIT', 'E_PDF_EDIT_FAILED', 'E_PDF_RENDER_FAILED', 'E_PDF_CANCELLED']);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

// ---- client (the caller's side) -------------------------------------------------------------

/**
 * One lazily started child, like the image worker client: requests carry ids, a request past its
 * deadline ends the child (failing what it was doing), and an idle child is released.
 *
 * @param {{ workerPath?: string, execPath?: string, execArgv?: string[], env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number, idleMs?: number, spawn?: (file: string, args: string[], options: Record<string, unknown>) => any,
 *   onDiagnostic?: () => void }} [options]
 */
function createPdfClient({ workerPath = __filename, execPath, execArgv = [], env, timeoutMs = REQUEST_TIMEOUT_MS,
  idleMs = IDLE_TIMEOUT_MS, spawn = /** @type {any} */ (fork), onDiagnostic = () => {} } = {}) {
  /** @type {any} */
  let child;
  let sequence = 0;
  let idle;
  let disposed = false;
  const pending = new Map();

  function terminate(error) {
    clearTimeout(idle);
    const previous = child;
    child = undefined;
    if (previous) previous.kill();
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  }

  function scheduleIdle() {
    if (pending.size) return;
    clearTimeout(idle);
    idle = setTimeout(() => terminate(failure('E_PDF_RUNTIME_IDLE', 'PDF engine released.')), idleMs);
    idle.unref();
  }

  function ensureChild() {
    if (disposed) throw failure('E_PDF_RUNTIME_CLOSED', 'PDF processing has stopped.');
    if (child) return child;
    const current = spawn(workerPath, [], {
      ...(execPath ? { execPath } : {}), execArgv, ...(env ? { env } : {}),
      serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    });
    child = current;
    current.unref?.();
    current.channel?.unref?.();
    current.stdout?.unref?.();
    current.stderr?.unref?.();
    let reported = false;
    const output = () => {
      if (child !== current || reported) return;
      reported = true;
      // Font and parser warnings do not fail an operation; the caller learns only that one happened.
      onDiagnostic();
    };
    current.stdout?.on('data', output);
    current.stderr?.on('data', output);
    current.on('error', () => {
      if (child === current) terminate(failure('E_PDF_RUNTIME_START', 'Could not start the PDF engine. Retry the PDF operation.'));
    });
    current.on('exit', () => {
      if (child === current) terminate(failure('E_PDF_RUNTIME_EXIT', 'PDF processing stopped unexpectedly. Retry the PDF operation.'));
    });
    current.on('message', (/** @type {any} */ message) => {
      if (child !== current) return;
      const item = pending.get(message?.id);
      if (!item) return;
      pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.ok === true && validResult(item.operation, message.result)) item.resolve(message.result);
      else if (message.ok === false && ERROR_CODES.has(message.code)) {
        item.reject(failure(message.code, typeof message.message === 'string' && message.message
          ? message.message.slice(0, MAX_MESSAGE_CHARS) : 'The PDF could not be processed.'));
      } else item.reject(failure('E_PDF_RUNTIME_EXIT', 'The PDF engine returned no valid result. Retry the PDF operation.'));
      scheduleIdle();
    });
    return current;
  }

  return {
    /**
     * `signal` aborts waiting and asks the engine to stop that request.
     * @param {'edit' | 'render'} operation
     * @param {unknown} options
     * @param {AbortSignal} [signal]
     * @returns {Promise<any>}
     */
    request(operation, options, signal) {
      let target;
      try { target = ensureChild(); } catch (error) { return Promise.reject(error); }
      clearTimeout(idle);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.has(id)) terminate(failure('E_PDF_RUNTIME_TIMEOUT', 'PDF processing timed out. Try a smaller document or retry.'));
        }, timeoutMs);
        const settle = (fn) => (value) => {
          signal?.removeEventListener('abort', onAbort);
          fn(value);
        };
        const onAbort = () => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          try { target.send({ id, operation: 'cancel' }); } catch { /* the engine is gone */ }
          reject(failure('E_PDF_CANCELLED', 'PDF processing was cancelled.'));
          scheduleIdle();
        };
        pending.set(id, { resolve: settle(resolve), reject: settle(reject), timer, operation });
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          target.send({ id, operation, options }, (error) => {
            if (error && child === target) terminate(failure('E_PDF_RUNTIME_SEND', 'Could not send the PDF for processing. Retry the PDF operation.'));
          });
        } catch {
          terminate(failure('E_PDF_RUNTIME_SEND', 'Could not send the PDF for processing. Retry the PDF operation.'));
        }
      });
    },
    close() {
      disposed = true;
      terminate(failure('E_PDF_RUNTIME_CLOSED', 'PDF processing has stopped.'));
    },
  };
}

function validResult(operation, result) {
  if (!result || typeof result !== 'object') return false;
  if (operation === 'edit') {
    return Buffer.isBuffer(result.pdf) && result.pdf.length > 0 && Number.isSafeInteger(result.pageCount)
      && result.pageCount > 0 && Array.isArray(result.changedPages)
      && result.changedPages.every((page) => Number.isSafeInteger(page) && page > 0)
      && (result.notes === undefined || (Array.isArray(result.notes) && result.notes.every((note) => typeof note === 'string')));
  }
  if (operation === 'render') {
    return Buffer.isBuffer(result.png) && result.png.length > 0 && Number.isSafeInteger(result.width) && result.width > 0
      && Number.isSafeInteger(result.height) && result.height > 0 && Number.isSafeInteger(result.pageCount) && result.pageCount > 0;
  }
  return false;
}

// ---- engine (this process) ------------------------------------------------------------------

function integerArray(raw, label) {
  if (!Array.isArray(raw) || !raw.length) throw new Error(`${label} must be a non-empty integer array`);
  const values = raw.map((value) => Number(value));
  if (values.some((value) => !Number.isInteger(value) || value < 1)) {
    throw new Error(`${label} uses 1-based positive page numbers`);
  }
  return values;
}

function selectedPages(raw, pageCount, allowAll = true) {
  if ((raw === undefined || raw === null) && allowAll) {
    return Array.from({ length: pageCount }, (_unused, index) => index + 1);
  }
  const pages = integerArray(raw, 'pages');
  if (pages.some((page) => page > pageCount)) throw new Error(`pages must be within 1-${pageCount}`);
  return [...new Set(pages)];
}

function requireString(raw, label, max = 16_000) {
  const value = String(raw ?? '').trim();
  if (!value) throw new Error(`${label} is required`);
  if (value.length > max) throw new Error(`${label} exceeds ${max} characters`);
  return value;
}

function finiteNumber(raw, fallback, min, max, label) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${label} must be between ${min} and ${max}`);
  return value;
}

function canvasFontFamily() {
  if (process.platform === 'win32') return '"Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", Arial, sans-serif';
  if (process.platform === 'darwin') return '"PingFang SC", "Hiragino Sans GB", "Helvetica Neue", Arial, sans-serif';
  return '"Noto Sans CJK SC", "Noto Sans SC", "DejaVu Sans", Arial, sans-serif';
}

/** @param {{ text: string, fontSize: number, color: string, backgroundColor?: string }} options */
function renderTextPng({ text, fontSize, color, backgroundColor }) {
  const { createCanvas } = require('@napi-rs/canvas');
  const lines = text.split(/\r?\n/).slice(0, 40);
  const padding = Math.max(4, Math.round(fontSize * 0.25));
  const lineHeight = Math.ceil(fontSize * 1.3);
  const probeContext = createCanvas(8, 8).getContext('2d');
  probeContext.font = `600 ${fontSize}px ${canvasFontFamily()}`;
  const width = Math.max(8, Math.ceil(Math.max(...lines.map((line) => probeContext.measureText(line || ' ').width)) + padding * 2));
  const height = Math.max(8, lineHeight * lines.length + padding * 2);
  if (width > 16_384 || height > 16_384) throw new Error('rendered text overlay is too large');
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  if (backgroundColor) {
    context.fillStyle = backgroundColor;
    context.fillRect(0, 0, width, height);
  }
  context.font = `600 ${fontSize}px ${canvasFontFamily()}`;
  context.fillStyle = color;
  context.textBaseline = 'top';
  lines.forEach((line, index) => context.fillText(line, padding, padding + index * lineHeight));
  return canvas.toBuffer('image/png');
}

async function loadPdf(bytes) {
  const { PDFDocument } = require('pdf-lib');
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  if (document.getPageCount() > MAX_PAGE_COUNT) throw new Error(`PDF exceeds the ${MAX_PAGE_COUNT}-page processing limit`);
  return document;
}

async function copyPages(source, pages) {
  const { PDFDocument } = require('pdf-lib');
  const output = await PDFDocument.create();
  const copied = await output.copyPages(source, pages.map((page) => page - 1));
  copied.forEach((page) => output.addPage(page));
  return output;
}

// pdf-lib embeds the content stream, but the viewer applies CropBox, Rotate and UserUnit
// separately. Map the visible rectangle to a local origin before placing it in a cell.
function pageView(page, index) {
  const { PDFName, PDFNumber } = require('pdf-lib');
  if (page.node.Annots()?.size()) {
    throw failure('E_BAD_INPUT', `Page ${index + 1} has annotations or form widgets that impose_pages cannot preserve`);
  }
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const left = Math.max(media.x, crop.x);
  const bottom = Math.max(media.y, crop.y);
  const right = Math.min(media.x + media.width, crop.x + crop.width);
  const top = Math.min(media.y + media.height, crop.y + crop.height);
  const unit = page.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber() ?? 1;
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  const w = (right - left) * unit;
  const h = (top - bottom) * unit;
  if (!(unit > 0 && w > 0 && h > 0 && Number.isFinite(w + h)) || rotation % 90 !== 0) {
    throw failure('E_BAD_INPUT', `Page ${index + 1} has invalid dimensions or rotation`);
  }
  const sideways = rotation === 90 || rotation === 270;
  return { page, box: { left, bottom, right, top }, unit, rotation,
    width: sideways ? h : w, height: sideways ? w : h };
}

async function imposePages(source, input) {
  const { PDFDocument, degrees } = require('pdf-lib');
  const { page_order: order, columns = 2, rows = 1 } = input;
  const count = source.getPageCount();
  const pages = Array.isArray(order) && order.length <= MAX_PAGE_COUNT ? order.filter(n => n !== 0) : [];
  if (pages.length !== count || new Set(pages).size !== count
      || !pages.every(n => Number.isInteger(n) && n >= 1 && n <= count)) {
    throw failure('E_BAD_INPUT', `page_order must contain each page 1-${count} once, with optional 0 blanks (at most ${MAX_PAGE_COUNT} entries)`);
  }
  if (![columns, rows].every(n => Number.isInteger(n) && n >= 1 && n <= 16)) {
    throw failure('E_BAD_INPUT', 'columns and rows must be integers from 1 to 16');
  }
  const views = source.getPages().map(pageView);
  const automatic = input.width === undefined && input.height === undefined;
  const width = automatic ? columns * Math.max(...views.map(v => v.width)) : input.width;
  const height = automatic ? rows * Math.max(...views.map(v => v.height)) : input.height;
  if (![width, height].every(n => Number.isFinite(n) && n >= 1 && n <= 14400)) {
    throw failure('E_BAD_INPUT', 'Sheet width and height must both be within 1–14400 points');
  }

  // One copier for the whole document keeps shared fonts and images shared.
  // Blank source pages can have no Contents stream, which embedPages cannot embed.
  const output = await PDFDocument.create();
  const populated = views.filter(v => v.page.node.Contents());
  const embedded = await output.embedPages(populated.map(v => v.page), populated.map(v => v.box));
  const byPage = new Map(populated.map((v, i) => [v.page, embedded[i]]));
  const cellW = width / columns;
  const cellH = height / rows;
  const capacity = columns * rows;
  for (let start = 0; start < order.length; start += capacity) {
    const side = output.addPage([width, height]);
    for (const [i, n] of order.slice(start, start + capacity).entries()) {
      if (!n) continue;
      const view = views[n - 1];
      const content = byPage.get(view.page);
      if (!content) continue;
      const scale = automatic ? 1 : Math.min(cellW / view.width, cellH / view.height);
      const w = view.width * scale;
      const h = view.height * scale;
      const x = (i % columns) * cellW + (cellW - w) / 2;
      const y = height - (Math.floor(i / columns) + 1) * cellH + (cellH - h) / 2;
      // PDF /Rotate is clockwise, drawPage rotates counterclockwise around the origin.
      side.drawPage(content, {
        x: x + (view.rotation >= 180 ? w : 0),
        y: y + (view.rotation === 90 || view.rotation === 180 ? h : 0),
        rotate: degrees(-view.rotation), xScale: scale * view.unit, yScale: scale * view.unit,
      });
    }
  }
  return output;
}

/**
 * Apply one `edit_pdf` action. `options`: `action`, `input` (the tool's validated parameters),
 * `inputs` (the PDFs' bytes in order) and, for overlay_image, `image` `{ bytes, ext }`.
 *
 * @param {{ action?: string, input?: Record<string, any>, inputs?: Buffer[], image?: { bytes: Buffer, ext: string } }} options
 */
async function editPdf({ action, input = {}, inputs, image }) {
  const pdfLib = require('pdf-lib');
  if (!Array.isArray(inputs) || !inputs.length || !inputs.every((bytes) => Buffer.isBuffer(bytes) && bytes.length)) {
    throw failure('E_BAD_INPUT', 'PDF input bytes are required');
  }
  let document;
  let changedPages;
  let notes;
  if (action === 'merge') {
    if (inputs.length < 2) throw new Error('merge requires at least two input_paths');
    document = await pdfLib.PDFDocument.create();
    for (const bytes of inputs) {
      const source = await loadPdf(bytes);
      const copied = await document.copyPages(source, source.getPageIndices());
      copied.forEach((page) => document.addPage(page));
    }
    if (document.getPageCount() > MAX_PAGE_COUNT) throw new Error(`merged PDF exceeds the ${MAX_PAGE_COUNT}-page processing limit`);
    changedPages = document.getPageIndices().map((index) => index + 1);
  } else {
    const source = await loadPdf(inputs[0]);
    const pageCount = source.getPageCount();
    if (!pageCount) throw new Error('input PDF has no pages');
    if (action === 'extract_pages') {
      changedPages = selectedPages(input.pages, pageCount, false);
      document = await copyPages(source, changedPages);
    } else if (action === 'impose_pages') {
      document = await imposePages(source, input);
      changedPages = document.getPageIndices().map(index => index + 1);
    } else if (action === 'reorder_pages') {
      const order = integerArray(input.page_order, 'page_order');
      if (order.length !== pageCount || new Set(order).size !== pageCount || order.some((page) => page > pageCount)) {
        throw new Error(`page_order must be a permutation of every page from 1-${pageCount}`);
      }
      document = await copyPages(source, order);
      changedPages = order;
    } else if (action === 'delete_pages') {
      changedPages = selectedPages(input.pages, pageCount, false);
      if (changedPages.length >= pageCount) throw new Error('delete_pages must leave at least one page');
      [...changedPages].sort((a, b) => b - a).forEach((page) => source.removePage(page - 1));
      document = source;
    } else {
      document = source;
      changedPages = selectedPages(input.pages, pageCount, true);
      if (action === 'rotate_pages') {
        const amount = finiteNumber(input.degrees, 90, -360, 360, 'degrees');
        if (!Number.isInteger(amount) || amount % 90 !== 0) throw new Error('degrees must be a multiple of 90');
        changedPages.forEach((pageNumber) => {
          const page = document.getPage(pageNumber - 1);
          const current = page.getRotation().angle || 0;
          page.setRotation(pdfLib.degrees(((current + amount) % 360 + 360) % 360));
        });
      } else if (action === 'watermark' || action === 'overlay_text') {
        const text = requireString(input.text, 'text', MAX_TEXT_CHARS);
        const fontSize = finiteNumber(input.font_size, action === 'watermark' ? 42 : 18, 6, 240, 'font_size');
        const opacity = finiteNumber(input.opacity, action === 'watermark' ? 0.18 : 1, 0.01, 1, 'opacity');
        const rotation = finiteNumber(input.rotation, action === 'watermark' ? 35 : 0, -360, 360, 'rotation');
        const png = await document.embedPng(renderTextPng({
          text, fontSize,
          color: String(input.color || (action === 'watermark' ? '#666666' : '#000000')),
          ...(input.background_color ? { backgroundColor: String(input.background_color) } : {}),
        }));
        changedPages.forEach((pageNumber) => {
          const page = document.getPage(pageNumber - 1);
          const size = page.getSize();
          const natural = png.scale(1);
          const maxWidth = action === 'watermark' ? size.width * 0.75 : size.width;
          const scale = Math.min(1, maxWidth / natural.width);
          const width = finiteNumber(input.width, natural.width * scale, 1, size.width * 4, 'width');
          const height = finiteNumber(input.height, natural.height * scale, 1, size.height * 4, 'height');
          const x = finiteNumber(input.x, action === 'watermark' ? (size.width - width) / 2 : 36, -size.width * 2, size.width * 3, 'x');
          const y = finiteNumber(input.y, action === 'watermark' ? (size.height - height) / 2 : 36, -size.height * 2, size.height * 3, 'y');
          page.drawImage(png, { x, y, width, height, opacity, rotate: pdfLib.degrees(rotation) });
        });
        if (action === 'overlay_text') notes = ['overlay_text adds visible content; it does not remove or redact underlying PDF text'];
      } else if (action === 'overlay_image') {
        if (!image || !Buffer.isBuffer(image.bytes)) throw new Error('overlay_image requires image_path');
        const embedded = image.ext === '.png'
          ? await document.embedPng(image.bytes)
          : ['.jpg', '.jpeg'].includes(image.ext) ? await document.embedJpg(image.bytes) : null;
        if (!embedded) throw new Error('overlay_image supports .png, .jpg, and .jpeg');
        const opacity = finiteNumber(input.opacity, 1, 0.01, 1, 'opacity');
        const rotation = finiteNumber(input.rotation, 0, -360, 360, 'rotation');
        changedPages.forEach((pageNumber) => {
          const page = document.getPage(pageNumber - 1);
          const size = page.getSize();
          const natural = embedded.scale(1);
          const scale = Math.min(1, size.width / natural.width, size.height / natural.height);
          const width = finiteNumber(input.width, natural.width * scale, 1, size.width * 4, 'width');
          const height = finiteNumber(input.height, natural.height * scale, 1, size.height * 4, 'height');
          const x = finiteNumber(input.x, 36, -size.width * 2, size.width * 3, 'x');
          const y = finiteNumber(input.y, 36, -size.height * 2, size.height * 3, 'y');
          page.drawImage(embedded, { x, y, width, height, opacity, rotate: pdfLib.degrees(rotation) });
        });
      } else if (action === 'fill_form') {
        const fields = input.fields;
        if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
          throw new Error('fill_form requires a fields object keyed by PDF field name');
        }
        const form = document.getForm();
        const available = new Map(form.getFields().map((field) => [field.getName(), field]));
        for (const [name, value] of Object.entries(fields)) {
          const field = available.get(name);
          if (!field) throw new Error(`unknown PDF form field: ${name}`);
          if (field instanceof pdfLib.PDFTextField) field.setText(String(value ?? ''));
          else if (field instanceof pdfLib.PDFCheckBox) value ? field.check() : field.uncheck();
          else if (field instanceof pdfLib.PDFDropdown) field.select(String(value ?? ''));
          else if (field instanceof pdfLib.PDFRadioGroup) field.select(String(value ?? ''));
          else if (field instanceof pdfLib.PDFOptionList) field.select(Array.isArray(value) ? value.map(String) : String(value ?? ''));
          else throw new Error(`unsupported PDF form field type for ${name}`);
        }
        if (input.flatten_form === true) form.flatten();
      } else {
        throw new Error(`unsupported action: ${action}`);
      }
    }
  }
  const pageCount = document.getPageCount();
  if (!pageCount) throw new Error('PDF edit produced an empty document');
  const pdf = Buffer.from(await document.save({ useObjectStreams: true, addDefaultPage: false }));
  return { pdf, pageCount, changedPages, ...(notes ? { notes } : {}) };
}

let pdfJsPromise = null;
function loadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then((mod) => {
      try {
        mod.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
      } catch { /* fake worker fallback */ }
      return mod;
    });
  }
  return pdfJsPromise;
}

/**
 * Render one page to PNG within the pixel and dimension budget. `control.cancelled` stops the
 * work at the next step; `control.stop()` (set here) ends the wait and cancels a render, and the
 * document is destroyed either way. `control.onStage(stage)` reports `loading` and `rendering`.
 *
 * @param {{ pdf?: Buffer, page?: number, scale?: number }} options
 * @param {Record<string, any>} [control]
 */
async function renderPage({ pdf, page: pageNumber, scale }, control = {}) {
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw failure('E_BAD_INPUT', 'PDF bytes are required');
  const pdfjs = await loadPdfJs();
  const { createCanvas } = require('@napi-rs/canvas');
  const cancelled = () => failure('E_PDF_CANCELLED', 'PDF rendering was cancelled.');
  if (control.cancelled) throw cancelled();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength), isEvalSupported: false, useSystemFonts: true,
  });
  control.loadingTask = loadingTask;
  let renderTask;
  let stopWaiting;
  const stopped = new Promise((_, reject) => { stopWaiting = () => reject(cancelled()); });
  stopped.catch(() => {});
  control.stop = () => {
    stopWaiting();
    try { renderTask?.cancel(); } catch { /* the loading task owns cleanup */ }
  };
  const wait = (pending) => Promise.race([pending, stopped]);
  try {
    control.onStage?.('loading');
    const document = await wait(loadingTask.promise);
    if (control.cancelled) throw cancelled();
    if (document.numPages > MAX_PAGE_COUNT) throw failure('E_PDF_LIMIT', `PDF exceeds the ${MAX_PAGE_COUNT}-page rendering limit`);
    if (pageNumber > document.numPages) throw failure('E_BAD_INPUT', `page must be within 1-${document.numPages}`);
    const page = await wait(document.getPage(pageNumber));
    if (control.cancelled) throw cancelled();
    const viewport = page.getViewport({ scale });
    if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
      throw failure('E_PDF_RENDER_FAILED', 'page has invalid render dimensions');
    }
    const pixelScale = Math.sqrt(MAX_RENDER_PIXELS / (viewport.width * viewport.height));
    const fittedScale = Math.min(1, MAX_RENDER_DIMENSION / viewport.width, MAX_RENDER_DIMENSION / viewport.height, pixelScale);
    const fitted = fittedScale < 1 ? page.getViewport({ scale: scale * fittedScale }) : viewport;
    const canvas = createCanvas(Math.ceil(fitted.width), Math.ceil(fitted.height));
    const canvasContext = canvas.getContext('2d');
    renderTask = page.render({ canvas: canvasContext.canvas, canvasContext, viewport: fitted });
    control.onStage?.('rendering');
    if (control.cancelled) control.stop();
    await wait(renderTask.promise);
    renderTask = undefined;
    page.cleanup();
    if (control.cancelled) throw cancelled();
    return { png: canvas.toBuffer('image/png'), width: canvas.width, height: canvas.height, pageCount: document.numPages };
  } catch (error) {
    if (control.cancelled) throw cancelled();
    throw error;
  } finally {
    try { await loadingTask.destroy(); } catch { /* best effort */ }
  }
}

/** Answer code and message for an error: the tools' own messages, never a stack or a path. */
function answerFor(error, operation) {
  const code = ERROR_CODES.has(error?.code) ? error.code : operation === 'render' ? 'E_PDF_RENDER_FAILED' : 'E_PDF_EDIT_FAILED';
  const message = typeof error?.message === 'string' && error.message ? error.message.slice(0, MAX_MESSAGE_CHARS) : String(error);
  return { ok: false, code, message };
}

function serve() {
  const running = new Map();
  process.on('disconnect', () => process.exit(0));
  process.on('message', async (/** @type {any} */ message) => {
    if (!Number.isSafeInteger(message?.id)) return;
    if (message.operation === 'cancel') {
      const control = running.get(message.id);
      if (control) {
        control.cancelled = true;
        control.stop?.();
      }
      return;
    }
    const control = {};
    running.set(message.id, control);
    let answer;
    try {
      if (message.operation === 'edit') answer = { ok: true, result: await editPdf(message.options || {}) };
      else if (message.operation === 'render') answer = { ok: true, result: await renderPage(message.options || {}, control) };
      else answer = { ok: false, code: 'E_BAD_INPUT', message: 'unknown PDF operation' };
    } catch (error) {
      answer = answerFor(error, message.operation);
    } finally {
      running.delete(message.id);
    }
    if (process.connected) process.send({ id: message.id, ...answer });
  });
}

if (require.main === module) {
  if (!process.send) process.exitCode = 1;
  else serve();
}

module.exports = {
  createPdfClient, editPdf, renderPage, REQUEST_TIMEOUT_MS, MAX_PAGE_COUNT, MAX_RENDER_PIXELS, MAX_TEXT_CHARS,
};
