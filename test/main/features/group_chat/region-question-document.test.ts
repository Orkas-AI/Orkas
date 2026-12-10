import { beforeEach, describe, it, expect, vi } from 'vitest';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderRegionPdfPage, renderRegionOfficePage, cropRegionPage, verifyRegionCrop, RegionDocumentError } from '../../../../src/main/features/group_chat/region-question-document';
import { makeMinimalXlsx, makeMinimalPptx } from '../../../fixtures/make-minimal-office';
import fixtureSharp from '../../../helpers/fixture-sharp';

const office = vi.hoisted(() => ({ render: vi.fn(), close: vi.fn() }));
vi.mock('../../../../src/main/features/office/office_page_renderer', () => ({ renderOfficePageToPng: office.render }));
vi.mock('../../../../src/main/features/office/office_engine', () => ({ closeOfficeFile: office.close }));

const residentBusy = Object.assign(new Error(
  'Resident for source.pptx is running but the command could not be delivered (main pipe busy or unresponsive).',
), { exitCode: 3 });

async function document(rotated = false): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 300]);
  page.drawRectangle({ x: 0, y: 0, width: 200, height: 300, color: rgb(1, 0, 0) });
  page.drawRectangle({ x: 200, y: 0, width: 200, height: 300, color: rgb(0, 0, 1) });
  page.drawText('IN_REGION', { x: 30, y: 150, size: 12, font });
  page.drawText('OUTSIDE_CANARY', { x: 220, y: 150, size: 12, font });
  if (rotated) page.setRotation(degrees(90));
  pdf.addPage([200, 200]).drawText('SECOND_PAGE', { font, size: 12, x: 10, y: 100 });
  return Buffer.from(await pdf.save());
}

