/**
 * The PDF engine process (`pdf-worker.js`) for `edit_pdf` and `pdf_render`: document parsing and
 * rendering never run in this process. On the desktop the engine is a child of the app using
 * Electron's own Node, so the PDF libraries load from the packaged app as they do for region
 * rendering.
 */
import * as path from 'node:path';

import { createLogger } from '../logger';

export interface PdfEditRequest {
  action: string;
  /** The tool's parameters for the action, without paths. */
  input: Record<string, unknown>;
  /** Input PDFs' bytes, in order. */
  inputs: Buffer[];
  image?: { bytes: Buffer; ext: string };
}

export interface PdfEditResult {
  pdf: Buffer;
  pageCount: number;
  changedPages: number[];
  notes?: string[];
}

export interface PdfRenderRequest {
  pdf: Buffer;
  page: number;
  scale: number;
}

export interface PdfRenderResult {
  png: Buffer;
  width: number;
  height: number;
  pageCount: number;
}

interface PdfClient {
  request(operation: 'edit' | 'render', options: unknown, signal?: AbortSignal): Promise<any>;
  close(): void;
}

/** The engine's heap: large merges and renders fit as they did in the app process. */
const ENGINE_HEAP_MB = 4096;

let client: PdfClient | undefined;
function pdfClient(): PdfClient {
  if (!client) {
    const workerPath = path.join(__dirname, 'pdf-worker.js');
    const { createPdfClient } = require(workerPath) as {
      createPdfClient(options: Record<string, unknown>): PdfClient;
    };
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    client = createPdfClient({
      workerPath, execPath: process.execPath, env,
      execArgv: [`--max-old-space-size=${ENGINE_HEAP_MB}`],
      onDiagnostic: () => createLogger('pdf-runtime').warn('PDF engine emitted diagnostics'),
    });
  }
  return client;
}

export function editPdfBytes(request: PdfEditRequest, signal?: AbortSignal): Promise<PdfEditResult> {
  return pdfClient().request('edit', request, signal);
}

export function renderPdfPage(request: PdfRenderRequest, signal?: AbortSignal): Promise<PdfRenderResult> {
  return pdfClient().request('render', request, signal);
}

export function closePdfRuntime(): void {
  client?.close();
  client = undefined;
}
