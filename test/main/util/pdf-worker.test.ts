/**
 * The PDF engine process (src/main/util/pdf-worker.js): the client's failure handling, and the
 * engine's cancellation. The tools' document results are covered through the real child in
 * test/main/model/core-agent/pdf-tools.test.ts.
 */
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';

const requireWorker = createRequire(__filename);
const worker = requireWorker('../../../src/main/util/pdf-worker.js') as {
  createPdfClient(options: Record<string, unknown>): { request(op: string, options: unknown, signal?: AbortSignal): Promise<any>; close(): void };
  renderPage(options: Record<string, unknown>, control: Record<string, any>): Promise<any>;
};

/** A stand-in engine child: records what it was sent and answers as the test says. */
class FakeChild extends EventEmitter {
  sent: Array<Record<string, any>> = [];
  killed = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  send(message: Record<string, any>, callback?: (error: Error | null) => void) { this.sent.push(message); callback?.(null); return true; }
  kill() { this.killed = true; return true; }
}

function client(options: Record<string, unknown> = {}) {
  const children: FakeChild[] = [];
  const pdf = worker.createPdfClient({ spawn: () => { const child = new FakeChild(); children.push(child); return child; }, ...options });
  return { pdf, children };
}

const clients: Array<{ close(): void }> = [];
afterEach(() => { clients.splice(0).forEach((entry) => entry.close()); });

describe('PDF engine client', () => {
  it('a hung engine fails its request, is replaced, and the next request works', async () => {
    const { pdf, children } = client({ timeoutMs: 20 });
    clients.push(pdf);
    await expect(pdf.request('render', { page: 1 })).rejects.toMatchObject({ code: 'E_PDF_RUNTIME_TIMEOUT' });
    expect(children[0].killed).toBe(true);
    const next = pdf.request('render', { page: 1 });
    const id = children[1].sent[0].id;
    children[1].emit('message', { id, ok: true, result: { png: Buffer.from([1]), width: 1, height: 1, pageCount: 1 } });
    await expect(next).resolves.toMatchObject({ width: 1, pageCount: 1 });
  });

  it('a crashed engine fails only what it was doing; a malformed answer is not taken as a result', async () => {
    const { pdf, children } = client();
    clients.push(pdf);
    const running = pdf.request('edit', { action: 'merge' });
    children[0].emit('exit', 1, null);
    await expect(running).rejects.toMatchObject({ code: 'E_PDF_RUNTIME_EXIT' });
    const malformed = pdf.request('edit', { action: 'merge' });
    children[1].emit('message', { id: children[1].sent[0].id, ok: true, result: { pdf: Buffer.alloc(0), pageCount: 1, changedPages: [] } });
    await expect(malformed).rejects.toMatchObject({ code: 'E_PDF_RUNTIME_EXIT' });
    // A document or parameter error keeps the engine's code and message, as the tools reported before.
    const refused = pdf.request('edit', { action: 'delete_pages' });
    children[1].emit('message', { id: children[1].sent[1].id, ok: false, code: 'E_PDF_EDIT_FAILED', message: 'delete_pages must leave at least one page' });
    await expect(refused).rejects.toMatchObject({ code: 'E_PDF_EDIT_FAILED', message: 'delete_pages must leave at least one page' });
  });

  it('cancelling stops waiting and asks the engine to stop that request', async () => {
    const { pdf, children } = client();
    clients.push(pdf);
    const controller = new AbortController();
    const running = pdf.request('render', { page: 1 }, controller.signal);
    controller.abort();
    await expect(running).rejects.toMatchObject({ code: 'E_PDF_CANCELLED' });
    expect(children[0].sent.map((message) => message.operation)).toEqual(['render', 'cancel']);
    expect(children[0].sent[1].id).toBe(children[0].sent[0].id);
    expect(children[0].killed).toBe(false);
  });
});

describe('PDF engine cancellation', () => {
  it.each(['loading', 'rendering'] as const)('a cancel during %s destroys the document and reports cancelled', async (phase) => {
    const document = await PDFDocument.create();
    document.addPage([10_000, 10_000]);
    const pdf = Buffer.from(await document.save());
    const control: Record<string, any> = {};
    control.onStage = (stage: string) => {
      if (stage !== phase) return;
      control.cancelled = true;
      control.stop?.();
    };
    const rendering = worker.renderPage({ pdf, page: 1, scale: 3 }, control);
    await expect(rendering).rejects.toMatchObject({ code: 'E_PDF_CANCELLED' });
    expect(control.loadingTask.destroyed).toBe(true);
    // The same engine renders the next request normally.
    await expect(worker.renderPage({ pdf, page: 1, scale: 0.5 }, {})).resolves.toMatchObject({ pageCount: 1 });
  });
});
