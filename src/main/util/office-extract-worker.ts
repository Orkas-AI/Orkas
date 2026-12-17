import { parentPort } from 'node:worker_threads';
import { xlsxBufferToMarkdown, xlsxBufferToHtml, pptxBufferToMarkdown, pptxBufferToHtml } from './extract-office';

import { convertDocx } from './docx-convert';
import { pdfBufferToPagesInProcess } from './extract-pdf';

const extractors = {
  'docx-markdown': (buf: Buffer) => convertDocx(buf, false),
  'docx-html': (buf: Buffer) => convertDocx(buf, true),
  'xlsx-markdown': xlsxBufferToMarkdown, 'xlsx-html': xlsxBufferToHtml,
  'pptx-markdown': pptxBufferToMarkdown, 'pptx-html': pptxBufferToHtml,
  'pdf-pages': pdfBufferToPagesInProcess,
};
parentPort!.on('message', async ({ kind, bytes }: { kind: keyof typeof extractors; bytes: Uint8Array }) => {
  try { parentPort!.postMessage({ ok: true, text: await extractors[kind](Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) }); }
  catch (error) {
    const failure = kind === 'pdf-pages' ? 'PDF extraction failed' : 'Office extraction failed';
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : failure });
  }
});
