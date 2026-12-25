import * as fs from 'node:fs';
import mutableFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The access setting reads files outside the workspace by; null cannot be read, which keeps
// reads to the workspace, as for a user who chose that.
const access = vi.hoisted(() => ({ mode: null as null | 'workspace_approval' | 'all_files_approval' | 'all_files_auto' }));
vi.mock('../../../../src/main/features/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/features/permissions')>()),
  localAccessAllowsOutsideWorkspace: () => {
    if (!access.mode) throw new Error('no active user');
    return access.mode !== 'workspace_approval';
  },
  localAccessRequiresSensitiveApproval: () => access.mode !== 'all_files_auto',
}));

import { createPdfTools } from '../../../../src/main/model/core-agent/pdf-tools';
import { _resetForTest, _setBroadcastForTest, respond, type BashPermissionInfo } from '../../../../src/main/model/core-agent/bash-permissions';
import { runProgramWithTools } from '../../../helpers/programmatic-tools';

let root = '';
let written: string[] = [];

function context() {
  return { workingDir: root } as any;
}

function tool(name: string) {
  const found = createPdfTools({
    extraRoots: [root],
    onFileWritten: (abs) => { written.push(abs); },
  }).find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

async function makePdf(file: string, widths: number[] = [300]): Promise<void> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  widths.forEach((width, index) => {
    const page = document.addPage([width, 200 + index]);
    page.drawText(`page-${index + 1}`, { x: 20, y: 100, size: 18, font });
  });
  fs.writeFileSync(file, await document.save());
}

