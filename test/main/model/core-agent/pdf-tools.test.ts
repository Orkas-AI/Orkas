import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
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
    expect(result.content).toBe('E_BAD_INPUT: action must be one of: merge, extract_pages, delete_pages, reorder_pages, rotate_pages, watermark, overlay_text, overlay_image, fill_form');
    expect(written).toEqual([]);
    expect(fs.existsSync(path.join(root, 'output.pdf'))).toBe(false);
    expect(fs.readFileSync(source)).toEqual(before);
  });

  it('keeps heavyweight PDF and canvas runtimes behind execution-time imports', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../../src/main/model/core-agent/pdf-tools.ts'),
      'utf8',
    );
    expect(source).toContain("import type { PDFDocument as PdfDocument } from 'pdf-lib';");
    expect(source).toContain("pdfLibPromise = import('pdf-lib')");
    expect(source).toContain("canvasPromise = import('@napi-rs/canvas')");
    expect(source).not.toMatch(/^import\s+\{[^;]+\}\s+from ['"]pdf-lib['"];?$/m);
    expect(source).not.toMatch(/^import\s+\{[^;]+\}\s+from ['"]@napi-rs\/canvas['"];?$/m);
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

  it('rejects oversized and excessive-page PDFs before producing an output', async () => {
    const oversized = path.join(root, 'oversized.pdf');
    fs.writeFileSync(oversized, '%PDF-1.7\n');
    fs.truncateSync(oversized, 128 * 1024 * 1024 + 1);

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
