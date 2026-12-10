'use strict';
// Dedicated bounded raster job. Never receives a path, account or conversation.
const { pathToFileURL } = require('node:url');
let delivered = false;
const deadline = setTimeout(() => process.exit(1), 30_000);
deadline.unref();
process.once('disconnect', () => { if (!delivered) process.exit(1); });

process.once('message', async message => {
  let task;
  let response;
  try {
    if (!message || typeof message !== 'object' || !('bytes' in message) || !Buffer.isBuffer(message.bytes)
      || !message.bytes.length || message.bytes.length > 25 * 1024 * 1024 || !('page' in message)
      || typeof message.page !== 'number' || !Number.isSafeInteger(message.page) || message.page < 1 || message.page > 250) {
      throw Object.assign(new Error(), { regionCode: 'unsupported_document' });
    }
    const workerData = { bytes: message.bytes, page: message.page };
    const canvasApi = require('@napi-rs/canvas');
    // pdfjs's browser declaration omits its supported Node canvas adapter.
    /** @type {any} */
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
    task = pdfjs.getDocument({
      data: new Uint8Array(workerData.bytes),
      isEvalSupported: false,
      useSystemFonts: true,
      // Region rendering must not perform document-authored network requests.
      useWorkerFetch: false,
      disableAutoFetch: true,
      maxImageSize: 4_000_000,
    });
    const doc = await task.promise;
    if (doc.numPages > 250) throw Object.assign(new Error(), { regionCode: 'document_limit' });
    if (workerData.page > doc.numPages) throw Object.assign(new Error(), { regionCode: 'invalid_page' });
    const page = await doc.getPage(workerData.page);
    const base = page.getViewport({ scale: 1 });
    if (![base.width, base.height].every(n => Number.isFinite(n) && n > 0)) {
      throw Object.assign(new Error(), { regionCode: 'invalid_page' });
    }
    const scale = Math.min(1.5, 1920 / base.width, 1920 / base.height, Math.sqrt(4_000_000 / (base.width * base.height)));
    const viewport = page.getViewport({ scale });
    const canvas = canvasApi.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    const content = await page.getTextContent();
    const text = [];
    for (const item of content.items) {
      if (typeof item.str !== 'string' || !item.str.trim()) continue;
      // Transform all four glyph-span corners, including page rotation.
      // Vertical-script metrics are not reliable here: keep their pixels only.
      const m = pdfjs.Util.transform(viewport.transform, item.transform);
      const fontHeight = Math.hypot(m[2], m[3]);
      const style = content.styles[item.fontName];
      const ascent = style?.ascent ?? (style?.descent ? 1 + style.descent : .8);
      if (item.dir === 'ttb') continue;
      const width = Math.abs(item.width * scale);
      const advance = Math.hypot(m[0], m[1]);
      if (![width, fontHeight, advance, ascent].every(Number.isFinite) || width <= 0 || fontHeight <= 0 || advance <= 0) continue;
      const dx = m[0] / advance * width;
      const dy = m[1] / advance * width;
      const corners = [0, 1].flatMap(end => [ascent, ascent - 1].map(offset => ({
        x: m[4] + end * dx + m[2] * offset,
        y: m[5] + end * dy + m[3] * offset,
      })));
      const left = Math.min(...corners.map(p => p.x));
      const top = Math.min(...corners.map(p => p.y));
      const right = Math.max(...corners.map(p => p.x));
      const bottom = Math.max(...corners.map(p => p.y));
      text.push({ text: item.str, x: left / canvas.width, y: top / canvas.height,
        width: (right - left) / canvas.width, height: (bottom - top) / canvas.height });
      if (text.length > 20_000) throw Object.assign(new Error(), { regionCode: 'document_limit' });
    }
    const png = canvas.toBuffer('image/png');
    page.cleanup();
    response = { ok: true, png, width: canvas.width, height: canvas.height, pageCount: doc.numPages, text };
  } catch (error) {
    // Never forward a parser's raw error, filename, document content or stack.
    response = { ok: false, code: error?.regionCode || (error?.name === 'PasswordException' ? 'encrypted_document' : 'unsupported_document') };
  } finally {
    try { await task?.destroy(); } catch { /* Process termination is the final cleanup. */ }
    process.send(response, error => {
      if (error) process.exitCode = 1;
      delivered = true;
      clearTimeout(deadline);
      process.disconnect();
    });
  }
});