describe('real document region evidence (not conversation delivery)', () => {
  beforeEach(() => {
    office.render.mockReset();
    office.close.mockReset().mockResolvedValue(undefined);
  });

  it('recovers a busy Office snapshot resident through the same owned copy', async () => {
    const bytes = makeMinimalPptx();
    const png = await fixtureSharp({ create: { width: 32, height: 20, channels: 3, background: 'white' } }).png().toBuffer();
    office.render.mockRejectedValueOnce(residentBusy).mockImplementationOnce(async (file, cwd, page, _signal, options) => {
      expect(path.dirname(file)).toBe(cwd);
      expect(readFileSync(file)).toEqual(bytes);
      expect(page).toBe('1');
      options.regionLayout.onLayout({ page: 1, pageCount: 1, width: 32, height: 20 });
      options.regionLayout.onText([]);
      return png;
    });

    await expect(renderRegionOfficePage(bytes, 1, 'pptx')).resolves.toMatchObject({
      page: 1, pageCount: 1, width: 32, height: 20, png,
    });
    const [snapshot, directory] = office.render.mock.calls[0];
    expect(office.render).toHaveBeenCalledTimes(2);
    expect(office.render.mock.calls[1].slice(0, 2)).toEqual([snapshot, directory]);
    expect(office.close.mock.calls).toEqual([[snapshot, directory], [snapshot, directory]]);
    expect(office.close.mock.invocationCallOrder[0]).toBeLessThan(office.render.mock.invocationCallOrder[1]);
  });

  it('bounds an Office resident retry and leaves other exit-three failures unchanged', async () => {
    const bytes = makeMinimalPptx();
    office.render.mockRejectedValueOnce(Object.assign(new Error('invalid presentation'), { exitCode: 3 }));
    await expect(renderRegionOfficePage(bytes, 1, 'pptx')).rejects.toMatchObject({ code: 'unsupported_document' });
    expect(office.render).toHaveBeenCalledTimes(1);

    office.render.mockClear().mockRejectedValue(residentBusy);
    await expect(renderRegionOfficePage(bytes, 1, 'pptx')).rejects.toMatchObject({ code: 'unsupported_document' });
    expect(office.render).toHaveBeenCalledTimes(2);
  });

  it('does not reopen the snapshot when cancellation wins the resident cleanup', async () => {
    const abort = new AbortController();
    office.render.mockRejectedValueOnce(residentBusy);
    office.close.mockImplementationOnce(async () => { abort.abort(); });
    await expect(renderRegionOfficePage(makeMinimalPptx(), 1, 'pptx', abort.signal)).rejects.toMatchObject({ code: 'cancelled' });
    expect(office.render).toHaveBeenCalledTimes(1);
  });

  it('refuses mismatched Office package families and cancellation before native rendering', async () => {
    await expect(renderRegionOfficePage(makeMinimalXlsx(),1,'pptx')).rejects.toMatchObject({code:'unsupported_document'});
    await expect(renderRegionOfficePage(makeMinimalPptx(),1,'xlsx')).rejects.toMatchObject({code:'unsupported_document'});
    const abort=new AbortController();abort.abort();
    await expect(renderRegionOfficePage(makeMinimalXlsx(),1,'xlsx',abort.signal)).rejects.toMatchObject({code:'cancelled'});
    await expect(renderRegionOfficePage(makeMinimalXlsx(),251,'xlsx')).rejects.toMatchObject({code:'invalid_page'});
  });
  it('renders the requested real PDF page and crops pixels and text without the outside canary', async () => {
    const bytes = await document();
    const page = await renderRegionPdfPage(bytes, 1);
    expect(page.pageCount).toBe(2);
    expect(page.width / page.height).toBeCloseTo(4 / 3);
    expect(page.contentHash).toBe(createHash('sha256').update(bytes).digest('hex'));
    const rect = { x: 0, y: 0, width: .5, height: 1 };
    const crop = await cropRegionPage(page, rect);
    expect(crop.text).toContain('IN_REGION');
    expect(crop.text).not.toContain('OUTSIDE_CANARY');
    expect(crop.textAvailability).toBe('available');
    const pixels = await fixtureSharp(crop.png).raw().toBuffer();
    expect([...pixels.subarray(0, 3)]).toEqual([255, 0, 0]);
    const metadata = await fixtureSharp(crop.png).metadata();
    expect(metadata.width).toBe(page.width / 2);
    expect(metadata.height).toBe(page.height);
    expect(await verifyRegionCrop(page, rect, crop.imageHash)).toBe(true);
    expect(await verifyRegionCrop(page, { ...rect, x: .5 }, crop.imageHash)).toBe(false);
  });
  it('binds the second page and rotated page geometry to the pixels actually displayed', async () => {
    const bytes = await document(true);
    const rotated = await renderRegionPdfPage(bytes, 1);
    expect(rotated.width / rotated.height).toBeCloseTo(3 / 4);
    expect((await cropRegionPage(rotated, { x: 0, y: 0, width: 1, height: 1 })).text).toContain('IN_REGION');
    const second = await renderRegionPdfPage(bytes, 2);
    const crop = await cropRegionPage(second, { x: 0, y: 0, width: 1, height: 1 });
    expect(crop.text).toContain('SECOND_PAGE');
    expect(crop.text).not.toContain('IN_REGION');
  });
  it('does not include a text span which only partly overlaps the selection', async () => {
    const page = await renderRegionPdfPage(await document(), 1);
    const crop = await cropRegionPage(page, { x: .09, y: .47, width: .01, height: .1 });
    expect(crop.text).toBe('');
    expect(crop.textAvailability).toBe('none_in_region');
    expect(crop.png.length).toBeGreaterThan(0);
  });
  it('keeps an image-only page honest without fabricating OCR text', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([100, 100]).drawRectangle({ x: 10, y: 10, width: 50, height: 50, color: rgb(0, 1, 0) });
    const page = await renderRegionPdfPage(Buffer.from(await pdf.save()), 1);
    const crop = await cropRegionPage(page, { x: 0, y: 0, width: 1, height: 1 });
    expect(crop.textAvailability).toBe('none_in_region');
    expect(crop.text).toBe('');
    expect(crop.imageHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each([
    { x: -1, y: 0, width: .2, height: .2 },
    { x: .9, y: 0, width: .2, height: .2 },
    { x: 0, y: 0, width: 0, height: 1 },
    { x: NaN, y: 0, width: .2, height: .2 },
    { x: 0, y: 0, width: .001, height: .001 },
  ])('rejects invalid/subpixel selection without widening it: %j', async rect => {
    const page = await renderRegionPdfPage(await document(), 1);
    await expect(cropRegionPage(page, rect)).rejects.toMatchObject({ code: 'invalid_region' });
  });
  it('rejects malformed, oversized, invalid-page and pre-cancelled inputs with closed errors', async () => {
    await expect(renderRegionPdfPage(Buffer.from('not a PDF'), 1)).rejects.toMatchObject({ code: 'unsupported_document' });
    await expect(renderRegionPdfPage(Buffer.alloc(25 * 1024 * 1024 + 1), 1)).rejects.toMatchObject({ code: 'document_limit' });
    const bytes = await document();
    for (const page of [0, 1.5, NaN, 3]) {
      await expect(renderRegionPdfPage(bytes, page)).rejects.toBeInstanceOf(RegionDocumentError);
    }
    const abort = new AbortController(); abort.abort();
    await expect(renderRegionPdfPage(bytes, 1, abort.signal)).rejects.toMatchObject({ code: 'cancelled' });
  });
  it('rejects corrupt page pixels, mismatched dimensions and non-finite text bounds', async () => {
    const page = await renderRegionPdfPage(await document(), 1);
    const rect = { x: 0, y: 0, width: 1, height: 1 };
    await expect(cropRegionPage({ ...page, pageHash: 'a'.repeat(64) }, rect)).rejects.toMatchObject({ code: 'invalid_page' });
    await expect(cropRegionPage({ ...page, width: page.width + 1 }, rect)).rejects.toMatchObject({ code: 'invalid_page' });
    await expect(cropRegionPage({ ...page, text: [{ text: 'FORGED', x: NaN, y: 0, width: 1, height: 1 }] }, rect)).rejects.toMatchObject({ code: 'invalid_page' });
  });
  it('cancels active jobs, bounds concurrent work and releases admission for the next read', async () => {
    const bytes = await document();
    const a = new AbortController(), b = new AbortController();
    const first = renderRegionPdfPage(bytes, 1, a.signal);
    const second = renderRegionPdfPage(bytes, 1, b.signal);
    const firstError = expect(first).rejects.toMatchObject({ code: 'cancelled' });
    const secondError = expect(second).rejects.toMatchObject({ code: 'cancelled' });
    await expect(renderRegionPdfPage(bytes, 1)).rejects.toMatchObject({ code: 'renderer_busy' });
    a.abort(); b.abort();
    await Promise.all([firstError, secondError]);
    expect((await renderRegionPdfPage(bytes, 2)).page).toBe(2);
  });
  it('rounds crop bounds inward rather than adding pixels from outside a fractional selection', async () => {
    const page = await renderRegionPdfPage(await document(), 1);
    const crop = await cropRegionPage(page, { x: .1001, y: .1001, width: .0998, height: .0998 });
    const pixels = await fixtureSharp(crop.png).metadata();
    expect(pixels.width).toBe(58);
    expect(pixels.height).toBe(43);
  });
  it('uses the actual PDF crop box and excludes text outside that displayed page', async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const page = pdf.addPage([400, 300]);
    page.drawText('HIDDEN_CANARY', { x: 0, y: 250, font, size: 12 });
    page.drawText('VISIBLE', { x: 120, y: 100, font, size: 12 });
    page.setCropBox(100, 50, 200, 150);
    const raster = await renderRegionPdfPage(Buffer.from(await pdf.save()), 1);
    expect([raster.width, raster.height]).toEqual([300, 225]);
    const crop = await cropRegionPage(raster, { x: 0, y: 0, width: 1, height: 1 });
    expect(crop.text).toContain('VISIBLE');
    expect(crop.text).not.toContain('HIDDEN_CANARY');
  });
});
