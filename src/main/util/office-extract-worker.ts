import { parentPort } from 'node:worker_threads';
import { odtBufferToText, xlsxBufferToMarkdown, xlsxBufferToHtml, pptxBufferToMarkdown, pptxBufferToHtml } from './extract-office';

import { convertDocx } from './docx-convert';
import { pdfBufferToPagesInProcess } from './extract-pdf';

const extractors = {
  'odt-text': odtBufferToText,
  'docx-markdown': (buf: Buffer) => convertDocx(buf, false),
  'docx-html': (buf: Buffer) => convertDocx(buf, true),
  'xlsx-markdown': xlsxBufferToMarkdown, 'xlsx-html': xlsxBufferToHtml,
  'spreadsheet-markdown': (buf: Buffer) => xlsxBufferToMarkdown(buf, true),
  'pptx-markdown': pptxBufferToMarkdown, 'pptx-html': pptxBufferToHtml,
  'pdf-pages': pdfBufferToPagesInProcess,
};
parentPort!.on('message', async ({ kind, bytes }: { kind: keyof typeof extractors; bytes: Uint8Array }) => {
  try { parentPort!.postMessage({ ok: true, text: await extractors[kind](Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) }); }
  catch (error) { parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : kind === 'pdf-pages' ? 'PDF extraction failed' : 'Office extraction failed' }); }
});