async function raster(file: string, page: number) {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const result = await tool('pdf_render').execute({ path: file, page, scale: 1 }, context());
  expect(result.isError, result.content).toBeFalsy();
  const image = await loadImage(Buffer.from(result.images![0].data, 'base64'));
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  return ctx;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-pdf-tools-'));
  written = [];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('PDF built-in tools', () => {
  it('edits a PDF through a program without replacing its source and keeps the native output callback', async () => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source, [300, 400]);
    const original = fs.readFileSync(source);
    const result = await runProgramWithTools([tool('edit_pdf')], `
      const result = await tools.edit_pdf({ action: 'extract_pages', input_path: 'source.pdf', output_path: 'final.pdf', pages: [2] });
      if (!result.ok) throw Error(result.content);
      if (result.artifacts.length !== 1) throw Error('Missing edited PDF');
      json(result.artifacts[0]);
    `, root);
    expect(result.isError).not.toBe(true);
    expect(written).toEqual([path.join(root, 'final.pdf')]);
    expect(result.content).toContain(JSON.stringify({ path: 'final.pdf', operation: 'create', exists: true, bytes: fs.statSync(written[0]).size }));
    expect(result.content).toContain('"changed_files":{"total":1');
    const final = await PDFDocument.load(fs.readFileSync(written[0]));
    expect(final.getPageCount()).toBe(1);
    expect(final.getPage(0).getWidth()).toBe(400);
    expect(fs.readFileSync(source)).toEqual(original);
  });

  it('preserves the committed PDF observation if a later callback fails', async () => {
    await makePdf(path.join(root, 'source.pdf'));
    const edit = createPdfTools({ extraRoots: [root], onFileWritten: () => { throw Error('registration failed'); } })
      .find(entry => entry.name === 'edit_pdf')!;
    const result = await edit.execute({ action: 'extract_pages', input_path: 'source.pdf', output_path: 'final.pdf', pages: [1] }, context());
    const output = path.join(root, 'final.pdf');
    expect(result.isError).toBe(true);
    expect(result.content).toContain('registration failed');
    expect(result.observations?.fileChanges).toEqual([{ operation: 'create', sourcePath: output, beforeExists: false, afterExists: true, afterBytes: fs.statSync(output).size, binary: true, coverage: 'partial' }]);
  });

  it('uses the default render scale for out-of-range values without changing the selected page', async () => {
    await makePdf(path.join(root, 'source.pdf'), [300, 400]);
    const render = tool('pdf_render');
    const expected = await render.execute({ path: 'source.pdf', page: 2 }, context());
    for (const scale of [-1, 0, 0.1, 4, 100]) {
      const actual = await render.execute({ path: 'source.pdf', page: 2, scale }, context());
      expect(actual.isError).toBeFalsy();
      expect(actual.content).toBe(expected.content);
      expect(actual.images).toEqual(expected.images);
    }
    expect(written).toEqual([]);
  });

  it.each(['before the call', 'during rendering'] as const)('returns promptly when cancelled %s and renders the same source again', async (phase) => {
    // A page large enough that rendering takes a while in the engine process.
    const source = path.join(root, 'source.pdf');
    const document = await PDFDocument.create();
    document.addPage([10_000, 10_000]);
    fs.writeFileSync(source, await document.save());
    const original = fs.readFileSync(source);
    const controller = new AbortController();
    if (phase === 'before the call') controller.abort();
    else setTimeout(() => controller.abort(), 5);
    const render = tool('pdf_render');
    const request = { path: 'source.pdf', page: 1, scale: 3 };
    const cancelled = await render.execute(request, { ...context(), signal: controller.signal });
    expect(cancelled.isError).toBe(true);
    expect(cancelled.images?.length ?? 0).toBe(0);
    expect(cancelled.content.startsWith('E_TOOL_CALL_CANCELLED:')).toBe(true);

    const retry = await render.execute(request, context());
    expect(retry.isError).toBeFalsy();
    expect(JSON.parse(retry.content)).toMatchObject({ page: 1, page_count: 1 });
    expect(retry.images?.[0]?.mediaType).toBe('image/png');
    expect(fs.readFileSync(source)).toEqual(original);
  });
  it.each(['before the call', 'while the engine edits', 'after the engine returns'] as const)('publishes no PDF when stopped %s and edits the same source again', async (phase) => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source, [300, 400]);
    const original = fs.readFileSync(source);
    const runtime = await import('../../../../src/main/util/pdf-runtime');
    const engine = runtime.editPdfBytes;
    const controller = new AbortController();
    if (phase === 'before the call') controller.abort();
    const edit = vi.spyOn(runtime, 'editPdfBytes').mockImplementation(async (request, signal) => {
      if (phase === 'while the engine edits') {
        const pending = engine(request, signal);
        controller.abort();
        return pending;
      }
      const result = await engine(request, signal);
      controller.abort();
      return result;
    });
    const request = { action: 'extract_pages', input_path: 'source.pdf', output_path: 'final.pdf', pages: [2] };
    try {
      const cancelled = await tool('edit_pdf').execute(request, { ...context(), signal: controller.signal });
      expect(cancelled.isError).toBe(true);
      expect(cancelled.content.startsWith('E_TOOL_CALL_CANCELLED:')).toBe(true);
      expect(edit.mock.calls.map(([, signal]) => signal)).toEqual(phase === 'before the call' ? [] : [controller.signal]);
      expect(fs.readdirSync(root)).toEqual(['source.pdf']);
      expect(written).toEqual([]);
    } finally {
      edit.mockRestore();
    }

    const retry = await tool('edit_pdf').execute(request, context());
    expect(retry.isError).toBeFalsy();
    expect(written).toEqual([path.join(root, 'final.pdf')]);
    expect(fs.readFileSync(source)).toEqual(original);
  });

  it('gives concurrent edits to one output name separate files and frees the name afterwards', async () => {
    await makePdf(path.join(root, 'source.pdf'), [300, 400]);
    const extract = (page: number) => tool('edit_pdf').execute({
      action: 'extract_pages', input_path: 'source.pdf', output_path: 'final.pdf', pages: [page],
    }, context());
    const results = await Promise.all([extract(1), extract(2)]);
    expect(results.map(result => result.isError)).toEqual([undefined, undefined]);
    const outputs = results.map(result => JSON.parse(result.content.split('\n\n<file-renamed>')[0]).path as string);
    expect(new Set(outputs).size).toBe(2);
    expect(outputs.map(file => path.basename(file)).sort()).toEqual(['final-2.pdf', 'final.pdf']);
    for (const [index, file] of outputs.entries()) {
      const pdf = await PDFDocument.load(fs.readFileSync(file));
      expect(pdf.getPages().map(page => page.getWidth())).toEqual([[300], [400]][index]);
    }

    // Neither a finished nor a failed edit keeps the name reserved.
    expect((await tool('edit_pdf').execute({
      action: 'extract_pages', input_path: 'source.pdf', output_path: 'failed.pdf', pages: [9],
    }, context())).isError).toBe(true);
    for (const output_path of ['final.pdf', 'failed.pdf']) {
      const again = await tool('edit_pdf').execute({ action: 'extract_pages', input_path: 'source.pdf', output_path, pages: [1] }, context());
      expect(JSON.parse(again.content).path).toBe(path.join(root, output_path));
    }
  });

  // 2026-11-23: a PDF the user names elsewhere on the computer follows the access setting the
  // file tools follow; what an edit writes stays inside.
  it('reads a PDF elsewhere on the computer by the access setting, and writes only inside', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-pdf-elsewhere-'));
    const outside = path.join(elsewhere, 'quotas.pdf');
    await makePdf(outside, [300, 400]);
    try {
      access.mode = 'workspace_approval';
      const refused = await tool('pdf_render').execute({ path: outside, page: 1 }, context());
      expect(refused.isError).toBe(true);
      expect(String(refused.content)).toContain('Ask the user to attach it, or to allow files outside the workspace in Settings.');
      access.mode = 'all_files_approval';
      const rendered = await tool('pdf_render').execute({ path: outside, page: 1 }, context());
      expect(rendered.isError, String(rendered.content)).toBeFalsy();
      expect(rendered.images).toHaveLength(1);
      const extracted = await tool('edit_pdf').execute({ action: 'extract_pages', input_path: outside, output_path: 'mine.pdf', pages: [2] }, context());
      expect(extracted.isError, String(extracted.content)).toBeFalsy();
      expect(written).toEqual([path.join(root, 'mine.pdf')]);
      const besideIt = await tool('edit_pdf').execute({ action: 'extract_pages', input_path: outside, output_path: path.join(elsewhere, 'out.pdf'), pages: [1] }, context());
      expect(besideIt.isError).toBe(true);
      expect(fs.readdirSync(elsewhere)).toEqual(['quotas.pdf']);
    } finally {
      access.mode = null;
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('exposes edit_pdf and pdf_render', () => {
    expect(createPdfTools({}).map((entry) => entry.name)).toEqual(['edit_pdf', 'pdf_render']);
  });

  it('asks before rendering an in-scope sensitive PDF in Cautious mode', async () => {
    access.mode = 'workspace_approval';
    const directory = path.join(root, '.ssh');
    const source = path.join(directory, 'document.pdf');
    fs.mkdirSync(directory);
    await makePdf(source);
    const prompts: BashPermissionInfo[] = [];
    _setBroadcastForTest((_channel, payload) => {
      const prompt = payload as BashPermissionInfo;
      prompts.push(prompt);
      respond(prompt.request_id, 'deny');
    });
    try {
      const result = await tool('pdf_render').execute({ path: source, page: 1 }, context());
      expect(result.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(result.images).toBeUndefined();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({ subject: source, reasons: ['sensitive_path'] });
    } finally {
      access.mode = null;
      _setBroadcastForTest(null);
      _resetForTest();
    }
  });

  it('advertises action requirements and rejects fields from another PDF action', async () => {
    const edit = tool('edit_pdf');
    const schema = edit.inputSchema as any;
    expect(schema.properties.input_paths.description).toContain('Merge only');
    expect(schema.properties.input_path.description).toContain('except merge');
    expect(schema.properties.action.description).toContain('Overlay x/y/width/height are points');

    const rejected = await edit.execute({
      action: 'overlay_text',
      input_path: 'source.pdf',
      input_paths: ['wrong.pdf'],
      output_path: 'output.pdf',
      text: 'note',
    }, context());
    expect(rejected).toMatchObject({ isError: true });
    expect(rejected.content).toContain('edit_pdf(overlay_text) does not accept: input_paths');
  });

  it('explains rasterized text and rejects font selection before writing', async () => {
    const edit = tool('edit_pdf');
    for (const action of ['watermark', 'overlay_text']) {
      const result = await edit.execute({
        action, input_path: 'source.pdf', output_path: 'output.pdf', text: 'Note', font_family: 'Example',
      }, context());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('does not accept: font_family');
    }
    expect(written).toEqual([]);
    const schema = edit.inputSchema as any;
    expect(schema.properties.text.description).toContain('PNG');
    expect(schema.properties.font_size.description).toContain('6–240');
    expect(schema.properties.font_size).not.toHaveProperty('minimum');
    expect(schema.properties.font_size).not.toHaveProperty('maximum');
    await makePdf(path.join(root, 'source.pdf'));
    for (const size of [5, 241]) {
      const result = await edit.execute({
        action: 'overlay_text', input_path: 'source.pdf', output_path: 'output.pdf', text: 'Note', font_size: size,
      }, context());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('font_size must be between 6 and 240');
    }
    expect(written).toEqual([]);
    expect(schema.properties.font_size.description).toContain('fixed system font stack');
  });

  it('advertises required PDF page selections and the overlay text limit', async () => {
    const edit = tool('edit_pdf');
    const schema = edit.inputSchema as any;
    expect(schema.properties.pages.description).toMatch(/required for extract_pages and delete_pages/i);
    expect(schema.properties.text).toMatchObject({ maxLength: 2000 });
    await makePdf(path.join(root, 'source.pdf'), [300, 400]);
    for (const args of [{ action: 'extract_pages' }, { action: 'delete_pages' },
      { action: 'overlay_text', text: 'x'.repeat(2001) }]) {
      const result = await edit.execute({ input_path: 'source.pdf', output_path: 'output.pdf', ...args }, context());
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/non-empty integer array|text exceeds 2000/);
    }
    expect(written).toEqual([]);
    expect(fs.existsSync(path.join(root, 'output.pdf'))).toBe(false);
  });

  it.each([undefined, 'not-an-action'])('reports allowed PDF actions before writing for %s', async action => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source);
    const before = fs.readFileSync(source);
    const result = await tool('edit_pdf').execute({ action, input_path: 'source.pdf', output_path: 'output.pdf' }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toBe('E_BAD_INPUT: action must be one of: merge, extract_pages, delete_pages, reorder_pages, rotate_pages, watermark, overlay_text, overlay_image, fill_form, impose_pages');
    expect(written).toEqual([]);
    expect(fs.existsSync(path.join(root, 'output.pdf'))).toBe(false);
    expect(fs.readFileSync(source)).toEqual(before);
  });

  it('parses and renders documents only in the PDF engine process', () => {
    // The tools reach pdf-lib, pdfjs and the native canvas only through util/pdf-runtime.ts, whose
    // engine runs in another process (the cloud Worker's isolated service in the cloud).
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../../src/main/model/core-agent/pdf-tools.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/['"](pdf-lib|pdfjs-dist[^'"]*|@napi-rs\/canvas)['"]/);
    expect(source).toContain("from '../../util/pdf-runtime'");
  });

  it('merges PDFs in the requested order and reports the produced file', async () => {
    await makePdf(path.join(root, 'one.pdf'), [301]);
    await makePdf(path.join(root, 'two.pdf'), [401, 402]);

    const result = await tool('edit_pdf').execute({
      action: 'merge',
      input_paths: ['one.pdf', 'two.pdf'],
      output_path: 'merged.pdf',
    }, context());

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content);
    expect(payload).toMatchObject({ action: 'merge', page_count: 3, changed_pages: [1, 2, 3] });
    expect(written).toEqual([path.join(root, 'merged.pdf')]);
    const merged = await PDFDocument.load(fs.readFileSync(path.join(root, 'merged.pdf')));
    expect(merged.getPages().map((page) => page.getWidth())).toEqual([301, 401, 402]);
  });

  it('imposes booklet sides with selectable text and the original colour on each half', async () => {
    const document = await PDFDocument.create();
    const source = path.join(root, 'source.pdf');
    for (let n = 1; n <= 8; n++) {
      const page = document.addPage([100, 140]);
      page.drawRectangle({ x: 0, y: 120, width: 100, height: 20, color: rgb(n / 10, 0, 0) });
      page.drawText('Act' + n, { x: 10, y: 30, size: 12 });
    }
    const original = Buffer.from(await document.save());
    fs.writeFileSync(source, original);
    const result = await tool('edit_pdf').execute({
      action: 'impose_pages', input_path: source, output_path: 'print.pdf', page_order: [8, 1, 2, 7, 6, 3, 4, 5],
    }, context());
    expect(result.isError, result.content).toBeFalsy();
    expect(JSON.parse(result.content)).toMatchObject({ page_count: 4, changed_pages: [1, 2, 3, 4] });
    expect(written).toEqual([path.join(root, 'print.pdf')]);
    const { pdfBufferToPages } = await import('../../../../src/main/util/extract-pdf');
    const text = await pdfBufferToPages(fs.readFileSync(written[0]));
    expect(text.map(s => s.match(/Act\d/g))).toEqual([
      ['Act8', 'Act1'], ['Act2', 'Act7'], ['Act6', 'Act3'], ['Act4', 'Act5'],
    ]);
    for (const [i, reds] of [[204, 26], [51, 179], [153, 77], [102, 128]].entries()) {
      const image = await raster('print.pdf', i + 1);
      expect([image.canvas.width, image.canvas.height]).toEqual([200, 140]);
      for (const [half, red] of reds.entries()) {
        const pixel = image.getImageData(half * 100 + 50, 10, 1, 1).data;
        expect(Math.abs(pixel[0] - red)).toBeLessThanOrEqual(1);
        expect(pixel[1]).toBe(0);
      }
    }
    expect(fs.readFileSync(source)).toEqual(original);
  });

  it('preserves cropped, rotated views in a grid, including padding and an empty original page', async () => {
    const document = await PDFDocument.create();
    for (const angle of [0, 90, 180, 270]) {
      const page = document.addPage([120, 120]);
      page.setCropBox(10, 15, 80, 80);
      page.setRotation(degrees(angle));
      page.drawRectangle({ x: 0, y: 15, width: 40, height: 20, color: rgb(0, 0, 1) });
    }
    document.addPage([80, 80]);
    fs.writeFileSync(path.join(root, 'source.pdf'), await document.save());
    const result = await tool('edit_pdf').execute({
      action: 'impose_pages', input_path: 'source.pdf', output_path: 'grid.pdf',
      columns: 3, rows: 2, page_order: [1, 2, 0, 3, 5, 4],
    }, context());
    expect(result.isError, result.content).toBeFalsy();
    const sheet = await raster('grid.pdf', 1);
    expect([sheet.canvas.width, sheet.canvas.height]).toEqual([240, 160]);
    for (const [index, n] of [1, 2, 5, 3, 5, 4].entries()) {
      const page = await raster('source.pdf', n);
      const actual = sheet.getImageData(index % 3 * 80, index < 3 ? 0 : 80, 80, 80).data;
      expect(Buffer.from(actual).equals(Buffer.from(page.getImageData(0, 0, 80, 80).data))).toBe(true);
    }
  });

  it('fits mixed sizes proportionally on a fixed sheet through run_program, leaving unused cells blank', async () => {
    const document = await PDFDocument.create();
    for (const [w, h] of [[50, 100], [80, 40]]) {
      document.addPage([w, h]).drawRectangle({ x: 0, y: 0, width: w, height: h, color: rgb(0, 0, 0) });
    }
    fs.writeFileSync(path.join(root, 'source.pdf'), await document.save());
    const result = await runProgramWithTools([tool('edit_pdf')], `
      const r = await tools.edit_pdf({ action: 'impose_pages', input_path: 'source.pdf',
        output_path: 'out.pdf', columns: 3, width: 300, height: 100, page_order: [2, 1] });
      if (!r.ok) throw Error(r.content);
      json(r.artifacts);
    `, root);
    expect(result.isError, result.content).toBeFalsy();
    const sheet = await raster('out.pdf', 1);
    expect([sheet.canvas.width, sheet.canvas.height]).toEqual([300, 100]);
    const red = (x: number, y: number) => sheet.getImageData(x, y, 1, 1).data[0];
    expect([red(10, 10), red(10, 50), red(150, 10), red(110, 50), red(250, 50)]).toEqual([255, 0, 0, 255, 255]);
  });

  it('rejects ambiguous layouts, source overwrite and non-page content without publishing', async () => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source, [100, 100]);
    const original = fs.readFileSync(source);
    const edit = (args: Record<string, unknown>) => tool('edit_pdf').execute({
      action: 'impose_pages', input_path: 'source.pdf', output_path: 'out.pdf', page_order: [1, 2], ...args,
    }, context());
    for (const page_order of [undefined, [1], [1, 1], [1, 3], [1, -1, 2], [true, 2], [1, 2.5], Array(2001).fill(0)]) {
      expect((await edit({ page_order })).content).toContain('page_order');
    }
    for (const args of [{ rows: 0 }, { columns: 17 }, { rows: 1.5 }, { width: 50 }, { height: 100 },
      { width: 0, height: 10 }, { width: 14401, height: 40 }, { pages: [1] }]) {
      const rejected = await edit(args);
      expect(rejected.isError).toBe(true);
      expect(rejected.content).toMatch(/rows|columns|width|height|pages/);
    }
    expect((await edit({ output_path: 'source.pdf' })).content).toContain('E_SOURCE_OVERWRITE');
    expect(fs.readFileSync(source)).toEqual(original);
    expect(fs.readdirSync(root)).toEqual(['source.pdf']);
    const form = await PDFDocument.create();
    form.getForm().createCheckBox('sign').addToPage(form.addPage());
    fs.writeFileSync(source, await form.save());
    expect((await edit({ page_order: [1] })).content).toMatch(/annotation/i);
    expect(fs.readdirSync(root)).toEqual(['source.pdf']);
    expect(written).toEqual([]);
  });

  it('extracts, deletes, reorders, and rotates with 1-based page numbers', async () => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source, [301, 302, 303]);

    const extractedResult = await tool('edit_pdf').execute({
      action: 'extract_pages', input_path: source, output_path: 'extract.pdf', pages: [3, 1],
    }, context());
    expect(extractedResult.isError).toBeUndefined();
    const extracted = await PDFDocument.load(fs.readFileSync(path.join(root, 'extract.pdf')));
    expect(extracted.getPages().map((page) => page.getWidth())).toEqual([303, 301]);

    const deletedResult = await tool('edit_pdf').execute({
      action: 'delete_pages', input_path: source, output_path: 'delete.pdf', pages: [2],
    }, context());
    expect(deletedResult.isError).toBeUndefined();
    const deleted = await PDFDocument.load(fs.readFileSync(path.join(root, 'delete.pdf')));
    expect(deleted.getPages().map((page) => page.getWidth())).toEqual([301, 303]);

    const reorderedResult = await tool('edit_pdf').execute({
      action: 'reorder_pages', input_path: source, output_path: 'reorder.pdf', page_order: [2, 3, 1],
    }, context());
    expect(reorderedResult.isError).toBeUndefined();
    const reordered = await PDFDocument.load(fs.readFileSync(path.join(root, 'reorder.pdf')));
    expect(reordered.getPages().map((page) => page.getWidth())).toEqual([302, 303, 301]);

    const rotatedResult = await tool('edit_pdf').execute({
      action: 'rotate_pages', input_path: source, output_path: 'rotate.pdf', pages: [2], degrees: 90,
    }, context());
    expect(rotatedResult.isError).toBeUndefined();
    const rotated = await PDFDocument.load(fs.readFileSync(path.join(root, 'rotate.pdf')));
    expect(rotated.getPage(0).getRotation().angle).toBe(0);
    expect(rotated.getPage(1).getRotation().angle).toBe(90);
  });

  it('adds a CJK watermark and renders the changed page to an inline PNG', async () => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source);

    const edited = await tool('edit_pdf').execute({
      action: 'watermark',
      input_path: source,
      output_path: 'watermarked.pdf',
      text: '内部机密',
      pages: [1],
    }, context());
    expect(edited.isError).toBeUndefined();
    expect(fs.statSync(path.join(root, 'watermarked.pdf')).size).toBeGreaterThan(fs.statSync(source).size);

    const rendered = await tool('pdf_render').execute({ path: 'watermarked.pdf', page: 1, scale: 1 }, context());
    expect(rendered.isError).toBeUndefined();
    expect(JSON.parse(rendered.content)).toMatchObject({ page: 1, page_count: 1 });
    expect(rendered.images).toHaveLength(1);
    expect(Buffer.from(rendered.images![0].data, 'base64').subarray(0, 8))
      .toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it('creates a visibly changed overlay copy without removing extractable underlying text', async () => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source);
    const original = fs.readFileSync(source);
    const beforeRender = await tool('pdf_render').execute({ path: source, page: 1, scale: 1 }, context());
    expect(beforeRender.isError).toBeUndefined();
    const result = await tool('edit_pdf').execute({
      action: 'overlay_text', input_path: source, output_path: 'overlay.pdf', pages: [1],
      text: 'Replacement', x: 16, y: 96, width: 125, height: 26, background_color: '#ffffff',
    }, context());
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('does not remove or redact underlying PDF text');
    const output = path.join(root, 'overlay.pdf');
    expect(written).toEqual([output]);
    expect(fs.readFileSync(source)).toEqual(original);
    const { pdfBufferToPages } = await import('../../../../src/main/util/extract-pdf');
    expect(await pdfBufferToPages(fs.readFileSync(output))).toEqual(['page-1']);
    const afterRender = await tool('pdf_render').execute({ path: output, page: 1, scale: 1 }, context());
    expect(afterRender.isError).toBeUndefined();
    expect(afterRender.images?.[0]?.data).toBeTruthy();
    expect(afterRender.images?.[0]?.data).not.toEqual(beforeRender.images?.[0]?.data);
  });

  it('fills text and checkbox form fields', async () => {
    const source = path.join(root, 'form.pdf');
    const document = await PDFDocument.create();
    const page = document.addPage([400, 300]);
    const form = document.getForm();
    form.createTextField('customer_name').addToPage(page, { x: 40, y: 200, width: 180, height: 24 });
    form.createCheckBox('approved').addToPage(page, { x: 40, y: 150, width: 18, height: 18 });
    fs.writeFileSync(source, await document.save());

    const result = await tool('edit_pdf').execute({
      action: 'fill_form',
      input_path: source,
      output_path: 'filled.pdf',
      fields: { customer_name: 'Acme', approved: true },
    }, context());
    expect(result.isError).toBeUndefined();

    const filled = await PDFDocument.load(fs.readFileSync(path.join(root, 'filled.pdf')));
    expect(filled.getForm().getTextField('customer_name').getText()).toBe('Acme');
    expect(filled.getForm().getCheckBox('approved').isChecked()).toBe(true);
  });

  it('rejects source overwrite and invalid page operations', async () => {
    const source = path.join(root, 'source.pdf');
    await makePdf(source, [301, 302]);

    const overwrite = await tool('edit_pdf').execute({
      action: 'rotate_pages', input_path: source, output_path: source, pages: [1], degrees: 90,
    }, context());
    expect(overwrite.isError).toBe(true);
    expect(overwrite.content).toContain('E_SOURCE_OVERWRITE');

    const invalid = await tool('edit_pdf').execute({
      action: 'delete_pages', input_path: source, output_path: 'invalid.pdf', pages: [1, 2],
    }, context());
    expect(invalid.isError).toBe(true);
    expect(invalid.content).toContain('must leave at least one page');

    const original = await PDFDocument.load(fs.readFileSync(source));
    original.getPage(0).setRotation(degrees(0));
    expect(original.getPageCount()).toBe(2);
  });

  it('checks the combined 200 MiB PDF limit before reading any input, including repeated paths', async () => {
    const source = path.join(root, 'repeated.pdf');
    await makePdf(source);
    const stat = fs.statSync;
    let size = 100 * 1024 ** 2;
    // Change only the reported length so the accepted case runs a real merge of small PDFs.
    const probe = vi.spyOn(mutableFs, 'statSync').mockImplementation(((file: string, options?: any) => {
      const result = stat(file, options);
      return file === source ? Object.assign(result!, { size }) : result;
    }) as typeof fs.statSync);
    const read = vi.spyOn(mutableFs, 'readFileSync');
    const readAsync = vi.spyOn(mutableFs.promises, 'readFile');
    syncBuiltinESMExports();
    try {
      const merge = (output_path: string) => tool('edit_pdf').execute({
        action: 'merge', input_paths: [source, source], output_path,
      }, context());
      expect((await merge('exact.pdf')).isError).toBeFalsy();
      expect(written).toEqual([path.join(root, 'exact.pdf')]);
      read.mockClear();
      readAsync.mockClear();
      size++;
      const over = await merge('over.pdf');
      expect(over.content).toContain('E_PDF_LIMIT');
      expect(over.content).toContain('200 MB');
      expect(read.mock.calls.some(([file]) => file === source)).toBe(false);
      expect(readAsync.mock.calls.some(([file]) => file === source)).toBe(false);
      expect(fs.existsSync(path.join(root, 'over.pdf'))).toBe(false);
      size = 200 * 1024 ** 2;
      expect((await tool('pdf_render').execute({ path: source, page: 1 }, context())).isError).toBeFalsy();
      size++;
      expect((await tool('pdf_render').execute({ path: source, page: 1 }, context())).content).toContain('E_PDF_LIMIT');
    } finally {
      probe.mockRestore();
      read.mockRestore();
      readAsync.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('rejects oversized and excessive-page PDFs before producing an output', async () => {
    const oversized = path.join(root, 'oversized.pdf');
    fs.writeFileSync(oversized, '%PDF-1.7\n');
    fs.truncateSync(oversized, 200 * 1024 * 1024 + 1);

    const oversizedResult = await tool('edit_pdf').execute({
      action: 'rotate_pages',
      input_path: oversized,
      output_path: 'oversized-output.pdf',
      pages: [1],
      degrees: 90,
    }, context());

    expect(oversizedResult).toMatchObject({ isError: true });
    expect(oversizedResult.content).toContain('E_PDF_LIMIT');
    expect(fs.existsSync(path.join(root, 'oversized-output.pdf'))).toBe(false);

    const manyPages = path.join(root, 'many-pages.pdf');
    const document = await PDFDocument.create();
    for (let index = 0; index < 2_001; index += 1) document.addPage([10, 10]);
    fs.writeFileSync(manyPages, await document.save());

    const manyPagesResult = await tool('edit_pdf').execute({
      action: 'rotate_pages',
      input_path: manyPages,
      output_path: 'many-pages-output.pdf',
      pages: [1],
      degrees: 90,
    }, context());

    expect(manyPagesResult).toMatchObject({ isError: true });
    expect(manyPagesResult.content).toContain('2000-page processing limit');
    expect(fs.existsSync(path.join(root, 'many-pages-output.pdf'))).toBe(false);
  });

  it('caps rendered PDF pages by both dimension and total pixel budget', async () => {
    const source = path.join(root, 'large-page.pdf');
    const document = await PDFDocument.create();
    document.addPage([10_000, 10_000]);
    fs.writeFileSync(source, await document.save());

    const rendered = await tool('pdf_render').execute({
      path: source,
      page: 1,
      scale: 3,
    }, context());

    expect(rendered.isError).toBeUndefined();
    const payload = JSON.parse(rendered.content);
    expect(payload.width).toBeLessThanOrEqual(4096);
    expect(payload.height).toBeLessThanOrEqual(4096);
    expect(payload.width * payload.height).toBeLessThanOrEqual(8 * 1024 * 1024 + 4096);
  });
});
