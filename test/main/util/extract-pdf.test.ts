import { afterEach, describe, it, expect } from 'vitest';
import { pdfBufferToChunks, pdfBufferToPages, pdfBufferToPagesInProcess } from '../../../src/main/util/extract-pdf';
import { closeOfficeExtraction } from '../../../src/main/util/office-extract';
import { makeMinimalPdf } from '../../fixtures/make-minimal-pdf';

afterEach(closeOfficeExtraction);

describe('extract-pdf › pdfBufferToChunks', () => {
  it('extracts text from a single-page PDF', async () => {
    const pdf = makeMinimalPdf(['Hello PDF World']);
    const chunks = await pdfBufferToChunks(pdf);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].pageStart).toBe(1);
    expect(chunks[0].pageEnd).toBe(1);
    expect(chunks[0].text).toContain('Hello PDF World');
  });

  it('packs multiple small pages into one chunk', async () => {
    const pdf = makeMinimalPdf(['Page one text', 'Page two text', 'Page three text']);
    const chunks = await pdfBufferToChunks(pdf, { maxChars: 12_000 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].pageStart).toBe(1);
    expect(chunks[0].pageEnd).toBe(3);
    expect(chunks[0].text).toContain('Page one text');
    expect(chunks[0].text).toContain('Page two text');
    expect(chunks[0].text).toContain('Page three text');
  });

  it('breaks pages into multiple chunks when maxChars is small', async () => {
    const pdf = makeMinimalPdf(['Aaaa one', 'Bbbb two', 'Cccc three']);
    const chunks = await pdfBufferToChunks(pdf, { maxChars: 12 });
    // Each page is ~8 chars, so each goes into its own chunk (12 cap).
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].pageStart).toBe(1);
    expect(chunks[chunks.length - 1].pageEnd).toBe(3);
  });

  it('rejects empty buffer', async () => {
    await expect(pdfBufferToChunks(Buffer.alloc(0))).rejects.toThrow(/empty|invalid/i);
  });
});

// Consumers: read_files / attachment indexing (file_indexer) and KB chunking (file_to_chunks).
// PDF parsing runs in the document extraction threads, so a large or crafted PDF cannot stall
// the main process (the desktop UI, or every run of a cloud Worker slot).
describe('extract-pdf › pdfBufferToPages off the main thread', () => {
  it('keeps the main event loop running and returns the same pages as in-process parsing', async () => {
    const pages = Array.from({ length: 2000 }, (_, i) => `Page ${i} ` + 'word '.repeat(40));
    const expected = await pdfBufferToPagesInProcess(makeMinimalPdf(pages));
    const pdf = makeMinimalPdf(pages);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 2);
    try {
      expect(await pdfBufferToPages(pdf)).toEqual(expected);
    } finally { clearInterval(timer); }
    expect(expected).toHaveLength(2000);
    expect(expected[1999]).toContain('Page 1999');
    expect(ticks).toBeGreaterThan(0);
  }, 30_000);

  it("leaves the caller's buffer intact", async () => {
    const pdf = makeMinimalPdf(['Kept bytes']);
    const before = Buffer.from(pdf);
    expect((await pdfBufferToPages(pdf))[0]).toContain('Kept bytes');
    expect(pdf).toEqual(before);
  });

  it('fails a malformed PDF alone and still extracts the next one', async () => {
    const results = await Promise.allSettled([
      pdfBufferToPages(Buffer.from('%PDF-1.4 not really a pdf')),
      pdfBufferToPages(makeMinimalPdf(['After the broken one'])),
    ]);
    expect(results[0].status).toBe('rejected');
    expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
    expect((results[1] as PromiseFulfilledResult<string[]>).value[0]).toContain('After the broken one');
  });

  it('rejects an empty buffer before any thread work', async () => {
    await expect(pdfBufferToPages(Buffer.alloc(0))).rejects.toThrow(/empty|invalid/i);
  });
});
