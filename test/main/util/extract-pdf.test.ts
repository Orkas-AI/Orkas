import { afterEach, describe, it, expect } from 'vitest';
import { pdfBufferToChunks, pdfBufferToPages } from '../../../src/main/util/extract-pdf';
import { closeOfficeExtraction, extractOffice } from '../../../src/main/util/office-extract';
import { makeSparseXlsx } from '../../fixtures/make-minimal-office';
import { makeMinimalPdf } from '../../fixtures/make-minimal-pdf';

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

describe('extract-pdf › per-page text', () => {
  afterEach(closeOfficeExtraction);

  it('keeps the main event loop running while extracting complete pages', async () => {
    // Warm pdfjs so its first asynchronous import cannot conceal caller-thread parsing.
    await pdfBufferToPages(makeMinimalPdf(['Warmup']));
    const pages = Array.from({ length: 2000 }, (_, i) => `Page ${i}`);
    const pdf = makeMinimalPdf(pages);
    const bytes = pdf.length;
    const start = performance.now();
    let ticks = 0;
    let maxGapMs = 0;
    let lastTick = start;
    const timer = setInterval(() => {
      const now = performance.now();
      maxGapMs = Math.max(maxGapMs, now - lastTick);
      lastTick = now;
      ticks++;
    }, 2);
    try {
      expect(await pdfBufferToPages(pdf)).toEqual(pages);
    } finally {
      clearInterval(timer);
      const end = performance.now();
      console.log('PDF responsiveness measurement', JSON.stringify({
        pages: pages.length, bytes, elapsedMs: end - start,
        maxGapMs: Math.max(maxGapMs, end - lastTick), ticks,
      }));
    }
    expect(ticks).toBeGreaterThan(0);
  }, 30_000);

  it('preserves the input bytes and one entry per page, including blank pages', async () => {
    const pdf = makeMinimalPdf(['Kept bytes', '', 'Next page']);
    const before = Buffer.from(pdf);
    expect(await pdfBufferToPages(pdf)).toEqual(['Kept bytes', '', 'Next page']);
    expect(pdf).toEqual(before);
  });

  it('isolates malformed PDF input from queued Office and PDF reads', async () => {
    const [broken, spreadsheet, next] = await Promise.allSettled([
      pdfBufferToPages(Buffer.from('not a PDF')),
      extractOffice('xlsx-markdown', makeSparseXlsx()),
      pdfBufferToPages(makeMinimalPdf(['After the broken one'])),
    ]);
    expect(broken).toMatchObject({ status: 'rejected', reason: expect.any(Error) });
    expect(spreadsheet).toMatchObject({ status: 'fulfilled', value: expect.stringContaining('Left\t\tRight') });
    expect(next).toEqual({ status: 'fulfilled', value: ['After the broken one'] });
  });

  it('cancels queued PDF work at shutdown and accepts PDF work after the pool reopens', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const admittedOfficeInput = async () => { await hold; return makeSparseXlsx(); };
    const pdf = makeMinimalPdf(['After restart']);
    const pending = Promise.allSettled([
      extractOffice('xlsx-markdown', admittedOfficeInput),
      extractOffice('xlsx-markdown', admittedOfficeInput),
      pdfBufferToPages(pdf),
    ]);
    try {
      await closeOfficeExtraction();
      const results = await pending;
      expect(results[2]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'Office extraction closed' }) });
    } finally {
      release();
    }
    expect(await pdfBufferToPages(pdf)).toEqual(['After restart']);
  });
});
