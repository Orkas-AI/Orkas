import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markProgrammaticToolCallState } from '../../../../src/core-agent/src/tools/run-program';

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

const h = vi.hoisted(() => ({
  engineAvailable: true,
  workspace: '',
  attachments: '',
  runOfficeCli: vi.fn(),
  closeOfficeFile: vi.fn(),
  renderOfficePageToPng: vi.fn(),
  countWordPreviewPages: vi.fn(),
}));

vi.mock('../../../../src/main/features/user_workspace', () => ({
  getWorkspacePath: () => h.workspace,
}));
vi.mock('../../../../src/main/util/project-layout', () => ({
  chatAttachmentDirForConversation: () => h.attachments,
}));
vi.mock('../../../../src/main/features/office/office_engine', () => {
  class MockOfficeCliError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    OfficeCliError: MockOfficeCliError,
    OFFICECLI_DEFAULT_MAX_OUTPUT_BYTES: 16 * 1024 * 1024,
    OFFICECLI_DEFAULT_TIMEOUT_MS: 60_000,
    officeCliAvailable: () => h.engineAvailable,
    runOfficeCli: (...args: unknown[]) => h.runOfficeCli(...args),
    closeOfficeFile: (...args: unknown[]) => h.closeOfficeFile(...args),
  };
});
vi.mock('../../../../src/main/features/office/office_page_renderer', () => ({
  renderOfficePageToPng: (...args: unknown[]) => h.renderOfficePageToPng(...args),
  countWordPreviewPages: (...args: unknown[]) => h.countWordPreviewPages(...args),
}));
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../../src/main/util/log-redact', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/util/log-redact')>(),
  logPathRef: (value: unknown) => String(value),
  maskId: (value: unknown) => String(value),
}));

import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';
import { OfficeCliError } from '../../../../src/main/features/office/office_engine';
import { OfficeCreationJournal, OfficeCreationStateError } from '../../../../src/main/features/office/office_creation';
import { wrapToolWithCap } from '../../../../src/main/util/tool-result-cap';
import { unassessedTextCollision } from '../../../../src/main/features/office/pptx_text_collision';
import { runProgramWithTools } from '../../../helpers/programmatic-tools';
import * as officeLocks from '../../../../src/main/util/locks';

describe('Office built-in tools', () => {
  let tmpDir = '';
  let onFileWritten: ReturnType<typeof vi.fn<(absPath: string) => void>>;
  let produced: Set<string>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-office-tools-'));
    h.workspace = path.join(tmpDir, 'workspace with spaces');
    h.attachments = path.join(tmpDir, 'attachments');
    fs.mkdirSync(h.workspace, { recursive: true });
    fs.mkdirSync(h.attachments, { recursive: true });
    h.engineAvailable = true;
    h.runOfficeCli.mockReset();
    h.closeOfficeFile.mockReset();
    h.renderOfficePageToPng.mockReset();
    h.renderOfficePageToPng.mockResolvedValue(Buffer.from('png-bytes'));
    h.countWordPreviewPages.mockReset();
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'create' && args[1]) {
        fs.mkdirSync(path.dirname(args[1]), { recursive: true });
        fs.writeFileSync(args[1], 'created-office-file');
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    h.closeOfficeFile.mockResolvedValue(undefined);
    produced = new Set<string>();
    onFileWritten = vi.fn((absPath: string) => { produced.add(path.resolve(absPath)); });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function tools() {
    return createOfficeTools({
      userId: 'user-1',
      cid: 'conversation-1',
      onFileWritten,
      hasProducedPath: (absPath) => produced.has(path.resolve(absPath)),
      creationStateDir: path.join(tmpDir, 'office-creation-state'),
    });
  }

  function getTool(name: string) {
    const found = tools().find((tool) => tool.name === name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  }

  it('advertises the native DOCX header/footer creation boundary', () => {
    const definition = getTool('edit_office').inputSchema as any;
    const fields = definition.properties.operations.items.properties;
    expect(fields.type.description).toMatch(/DOCX[^.]*header\/footer/);
    expect(fields.parent.description).toMatch(/header\/footer: "\/"/);
    expect(fields.props.description).toMatch(/header\/footer: text\/align/);
  });

  it('advertises the requester-confirmed footnote, chart range and title wording (2026-12-05)', () => {
    const edit = getTool('edit_office').inputSchema as any;
    const fields = edit.properties.operations.items.properties;
    expect(fields.type.description).toMatch(/DOCX[^.]*\bfootnote\b/);
    expect(fields.parent.description).toMatch(/footnote: cited paragraph.*\/body\/tbl\[1\]\/tr\[2\]\/tc\[3\]\/p\[1\]/i);
    expect(fields.props.description).toMatch(/footnote: text/i);
    const chart = (getTool('create_xlsx').inputSchema as any).properties.sheets.items.properties.charts.items.properties;
    expect(chart.dataRange.description).toBe(
      'Value columns with their header row, e.g. "Trend!B1:C32"; headers name series. Keep the category column out; pass it as categories.');
    expect(chart.categories.description).toBe(
      'Category-label cells excluding the header, one per data row in dataRange (e.g. "Trend!A2:A32" for "Trend!B1:C32").');
    expect((getTool('create_docx').inputSchema as any).properties.title.description).toBe(
      'Optional Heading 1 inserted before paragraphs; do not repeat it as a paragraph.');
  });

  // 2026-12-05 PptMaker baseline: every new deck sent shape valign "mid"
  // and lost a whole creation batch; the engine values are now listed.
  it('lists the alignment values the engine accepts for slide shapes and workbook cells', () => {
    const shape = (getTool('create_pptx').inputSchema as any).properties.slides.items.properties.shapes.items.properties;
    expect(shape.valign.enum).toEqual(['top', 'center', 'bottom']);
    expect(shape.align.enum).toEqual(['left', 'center', 'right', 'justify']);
    const cell = (getTool('create_xlsx').inputSchema as any).properties.sheets.items.properties.rows.items.items.properties;
    expect(cell.valign.enum).toEqual(['top', 'center', 'bottom']);
    expect(cell.halign.enum).toEqual(['left', 'center', 'right', 'justify']);
  });

  it('advertises the OfficeCLI table style names and open value formats without narrowing the schema', () => {
    const style = (getTool('create_pptx').inputSchema as any).properties.slides.items.properties.tables.items.properties.style;
    expect(style).toEqual({
      type: 'string',
      description: 'Table style: medium1..4, light1..3, dark1..2, none, compound names (e.g. medium3-accent4), or a style GUID in braces.',
    });
  });

  function ctx(overrides: Record<string, unknown> = {}) {
    return { workingDir: h.workspace, state: {}, ...overrides } as any;
  }

  // A run_program child call, which still receives the JSON node tree.
  function programCtx() {
    return ctx({ state: markProgrammaticToolCallState({}) });
  }

  it('refuses malformed, out-of-scope and stale append probes before native execution', async () => {
    const file = path.join(h.workspace, 'report.xlsx');
    const outside = path.join(tmpDir, 'outside.xlsx');
    fs.writeFileSync(file, 'workbook revision used by this preflight test');
    fs.writeFileSync(outside, 'another workbook');
    const action = 'verify_append';
    const revision = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
    const probe = {
      artifact_revision: revision,
      cells: [{ cell: '/Data/B3', value: 15 }],
      checks: [{ cell: '/Totals/A2', expected_delta: 15 }],
    };
    const review = getTool('office_review');
    const malformed = await review.execute({ action, path: file, append_probe: {
      ...probe, cells: [{ cell: '/Data/B3', value: 15, formula: '1+2' }],
    } }, ctx());
    expect(malformed.isError).toBe(true);
    expect(malformed.content).toContain('literal');
    const unrelated = await review.execute({ action: 'check', path: file, append_probe: probe }, ctx());
    expect(unrelated.isError).toBe(true);
    expect(unrelated.content).toContain('append_probe');
    const outsideResult = await review.execute({ action, path: outside, append_probe: probe }, ctx());
    expect(outsideResult.isError).toBe(true);
    expect(outsideResult.content).toContain('E_PATH_OUT_OF_SCOPE');

    const stale = await review.execute({ action, path: file, append_probe: {
      ...probe, artifact_revision: '0000000000000000',
    } }, ctx());
    expect(JSON.parse(stale.content)).toMatchObject({ status: 'unverified', reason: 'revision_changed', artifact_revision: revision });
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('keeps the append probe within programmatic workspace-read scope', async () => {
    const file = path.join(h.workspace, 'report.xlsx');
    const outside = path.join(tmpDir, 'outside.xlsx');
    fs.writeFileSync(file, 'workbook revision used by this preflight test');
    fs.writeFileSync(outside, 'another workbook');
    const probe = {
      artifact_revision: '0000000000000000',
      cells: [{ cell: '/Data/B3', value: 15 }],
      checks: [{ cell: '/Totals/A2', expected_delta: 15 }],
    };
    const result = await runProgramWithTools([getTool('office_review')], `
      const request = {action:"verify_append", path:${JSON.stringify(file)}, append_probe:${JSON.stringify(probe)}};
      const inside = await tools.office_review(request);
      const outside = await tools.office_review({...request, path:${JSON.stringify(outside)}});
      json({inside:JSON.parse(inside.content).status, outside:outside.ok});
    `, h.workspace);
    expect(result.isError, result.content).not.toBe(true);
    expect(result.content).toContain('"inside":"unverified","outside":false');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it.each([
    ['create_docx', { path: 'report.docx', paragraphs: [{ text: 'Quarterly report' }] }],
    ['create_xlsx', { path: 'report.xlsx', sheets: [{ name: 'Report', rows: [['Revenue', 42]] }] }],
    ['create_pptx', { path: 'report.pptx', slides: [{ title: 'Quarterly report' }] }],
    ['edit_office', { path: 'source.docx', output_path: 'report.docx', preview: true,
      operations: [{ action: 'set', path: '/body/p[1]', props: { text: 'Quarterly report' } }] }],
  ] as const)('delivers %s through a program with its native preview available to the next model round', async (name, input) => {
    const source = path.join(h.workspace, 'source.docx');
    fs.writeFileSync(source, 'user-owned-source');
    const result = await runProgramWithTools([getTool(name)], `
      const document = await tools.${name}(${JSON.stringify(input)});
      if (!document.ok) throw Error(document.content);
      if (document.artifacts.length !== 1) throw Error('Missing committed file');
      json(document.artifacts[0]);
      text('Document prepared for review.');
    `, h.workspace);
    expect(result.isError).not.toBe(true);
    expect(onFileWritten).toHaveBeenCalledTimes(1);
    const finalPath = onFileWritten.mock.calls[0][0];
    expect(fs.existsSync(finalPath)).toBe(true);
    expect(result.content).toContain(JSON.stringify({ path: path.basename(finalPath), operation: 'create', exists: true, bytes: fs.statSync(finalPath).size, hash: 'sha256:' + createHash('sha256').update(fs.readFileSync(finalPath)).digest('hex') }));
    expect(result.content).toContain('"changed_files":{"total":1');
    expect(fs.readFileSync(source, 'utf8')).toBe('user-owned-source');
    const images = result.requests[1].messages.flatMap((message: any) =>
      Array.isArray(message.content) ? message.content.flatMap((block: any) =>
        block.type === 'tool_result' ? block.images ?? [] : []) : []);
    expect(images).toEqual([expect.objectContaining({ data: Buffer.from('png-bytes').toString('base64'), mediaType: 'image/png' })]);
  });

  function creationReceipt(result: { content: string }) {
    const receipt = /<office-creation>(.+)<\/office-creation>/.exec(result.content)?.[1];
    expect(receipt).toBeDefined();
    return JSON.parse(receipt!);
  }

  function atomicRejection(options: { stdin: string }, code = 'invalid_value', rolledBack = true, error = 'Rejected parameter') {
    const operations = JSON.parse(options.stdin);
    return { code: 1, stderr: '', stdout: JSON.stringify({ success: false, data: {
      results: operations.map((_: unknown, index: number) => ({ index,
        success: index !== operations.length - 1,
        ...(index === operations.length - 1 ? { code, error } : {}),
      })),
      summary: { total: operations.length, executed: operations.length, succeeded: operations.length - 1,
        failed: 1, skipped: 0, atomicRolledBack: rolledBack },
    } }) };
  }

  it.each([true, false])('identifies the authored Mermaid field only after a confirmed rollback (%s)', async (rolledBack) => {
    const rect = { x: '1in', y: '1in', width: '8in', height: '4in' };
    const source = 'flowchart LR\\nA[Start] --> B[End]';
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      fs.writeFileSync(args[1], 'private-candidate');
      return { code: 0, stdout: '', stderr: '' };
    }).mockImplementationOnce((_args: string[], options: { stdin: string }) =>
      atomicRejection(options, 'invalid_value', rolledBack, 'diagram has no nodes'));
    const result = await getTool('create_pptx').execute({
      path: 'flowchart.pptx', preview: false, slides: [
        { title: 'Start' },
        null,
        { diagrams: [{ ...rect, mermaid: 'flowchart LR; A --> B' }, { ...rect, mermaid: source }] },
      ],
    }, ctx());
    expect(result.isError).toBe(true);
    const pathHint = 'slides[2].diagrams[1].mermaid';
    if (rolledBack) {
      expect(result.content).toContain(pathHint);
      expect(result.content).toContain('actual line breaks between Mermaid statements');
    } else {
      expect(result.content).not.toContain(pathHint);
    }
    expect(creationReceipt(result)).toMatchObject({ retry_available: rolledBack });
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(h.workspace, 'flowchart.pptx'))).toBe(false);
  });

  it.each([
    { content: { paragraphs: [{ text: 'Keep me' }, { style: 'Heading2' }] }, field: 'paragraphs[1].text' },
    { content: { paragraphs: [null] }, field: 'paragraphs[0]' },
    { content: { tables: [{ rows: 'not a grid' }] }, field: 'tables[0].rows' },
    { content: { tables: [{ rows: [['Keep me'], null] }] }, field: 'tables[0].rows[1]' },
    { content: { tables: [{ rows: [['Revenue', { value: 42 }]] }] }, field: 'tables[0].rows[0][1]' },
    { content: { tables: [{ rows: [[['nested']]] }] }, field: 'tables[0].rows[0][0]' },
    { content: { images: [null] }, field: 'images[0]' },
    { content: { images: [{ width: '2in' }] }, field: 'images[0].src' },
    { content: { paragraphs: { text: 'Expected an array' } }, field: 'paragraphs' },
  ])('rejects a DOCX with malformed $field before creating or reserving it', async ({ content, field }) => {
    const input = { path: 'correctable.docx', preview: false };
    const result = await getTool('create_docx').execute({ ...input, ...content }, ctx());
    if (field === 'paragraphs') expect(JSON.parse(result.content).message).toContain('array of objects with a text string');
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ code: 'E_BAD_INPUT',
      issues: expect.arrayContaining([expect.objectContaining({ field })]),
    });
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tmpDir, 'office-creation-state'))).toBe(false);
    expect(fs.readdirSync(h.workspace)).toEqual([]);
    const corrected = await getTool('create_docx').execute({ ...input, paragraphs: [{ text: 'Restored' }] }, ctx());
    expect(creationReceipt(corrected)).toMatchObject({ attempt: 1, publication: 'published' });
  });

  it('creates intentional blank DOCX content and preserves empty cells alongside text', async () => {
    const blank = await getTool('create_docx').execute({ path: 'blank.docx', preview: false }, ctx());
    expect(creationReceipt(blank)).toMatchObject({ publication: 'published' });
    const filled = await getTool('create_docx').execute({ path: 'filled.docx', preview: false,
      paragraphs: [{ text: '' }, { text: 'Body' }], tables: [{ rows: [[null, ''], [42, 'Cell']] }],
    }, ctx());
    expect(creationReceipt(filled)).toMatchObject({ publication: 'published' });
    const batch = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    expect(JSON.parse(batch![1].stdin)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'p', props: { text: '' } }),
      expect.objectContaining({ type: 'p', props: { text: 'Body' } }),
      expect.objectContaining({ type: 'table', props: { rows: '2', cols: '2' } }),
      expect.objectContaining({ path: '/body/table[1]/tr[2]/tc[2]/p[1]', props: { text: 'Cell' } }),
    ]));
  });

  it.each([null, ''])('explains how to start an initial creation when retry_of is %j', async retry_of => {
    const input = { path: 'initial.docx', preview: false, paragraphs: [{ text: 'Report' }] };
    const blocked = await getTool('create_docx').execute({ ...input, retry_of }, ctx());
    expect(blocked).toMatchObject({ isError: true, content: expect.stringMatching(/omit.*retry_of/i) });
    expect(blocked.content).not.toContain('<office-creation>');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(fs.readdirSync(h.workspace)).toEqual([]);
    const first = await getTool('create_docx').execute(input, ctx());
    expect(creationReceipt(first)).toMatchObject({ attempt: 1, publication: 'published' });
  });

  // A rejected initial document is recoverable; a deleted delivered document
  // is not. Observe actual final files and native dispatches, not just receipts.
  it.each([
    ['create_docx', 'invalid_value'], ['create_xlsx', 'invalid_value'], ['create_pptx', 'invalid_value'],
    ['create_pptx', 'unsupported_type'],
    // Authoring rejections beyond a bad value (2026-12-05): a missing sheet,
    // slide, parent or source file and a missing or unknown property/argument.
    ['create_xlsx', 'not_found'], ['create_docx', 'not_found'], ['create_pptx', 'not_found'],
    ['create_xlsx', 'path_not_found'], ['create_docx', 'invalid_path'], ['create_pptx', 'file_not_found'],
    ['create_pptx', 'missing_property'], ['create_xlsx', 'missing_argument'], ['create_docx', 'invalid_argument'],
    ['create_xlsx', 'unsupported_property'], ['create_docx', 'unsupported_properties'],
  ])('%s permits one corrected unpublished %s attempt across factory rebuilds', async (name, code) => {
    const extension = name.slice('create_'.length);
    const initial = { path: `recovery.${extension}`, preview: false,
      paragraphs: [{ text: 'Original' }], sheets: [{ name: 'Sheet1', rows: [['Original']] }],
      slides: [{ title: 'Original' }] };
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      fs.writeFileSync(args[1], 'private-candidate');
      return { code: 0, stdout: '', stderr: '' };
    }).mockImplementationOnce((_args: string[], options: { stdin: string }) => atomicRejection(options, code));
    const first = await getTool(name).execute(initial, ctx());
    const failed = creationReceipt(first);
    expect(failed).toMatchObject({ publication: 'not_published', retry_available: true });
    expect(fs.existsSync(path.join(h.workspace, initial.path))).toBe(false);
    const beforeCorrection = h.runOfficeCli.mock.calls.length;
    for (const retry_of of [null, '']) {
      const omittedId = await getTool(name).execute({ ...initial, retry_of }, ctx());
      expect(omittedId).toMatchObject({ isError: true, content: expect.stringContaining('E_OFFICE_RETRY_NOT_ALLOWED') });
      expect(creationReceipt(omittedId)).toMatchObject({ operation_id: failed.operation_id,
        publication: 'not_published', retry_available: true, attempt: 1 });
    }
    expect(h.runOfficeCli.mock.calls).toHaveLength(beforeCorrection);
    const differentPath = await getTool(name).execute({ ...initial, path: `different.${extension}`, retry_of: null }, ctx());
    expect(differentPath.isError).toBe(true);
    expect(differentPath.content).not.toContain(failed.operation_id);
    const corrected = { ...initial, paragraphs: [{ text: 'Corrected' }],
      sheets: [{ name: 'Sheet1', rows: [['Corrected']] }], slides: [{ title: 'Corrected' }],
      retry_of: failed.operation_id };
    if (name === 'create_docx') {
      const invalidCorrection = await getTool(name).execute({ ...corrected, paragraphs: [null] }, ctx());
      expect(invalidCorrection.isError).toBe(true);
      expect(JSON.parse(invalidCorrection.content)).toMatchObject({ code: 'E_BAD_INPUT' });
      expect(h.runOfficeCli.mock.calls).toHaveLength(beforeCorrection);
    }
    const recovered = await getTool(name).execute(corrected, ctx());
    expect(recovered.isError).toBeUndefined();
    expect(creationReceipt(recovered)).toMatchObject({ operation_id: failed.operation_id,
      publication: 'published', retry_available: false, attempt: 2 });
    expect(fs.readFileSync(path.join(h.workspace, initial.path), 'utf8')).toBe('created-office-file');
    const calls = h.runOfficeCli.mock.calls.length;
    const published = await getTool(name).execute({ ...corrected, retry_of: null }, ctx());
    expect(published.isError).toBe(true);
    expect(published.content).not.toContain('"retry_available":true');
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    fs.unlinkSync(path.join(h.workspace, initial.path));
    const resurrected = await getTool(name).execute(corrected, ctx());
    expect(resurrected.isError).toBe(true);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.existsSync(path.join(h.workspace, initial.path))).toBe(false);
  });

  it.each(['create_docx', 'create_xlsx', 'create_pptx'])('%s preserves a late independent file appearing during private construction', async name => {
    const requested = `late-file.${name.slice('create_'.length)}`;
    const final = path.join(h.workspace, requested);
    const native = h.runOfficeCli.getMockImplementation()!;
    h.runOfficeCli.mockImplementation(async (args: string[], options: unknown) => {
      const result = await native(args, options);
      // An outside writer is not coordinated by the app's in-process file lock.
      if (args[0] === 'create') fs.writeFileSync(final, 'late-independent-bytes');
      return result;
    });
    const result = await getTool(name).execute({ path: requested, preview: false,
      paragraphs: [{ text: 'New document' }], sheets: [{ name: 'Sheet1', rows: [['New workbook']] }],
      slides: [{ title: 'New deck' }],
    }, ctx());
    expect(fs.readFileSync(final, 'utf8')).toBe('late-independent-bytes');
    expect(result.isError).toBeUndefined();
    expect(onFileWritten).toHaveBeenCalledTimes(1);
    const published = onFileWritten.mock.calls[0][0];
    expect(published).not.toBe(final);
    expect(fs.readFileSync(published, 'utf8')).toBe('created-office-file');
    expect(h.closeOfficeFile.mock.calls.some(([file]) => file === final)).toBe(false);
  });

  it.each(['docx', 'xlsx', 'pptx'])('preserves a late independent %s edit-copy destination', async extension => {
    const source = path.join(h.workspace, `source.${extension}`);
    const destination = path.join(h.workspace, `copy.${extension}`);
    fs.writeFileSync(source, 'source-bytes');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') {
        fs.writeFileSync(args[1], 'edited-bytes');
        fs.writeFileSync(destination, 'independent-bytes');
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const result = await getTool('edit_office').execute({ path: source, output_path: destination,
      operations: [{ action: 'set', path: '/body/p[1]', props: { text: 'Updated' } }],
    }, ctx());
    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(source, 'utf8')).toBe('source-bytes');
    expect(fs.readFileSync(destination, 'utf8')).toBe('independent-bytes');
    const published = onFileWritten.mock.calls[0][0];
    expect(published).not.toBe(destination);
    expect(fs.readFileSync(published, 'utf8')).toBe('edited-bytes');
  });

  it('preserves an independent replacement of a prior owned Word output during construction', async () => {
    const final = path.join(h.workspace, 'owned.docx');
    fs.writeFileSync(final, 'prior-owned-bytes'); produced.add(final);
    const native = h.runOfficeCli.getMockImplementation()!;
    h.runOfficeCli.mockImplementation(async (args: string[], options: unknown) => {
      const result = await native(args, options);
      if (args[0] === 'create') {
        const replacement = path.join(h.workspace, 'outside.docx');
        fs.writeFileSync(replacement, 'independent-replacement');
        fs.renameSync(replacement, final);
      }
      return result;
    });
    const result = await getTool('create_docx').execute({ path: final, preview: false, paragraphs: [{ text: 'New word' }] }, ctx());
    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(final, 'utf8')).toBe('independent-replacement');
    expect(fs.readFileSync(onFileWritten.mock.calls[0][0], 'utf8')).toBe('created-office-file');
  });

  it('survives a collision after journal binding without retaining false ownership of the occupied suffix', async () => {
    const final = path.join(h.workspace, 'raced.pptx');
    fs.writeFileSync(final, 'original-user-file');
    const bind = OfficeCreationJournal.prototype.bindFinal;
    let occupied = '';
    vi.spyOn(OfficeCreationJournal.prototype, 'bindFinal').mockImplementation(async function (operation, selected) {
      await bind.call(this, operation, selected);
      if (!occupied) { occupied = selected; fs.writeFileSync(selected, 'external-race'); }
    });
    const result = await getTool('create_pptx').execute({ path: final, preview: false, slides: [{ title: 'New deck' }] }, ctx());
    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(final, 'utf8')).toBe('original-user-file');
    expect(fs.readFileSync(occupied, 'utf8')).toBe('external-race');
    const published = onFileWritten.mock.calls[0][0];
    expect(published).not.toBe(occupied);
    expect(fs.readFileSync(published, 'utf8')).toBe('created-office-file');
    fs.unlinkSync(occupied);
    const independent = await getTool('create_pptx').execute({ path: occupied, preview: false, slides: [{ title: 'Independent deck' }] }, ctx());
    expect(independent.isError).toBeUndefined();
    expect(fs.existsSync(occupied)).toBe(true);
    fs.unlinkSync(published);
    expect((await getTool('create_pptx').execute({ path: published, preview: false, slides: [{ title: 'Do not replay' }] }, ctx())).isError).toBe(true);
  });

  it('bounds a continuous external publication collision without replacing any outside file or replaying native creation', async () => {
    const bind = OfficeCreationJournal.prototype.bindFinal;
    const outside = new Set<string>();
    vi.spyOn(OfficeCreationJournal.prototype, 'bindFinal').mockImplementation(async function (operation, selected) {
      await bind.call(this, operation, selected);
      outside.add(selected); fs.writeFileSync(selected, 'outside-file');
    });
    const result = await getTool('create_pptx').execute({ path: 'busy.pptx', preview: false, slides: [{ title: 'One deck' }] }, ctx());
    expect(result.isError).toBe(true);
    expect(outside.size).toBeGreaterThan(1);
    expect(outside.size).toBeLessThanOrEqual(100);
    for (const file of outside) expect(fs.readFileSync(file, 'utf8')).toBe('outside-file');
    expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1);
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(creationReceipt(result)).toMatchObject({ publication: 'unknown', retry_available: false });
  });

  it('preserves an outside replacement while waiting for the prior owned output lock', async () => {
    const file = path.join(h.workspace, 'queued.docx');
    fs.writeFileSync(file, 'prior-owned'); produced.add(file);
    const owner = officeLocks.fileEditLock;
    const release = await owner(file).acquire();
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(officeLocks, 'fileEditLock').mockImplementation(abs => {
      const handle = owner(abs);
      if (abs === file) {
        const acquire = handle.acquire.bind(handle);
        handle.acquire = priority => { entered(); return acquire(priority); };
      }
      return handle;
    });
    const pending = getTool('create_docx').execute({ path: file, preview: false, paragraphs: [{ text: 'New draft' }] }, ctx());
    try {
      await waiting;
      const outside = path.join(h.workspace, 'outside-queued.docx');
      fs.writeFileSync(outside, 'outside-during-lock-wait');
      fs.renameSync(outside, file);
    } finally { release(); }
    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('outside-during-lock-wait');
    const published = onFileWritten.mock.calls[0][0];
    expect(published).not.toBe(file);
    expect(fs.readFileSync(published, 'utf8')).toBe('created-office-file');
  });

  // Requester decision 2026-12-05: a mistyped image path ended the deck because
  // the refusal carried no receipt, and the creation Skills never call again
  // without one. A refusal before dispatch now carries a receipt but, like every
  // input-only refusal, spends no attempt: the corrected call is the first dispatch.
  const refusals = [
    ['create_pptx', 'E_OFFICE_IMAGE', { slides: [{ title: 'Launch', images: [{ src: 'missing.png' }] }] },
      { slides: [{ title: 'Launch', images: [{ src: 'photo.png' }] }] }],
    ['create_docx', 'E_OFFICE_IMAGE', { paragraphs: [{ text: 'Launch' }], images: [{ src: 'missing.png' }] },
      { paragraphs: [{ text: 'Launch' }], images: [{ src: 'photo.png' }] }],
    ['create_xlsx', 'E_BAD_INPUT', { rows: [['Launch']] }, { sheets: [{ name: 'Sheet1', rows: [['Launch']] }] }],
  ] as const;
  const photo = () => fs.writeFileSync(path.join(h.workspace, 'photo.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));

  it.each(refusals)('%s returns a correctable receipt when it refuses %s before dispatch', async (name, code, refused, correct) => {
    photo();
    const target = `before.${name.slice('create_'.length)}`;
    const calls = h.runOfficeCli.mock.calls.length;
    const first = await getTool(name).execute({ path: target, preview: false, ...refused }, ctx());
    expect(first).toMatchObject({ isError: true, content: expect.stringContaining(code) });
    const receipt = creationReceipt(first);
    expect(receipt).toMatchObject({ publication: 'not_published', retry_available: true, attempt: 1 });
    // Refused again, even as the named correction, it keeps the same receipt.
    const again = await getTool(name).execute({ path: target, preview: false, ...refused, retry_of: receipt.operation_id }, ctx());
    expect(creationReceipt(again)).toEqual(receipt);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    const recovered = await getTool(name).execute({ path: target, preview: false, ...correct, retry_of: receipt.operation_id }, ctx());
    expect(recovered.isError, recovered.content).toBeUndefined();
    expect(creationReceipt(recovered)).toMatchObject({ operation_id: receipt.operation_id,
      publication: 'published', retry_available: false, attempt: 1 });
  });

  it.each(refusals)('%s still accepts the corrected call sent again after refusing %s', async (name, _code, refused, correct) => {
    photo();
    const target = `resent.${name.slice('create_'.length)}`;
    const refusal = creationReceipt(await getTool(name).execute({ path: target, preview: false, ...refused }, ctx()));
    const resent = await getTool(name).execute({ path: target, preview: false, ...correct }, ctx());
    expect(resent.isError, resent.content).toBeUndefined();
    expect(creationReceipt(resent)).toMatchObject({ publication: 'published', attempt: 1 });
    expect(creationReceipt(resent).operation_id).not.toBe(refusal.operation_id);
  });

  it('does not issue a new correction receipt when preflight rejects a retry at a renamed path', async () => {
    const create = getTool('create_pptx');
    const slides = [{ title: 'Launch', images: [{ src: 'missing.png' }] }];
    const initial = creationReceipt(await create.execute({ path: 'original.pptx', slides }, ctx()));
    const renamed = await create.execute({ path: 'renamed.pptx', slides, retry_of: initial.operation_id }, ctx());
    expect(renamed.content).toContain('E_OFFICE_IMAGE');
    expect(renamed.content).not.toContain('<office-creation>');
    const corrected = await create.execute({ path: 'original.pptx', preview: false,
      slides: [{ title: 'Launch' }], retry_of: initial.operation_id }, ctx());
    expect(creationReceipt(corrected)).toMatchObject({ operation_id: initial.operation_id, publication: 'published', attempt: 1 });
  });

  it('keeps the single engine correction when that correction is refused before dispatch', async () => {
    photo();
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      fs.writeFileSync(args[1], 'private-candidate');
      return { code: 0, stdout: '', stderr: '' };
    }).mockImplementationOnce((_args: string[], options: { stdin: string }) => atomicRejection(options, 'invalid_value'));
    const input = { path: 'engine.pptx', preview: false, slides: [{ title: 'Launch' }] };
    const rejected = creationReceipt(await getTool('create_pptx').execute(input, ctx()));
    expect(rejected).toMatchObject({ retry_available: true, attempt: 1 });
    const refused = await getTool('create_pptx').execute({ ...input, retry_of: rejected.operation_id,
      slides: [{ title: 'Launch', images: [{ src: 'missing.png' }] }] }, ctx());
    expect(refused.content).toContain('E_OFFICE_IMAGE');
    expect(creationReceipt(refused)).toEqual(rejected);
    const corrected = await getTool('create_pptx').execute({ ...input, retry_of: rejected.operation_id,
      slides: [{ title: 'Launch', images: [{ src: 'photo.png' }] }] }, ctx());
    expect(creationReceipt(corrected)).toMatchObject({ operation_id: rejected.operation_id, publication: 'published', attempt: 2 });
  });

  it('does not resurrect a successfully created deck without a retry reference, including its collision-safe path', async () => {
    fs.writeFileSync(path.join(h.workspace, 'delivered.pptx'), 'user-source');
    const input = { path: 'delivered.pptx', slides: [{ title: 'Delivered' }], preview: false };
    const first = await getTool('create_pptx').execute(input, ctx());
    expect(first.isError).toBeUndefined();
    const delivered = path.join(h.workspace, 'delivered-2.pptx');
    fs.unlinkSync(delivered);
    const calls = h.runOfficeCli.mock.calls.length;
    for (const target of ['delivered.pptx', 'delivered-2.pptx']) {
      const repeated = await getTool('create_pptx').execute({ ...input, path: target }, ctx());
      expect(repeated.isError).toBe(true);
      expect(creationReceipt(repeated)).toMatchObject({ publication: 'published', retry_available: false });
    }
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.readFileSync(path.join(h.workspace, 'delivered.pptx'), 'utf8')).toBe('user-source');
    expect(fs.existsSync(delivered)).toBe(false);
  });

  it('consumes correction before dispatch and cannot reset it through another failure or a renamed retry', async () => {
    const input = { path: 'twice.xlsx', sheets: [{ name: 'Sheet1', rows: [['Original']] }], preview: false };
    h.runOfficeCli.mockImplementation(async (args: string[], options: { stdin: string }) => {
      if (args[0] === 'create') fs.writeFileSync(args[1], 'private');
      return args[0] === 'batch'
        ? atomicRejection(options)
        : { code: 0, stdout: '', stderr: '' };
    });
    const failed = creationReceipt(await getTool('create_xlsx').execute(input, ctx()));
    const calls = h.runOfficeCli.mock.calls.length;
    for (const retry of [{ ...input }, { ...input, retry_of: failed.operation_id }, { ...input, retry_of: 'forged' },
      { ...input, path: 'renamed.xlsx', retry_of: failed.operation_id }]) {
      expect((await getTool('create_xlsx').execute(retry, ctx())).isError).toBe(true);
    }
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    const corrected = { ...input, sheets: [{ name: 'Sheet1', rows: [['Changed']] }], retry_of: failed.operation_id };
    const results = await Promise.all([getTool('create_xlsx').execute(corrected, ctx()), getTool('create_xlsx').execute(corrected, ctx())]);
    expect(results.every(result => result.isError)).toBe(true);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls + 2);
    expect(creationReceipt(await getTool('create_xlsx').execute({ ...corrected, sheets: [{ name: 'Sheet1', rows: [['Third']] }] }, ctx())))
      .toMatchObject({ retry_available: false, attempt: 2 });
    expect(fs.existsSync(path.join(h.workspace, input.path))).toBe(false);
  });

  it('withholds correction after an unclassified failure even when no output file exists', async () => {
    h.runOfficeCli.mockRejectedValueOnce(new OfficeCliError('E_OFFICE_STDIN', 'unclassified native failure'));
    const input = { path: 'unknown.docx', paragraphs: [{ text: 'Draft' }], preview: false };
    const first = creationReceipt(await getTool('create_docx').execute(input, ctx()));
    expect(first).toMatchObject({ publication: 'unknown', retry_available: false });
    const calls = h.runOfficeCli.mock.calls.length;
    expect((await getTool('create_docx').execute({ ...input, retry_of: first.operation_id }, ctx())).isError).toBe(true);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.existsSync(path.join(h.workspace, input.path))).toBe(false);
  });

  it.each([
    ['create_docx', { path: 'interrupted.docx', paragraphs: [{ text: 'Draft' }] }],
    ['create_xlsx', { path: 'interrupted.xlsx', sheets: [{ name: 'Summary', rows: [['Draft']] }] }],
    ['create_pptx', { path: 'interrupted.pptx', slides: [{ title: 'Draft' }] }],
  ] as const)('%s permits explicit recovery of a timed-out private creation with unchanged input', async (name, content) => {
    const input = { ...content, preview: false };
    h.runOfficeCli.mockRejectedValueOnce(new OfficeCliError('E_OFFICE_TIMEOUT', 'native operation timed out'));
    const initial = await getTool(name).execute(input, ctx());
    expect(initial.isError).toBe(true);
    const receipt = creationReceipt(initial);
    expect(receipt).toMatchObject({ publication: 'not_published', retry_available: true, attempt: 1 });
    expect(fs.readdirSync(h.workspace)).toEqual([]);
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
    const recovered = await getTool(name).execute({ ...input, retry_of: receipt.operation_id }, ctx());
    expect(recovered.isError, recovered.content).toBeUndefined();
    expect(creationReceipt(recovered)).toMatchObject({ publication: 'published', retry_available: false, attempt: 2, operation_id: receipt.operation_id });
    expect(fs.readFileSync(path.join(h.workspace, input.path), 'utf8')).toBe('created-office-file');
    expect(onFileWritten).toHaveBeenCalledTimes(1);
  });

  it('allows a later explicit create after Stop without overwriting an independent file', async () => {
    const input = { path: 'stopped.xlsx', sheets: [{ name: 'Summary', rows: [['Draft']] }], preview: false };
    const controller = new AbortController();
    h.closeOfficeFile.mockImplementationOnce(async () => { controller.abort(); });
    const initial = await getTool('create_xlsx').execute(input, ctx({ signal: controller.signal }));
    expect(initial.isError).toBe(true);
    expect(creationReceipt(initial)).toMatchObject({ publication: 'not_published', retry_available: true });
    expect(fs.readdirSync(h.workspace)).toEqual([]);
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1);
    const target = path.join(h.workspace, input.path);
    fs.writeFileSync(target, 'independent-file');
    // Even output belonging to other work in the same conversation must survive.
    produced.add(target);
    const recovered = await getTool('create_xlsx').execute(input, ctx());
    expect(recovered.isError, recovered.content).toBeUndefined();
    expect(fs.readFileSync(target, 'utf8')).toBe('independent-file');
    expect(fs.readFileSync(path.join(h.workspace, 'stopped-2.xlsx'), 'utf8')).toBe('created-office-file');
    expect(onFileWritten).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a file arriving while an interrupted creation is retried', async () => {
    const input = { path: 'arrival.pptx', slides: [{ title: 'Draft' }], preview: false };
    h.runOfficeCli.mockRejectedValueOnce(new OfficeCliError('E_OFFICE_ABORTED', 'stopped'));
    const first = creationReceipt(await getTool('create_pptx').execute(input, ctx()));
    const target = path.join(h.workspace, input.path);
    const native = h.runOfficeCli.getMockImplementation()!;
    h.runOfficeCli.mockImplementationOnce(async (args: string[], options: unknown) => {
      fs.writeFileSync(target, 'arriving-user-file');
      return native(args, options);
    });
    const retry = await getTool('create_pptx').execute({ ...input, retry_of: first.operation_id }, ctx());
    expect(retry.isError).toBe(true);
    expect(retry.content).toContain('E_OFFICE_OUTPUT_CONFLICT');
    expect(fs.readFileSync(target, 'utf8')).toBe('arriving-user-file');
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('recovers after cancellation immediately after binding a collision-safe name', async () => {
    const input = { path: 'bound.xlsx', sheets: [{ name: 'Summary', rows: [['Draft']] }], preview: false };
    const original = path.join(h.workspace, input.path);
    const suffix = path.join(h.workspace, 'bound-2.xlsx');
    fs.writeFileSync(original, 'user-original');
    const controller = new AbortController();
    const bind = OfficeCreationJournal.prototype.bindFinal;
    vi.spyOn(OfficeCreationJournal.prototype, 'bindFinal').mockImplementationOnce(async function (operation, finalPath) {
      await bind.call(this, operation, finalPath);
      expect(finalPath).toBe(suffix);
      controller.abort();
    });
    const initial = await getTool('create_xlsx').execute(input, ctx({ signal: controller.signal }));
    expect(creationReceipt(initial)).toMatchObject({ publication: 'not_published', retry_available: true });
    expect(fs.existsSync(suffix)).toBe(false);
    fs.writeFileSync(suffix, 'user-new');
    const recovered = await getTool('create_xlsx').execute(input, ctx());
    expect(recovered.isError, recovered.content).toBeUndefined();
    expect(fs.readFileSync(original, 'utf8')).toBe('user-original');
    expect(fs.readFileSync(suffix, 'utf8')).toBe('user-new');
    expect(fs.readFileSync(path.join(h.workspace, 'bound-3.xlsx'), 'utf8')).toBe('created-office-file');
    expect(onFileWritten).toHaveBeenCalledTimes(1);
  });

  it('does not reset the existing one-retry budget when a correction is interrupted', async () => {
    const input = { path: 'spent.xlsx', sheets: [{ name: 'Summary', rows: [['Draft']] }], preview: false };
    h.runOfficeCli.mockRejectedValueOnce(new OfficeCliError('E_OFFICE_TIMEOUT', 'timed out'))
      .mockRejectedValueOnce(new OfficeCliError('E_OFFICE_ABORTED', 'stopped'));
    const first = creationReceipt(await getTool('create_xlsx').execute(input, ctx()));
    const second = creationReceipt(await getTool('create_xlsx').execute({ ...input, retry_of: first.operation_id }, ctx()));
    expect(second).toMatchObject({ publication: 'not_published', retry_available: false, attempt: 2 });
    for (const retry of [input, { ...input, retry_of: first.operation_id }]) {
      expect((await getTool('create_xlsx').execute(retry, ctx())).isError).toBe(true);
    }
    expect(h.runOfficeCli).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(h.workspace)).toEqual([]);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('does not authorize recovery when an interruption cannot be recorded durably', async () => {
    const input = { path: 'unrecorded.docx', paragraphs: [{ text: 'Draft' }], preview: false };
    h.runOfficeCli.mockRejectedValueOnce(new OfficeCliError('E_OFFICE_TIMEOUT', 'timed out'));
    vi.spyOn(OfficeCreationJournal.prototype, 'finish').mockRejectedValueOnce(new OfficeCreationStateError());
    const result = await getTool('create_docx').execute(input, ctx());
    const receipt = creationReceipt(result);
    expect(receipt).toMatchObject({ publication: 'unknown', retry_available: false });
    expect((await getTool('create_docx').execute(input, ctx())).isError).toBe(true);
    expect((await getTool('create_docx').execute({ ...input, retry_of: receipt.operation_id }, ctx())).isError).toBe(true);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(h.workspace)).toEqual([]);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  // 2026-12-05 (requester decision, production H20261119-14): a JPEG saved
  // as .png used to be refused before creation and PptMaker had no way to
  // rename it. The deck now embeds a private correctly named copy.
  it('embeds a JPEG named .png from a private correctly named copy and leaves the source untouched', async () => {
    const jpeg = Buffer.from(
      '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYwLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAE0AAQEAAAAAAAAAAAAAAAAAAAAHAQEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCABAAEADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCOAN/SwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAH/2Q==',
      'base64',
    );
    fs.writeFileSync(path.join(h.workspace, 'picture.png'), jpeg);
    const batch = h.runOfficeCli.getMockImplementation()!;
    const dispatched: string[] = [];
    h.runOfficeCli.mockImplementation(async (args: string[], options: { stdin: string }) => {
      if (args[0] === 'batch') {
        const src = (JSON.parse(options.stdin) as Array<{ props?: { src?: string } }>)
          .map(op => op.props?.src).find(Boolean)!;
        dispatched.push(src);
        expect(fs.readFileSync(src)).toEqual(jpeg);
      }
      return batch(args, options);
    });

    const result = await getTool('create_pptx').execute({
      path: 'draft.pptx', preview: false, slides: [{ title: 'Example', images: [{ src: 'picture.png' }] }],
    }, ctx());

    expect(result.isError, result.content).toBeUndefined();
    expect(dispatched).toHaveLength(1);
    expect(path.extname(dispatched[0])).toBe('.jpg');
    expect(path.dirname(dispatched[0])).not.toBe(h.workspace);
    expect(fs.existsSync(path.dirname(dispatched[0]))).toBe(false);
    expect(fs.readFileSync(path.join(h.workspace, 'picture.png'))).toEqual(jpeg);
    expect(onFileWritten).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(h.workspace, 'draft.pptx'))).toBe(true);
  });

  it('sends correctly named and unrecognized images unchanged', async () => {
    fs.writeFileSync(path.join(h.workspace, 'photo.jpg'), Buffer.from([255, 216, 255, 224, 0, 16]));
    fs.writeFileSync(path.join(h.workspace, 'scan.png'), Buffer.from('not an image signature'));
    const batch = h.runOfficeCli.getMockImplementation()!;
    const sources: string[] = [];
    h.runOfficeCli.mockImplementation(async (args: string[], options: { stdin: string }) => {
      if (args[0] === 'batch') {
        for (const op of JSON.parse(options.stdin) as Array<{ props?: { src?: string } }>) {
          if (op.props?.src) sources.push(op.props.src);
        }
      }
      return batch(args, options);
    });
    const result = await getTool('create_pptx').execute({ path: 'plain.pptx', preview: false,
      slides: [{ title: 'Photos', images: [{ src: 'photo.jpg' }, { src: 'scan.png' }] }] }, ctx());
    expect(result.isError, result.content).toBeUndefined();
    expect(sources).toEqual([path.join(h.workspace, 'photo.jpg'), path.join(h.workspace, 'scan.png')]);
  });

  it.each([
    'untyped', 'not-rolled-back', 'wrong-error', 'incomplete',
    'io-error', 'access-denied', 'invalid-document', 'uncoded', 'mixed',
  ])('does not infer correction authority from a %s native failure', async shape => {
    const codes: Record<string, string | null> = {
      'wrong-error': 'internal_error', 'io-error': 'io_error', 'access-denied': 'access_denied',
      'invalid-document': 'invalid_document', uncoded: null, mixed: 'not_found',
    };
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      fs.writeFileSync(args[1], 'private');
      return { code: 0, stdout: '', stderr: '' };
    }).mockImplementationOnce((_args: string[], options: { stdin: string }) => {
      if (shape === 'untyped') return { code: 1, stdout: 'invalid_value; atomic: no changes were applied', stderr: '' };
      const result = atomicRejection(options, (shape in codes ? codes[shape] : 'invalid_value') as string, shape !== 'not-rolled-back');
      if (shape === 'incomplete' || shape === 'mixed') {
        const json = JSON.parse(result.stdout);
        if (shape === 'incomplete') json.data.results = [];
        else {
          // An authoring rejection does not certify a batch whose other failed row is an engine fault.
          expect(json.data.results.length).toBeGreaterThan(1);
          json.data.results[0] = { index: 0, success: false, code: 'internal_error', error: 'Engine fault' };
          json.data.summary.failed = 2;
          json.data.summary.succeeded = json.data.results.length - 2;
        }
        result.stdout = JSON.stringify(json);
      }
      return result;
    });
    const input = { path: 'unverified.pptx', slides: [{ title: 'Draft' }], preview: false };
    const failed = creationReceipt(await getTool('create_pptx').execute(input, ctx()));
    expect(failed).toMatchObject({ retry_available: false, publication: 'unknown' });
    const calls = h.runOfficeCli.mock.calls.length;
    expect((await getTool('create_pptx').execute({ ...input, slides: [{ title: 'Changed' }], retry_of: failed.operation_id }, ctx())).isError).toBe(true);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.existsSync(path.join(h.workspace, input.path))).toBe(false);
  });

  // Successful publication is independently useful even when subsequent
  // bookkeeping fails. Keep the error and no-replay boundary as well as bytes.
  it.each(['create_docx', 'create_xlsx', 'create_pptx'])('%s registers a saved file before a publication-record failure', async name => {
    const finish = OfficeCreationJournal.prototype.finish;
    vi.spyOn(OfficeCreationJournal.prototype, 'finish').mockImplementation(async function (operation, status) {
      if (status === 'published') throw new OfficeCreationStateError();
      return finish.call(this, operation, status);
    });
    const input = { path: `retained.${name.slice('create_'.length)}`, preview: false,
      paragraphs: [{ text: 'Retained content' }], sheets: [{ name: 'Sheet1', rows: [['Retained content']] }],
      slides: [{ title: 'Retained content' }] };
    const output = path.join(h.workspace, input.path);
    const result = await getTool(name).execute(input, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_OFFICE_CREATION_STATE_UNAVAILABLE');
    expect(creationReceipt(result)).toMatchObject({ publication: 'published', retry_available: false, artifact_path: output });
    expect(fs.readFileSync(output, 'utf8')).toBe('created-office-file');
    expect(result.observations?.fileChanges).toEqual([{ operation: 'create', sourcePath: output, beforeExists: false, afterExists: true, afterBytes: fs.statSync(output).size, binary: true, coverage: 'partial' }]);
    expect(onFileWritten).toHaveBeenCalledExactlyOnceWith(output);
    expect([...produced]).toEqual([output]);
    const calls = h.runOfficeCli.mock.calls.length;
    expect((await getTool(name).execute(input, ctx())).isError).toBe(true);
    fs.unlinkSync(output);
    expect((await getTool(name).execute(input, ctx())).isError).toBe(true);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.existsSync(output)).toBe(false);
  });

  it('retains publication when a later callback removes the output before the success receipt can be built', async () => {
    onFileWritten.mockImplementationOnce((file: string) => fs.unlinkSync(file));
    const input = { path: 'lost-after-publish.pptx', slides: [{ title: 'Published' }], preview: false };
    const first = await getTool('create_pptx').execute(input, ctx());
    expect(first.isError).toBe(true);
    expect(creationReceipt(first)).toMatchObject({ publication: 'published', retry_available: false });
    expect(first.observations?.fileChanges).toBeUndefined();
    const calls = h.runOfficeCli.mock.calls.length;
    expect((await getTool('create_pptx').execute(input, ctx())).isError).toBe(true);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.existsSync(path.join(h.workspace, input.path))).toBe(false);
  });

  it('preserves a file that appeared after rejection, even if another tool registered it as conversation-produced', async () => {
    const input = { path: 'arrived.xlsx', sheets: [{ name: 'Sheet1', rows: [['Initial']] }], preview: false };
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      fs.writeFileSync(args[1], 'private'); return { code: 0, stdout: '', stderr: '' };
    }).mockImplementationOnce((_args: string[], options: { stdin: string }) => atomicRejection(options));
    const first = creationReceipt(await getTool('create_xlsx').execute(input, ctx()));
    const arrived = path.join(h.workspace, input.path);
    fs.writeFileSync(arrived, 'newer-independent-file'); produced.add(arrived);
    const retry = await getTool('create_xlsx').execute({ ...input,
      sheets: [{ name: 'Sheet1', rows: [['Corrected']] }], retry_of: first.operation_id }, ctx());
    expect(retry.isError).toBeUndefined();
    expect(fs.readFileSync(arrived, 'utf8')).toBe('newer-independent-file');
    expect(fs.readFileSync(path.join(h.workspace, 'arrived-2.xlsx'), 'utf8')).toBe('created-office-file');
    expect(creationReceipt(retry).operation_id).toBe(first.operation_id);
  });

  it('preserves Word replacement and independent workbooks while keeping their creation identities separate', async () => {
    const word = { path: 'editable.docx', paragraphs: [{ text: 'First' }], preview: false };
    const first = await getTool('create_docx').execute(word, ctx());
    const second = await getTool('create_docx').execute({ ...word, paragraphs: [{ text: 'Second' }] }, ctx());
    expect(second.isError).toBeUndefined();
    expect(creationReceipt(second).operation_id).not.toBe(creationReceipt(first).operation_id);
    for (const name of ['report-a.xlsx', 'report-b.xlsx']) {
      const result = await getTool('create_xlsx').execute({ path: name, sheets: [{ name: 'Sheet1', rows: [[name]] }], preview: false }, ctx());
      expect(result.isError).toBeUndefined();
      expect(fs.existsSync(path.join(h.workspace, name))).toBe(true);
    }
  });

  it('refuses new writes when retained creation evidence is corrupt or unavailable', async () => {
    const input = { path: 'retained.pptx', slides: [{ title: 'Delivered' }], preview: false };
    const first = await getTool('create_pptx').execute(input, ctx());
    const state = path.join(tmpDir, 'office-creation-state');
    fs.writeFileSync(path.join(state, `operation-${creationReceipt(first).operation_id}.json`), '{corrupt');
    fs.unlinkSync(path.join(h.workspace, input.path));
    const calls = h.runOfficeCli.mock.calls.length;
    expect((await getTool('create_pptx').execute(input, ctx())).content).toContain('E_OFFICE_CREATION_STATE_UNAVAILABLE');
    const unavailable = path.join(tmpDir, 'not-a-directory');
    fs.writeFileSync(unavailable, 'regular-file');
    const tool = createOfficeTools({ userId: 'user-1', creationStateDir: unavailable }).find(tool => tool.name === 'create_pptx')!;
    expect((await tool.execute({ ...input, path: 'new.pptx' }, ctx())).isError).toBe(true);
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.existsSync(path.join(h.workspace, 'new.pptx'))).toBe(false);
  });

  it('reserves initial work before awaiting native completion, so a rebuilt caller cannot duplicate it', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      entered(); await blocked; fs.writeFileSync(args[1], 'one-deck');
      return { code: 0, stdout: '', stderr: '' };
    });
    const input = { path: 'in-flight.pptx', slides: [{ title: 'One deck' }], preview: false };
    const first = getTool('create_pptx').execute(input, ctx());
    await started;
    const duplicate = await getTool('create_pptx').execute(input, ctx());
    expect(duplicate.isError).toBe(true);
    expect(creationReceipt(duplicate)).toMatchObject({ publication: 'unknown', retry_available: false });
    release();
    expect((await first).isError).toBeUndefined();
    expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1);
    expect(fs.readFileSync(path.join(h.workspace, input.path), 'utf8')).toBe('one-deck');
  });

  it('does not expose Office tools without a user-scoped workspace', () => {
    expect(createOfficeTools()).toEqual([]);
    expect(tools().map((tool) => tool.name)).toEqual([
      'create_docx',
      'create_xlsx',
      'create_pptx',
      'office_read',
      'edit_office',
      'office_review',
    ]);
  });

  it('keeps create-tool preview defaults in parameter contracts instead of top-level descriptions', () => {
    for (const name of ['create_docx', 'create_xlsx'] as const) {
      const tool = getTool(name);
      const schema = tool.inputSchema as any;
      expect(tool.description).not.toContain('preview=false');
      expect(schema.properties.preview.description).toContain('default true');
    }
  });

  it('enforces engine availability before spawning OfficeCLI', async () => {
    h.engineAvailable = false;
    const missing = await getTool('create_docx').execute({ path: 'report.docx' }, ctx());
    expect(missing).toMatchObject({ isError: true });
    expect(missing.content).toContain('E_OFFICE_ENGINE_MISSING');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('rejects missing, wrong-extension, and outside-scope output paths', async () => {
    const docx = getTool('create_docx');
    await expect(docx.execute({}, ctx())).resolves.toMatchObject({ isError: true });
    const wrong = await docx.execute({ path: 'report.xlsx' }, ctx());
    expect(wrong.content).toContain('requires a `.docx` path');
    const outside = await docx.execute({ path: path.join(tmpDir, 'outside.docx') }, ctx());
    expect(outside.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('creates docx/xlsx/pptx through argv arrays and always closes the resident file', async () => {
    const controller = new AbortController();
    const docx = await getTool('create_docx').execute({
      path: 'out/report.docx',
      title: 'Status',
      paragraphs: [{ text: 'Works on Windows and macOS' }],
      preview: false,
    }, ctx({ signal: controller.signal }));
    const xlsx = await getTool('create_xlsx').execute({
      path: 'out/data.xlsx',
      sheets: [{ name: 'Sheet1', rows: [['OS', 'status'], ['Windows', 'ok']] }],
      preview: false,
    }, ctx());
    const pptx = await getTool('create_pptx').execute({
      path: 'out/deck.pptx',
      slides: [{ title: 'Cross-platform', body: 'No shell quoting required' }],
      preview: false,
    }, ctx());

    expect(docx.isError).toBeUndefined();
    expect(xlsx.isError).toBeUndefined();
    expect(pptx.isError).toBeUndefined();
    expect(docx.content).toContain('(2 paragraphs)');
    expect(xlsx.content).toContain('(4 cells)');
    expect(pptx.content).toContain('(1 slide)');
    const report = path.join(h.workspace, 'out', 'report.docx');
    const data = path.join(h.workspace, 'out', 'data.xlsx');
    const deck = path.join(h.workspace, 'out', 'deck.pptx');
    const expectedRevision = createHash('sha256').update('created-office-file').digest('hex').slice(0, 16);
    for (const [result, artifactPath] of [[docx, report], [xlsx, data], [pptx, deck]] as const) {
      const receipt = /<office-artifact>(.+)<\/office-artifact>/.exec(result.content)?.[1];
      expect(receipt).toBeDefined();
      expect(JSON.parse(receipt!)).toEqual({
        artifact_path: artifactPath,
        artifact_revision: expectedRevision,
      });
    }
    const createCalls = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create');
    expect(createCalls.map(([args]) => path.basename(args[1]))).toEqual([
      'report.docx',
      'data.xlsx',
      'deck.pptx',
    ]);
    for (const [args, options] of createCalls) {
      expect(path.basename(path.dirname(args[1]))).toMatch(/^\.orkas-office-create-/);
      expect(options.cwd).toBe(path.dirname(args[1]));
    }
    expect(createCalls[0][1]).toEqual(expect.objectContaining({ signal: controller.signal }));
    expect(h.runOfficeCli.mock.calls.every(([args]) => Array.isArray(args))).toBe(true);
    expect(h.closeOfficeFile).toHaveBeenCalledWith(report, path.dirname(report));
    expect(h.closeOfficeFile).toHaveBeenCalledWith(data, path.dirname(data));
    expect(h.closeOfficeFile).toHaveBeenCalledWith(deck, path.dirname(deck));
    expect(onFileWritten.mock.calls.map(([file]) => file)).toEqual([report, data, deck]);
  });

  it('exposes native editable XLSX charts and emits them in the initial create batch', async () => {
    const tool = getTool('create_xlsx');
    const schema = tool.inputSchema as any;
    expect(tool.description).toContain('native charts');
    expect(schema).toMatchObject({
      additionalProperties: false,
      required: ['path', 'sheets'],
    });
    expect(Object.keys(schema.properties)).toEqual(['path', 'retry_of', 'sheets', 'preview']);
    const sheetProps = schema.properties.sheets.items.properties;
    expect(sheetProps.rows.description).toMatch(/one.*array.*per row/i);
    expect(sheetProps.rows.items.items.properties.merge.description).toMatch(/"false".*anchor/i);
    const cellObjectSchema = sheetProps.rows.items.items;
    const cellProps = cellObjectSchema.properties;
    const chartProps = sheetProps.charts.items.properties;
    expect(cellProps).toEqual(expect.objectContaining({
      formula: expect.any(Object),
      format: expect.any(Object),
      fill: expect.any(Object),
      'font.color': expect.any(Object),
      merge: expect.any(Object),
      type: expect.any(Object),
    }));
    expect(chartProps.type.enum).toContain('line');
    expect(chartProps).toEqual(expect.objectContaining({
      dataRange: expect.any(Object),
      categories: expect.any(Object),
      anchor: expect.any(Object),
      axismin: expect.any(Object),
      secondaryaxis: expect.any(Object),
      combotypes: expect.any(Object),
    }));

    const result = await tool.execute({
      path: 'out/charted.xlsx',
      sheets: [{
        name: 'Sheet1',
        rows: [
          [{ value: '日期', bold: true, fill: '#D9EAF7' }, '销售额'],
          ['7月1日', 120],
          ['7月2日', { formula: 'SUM(B2:B2)', format: '#,##0' }],
        ],
        columns: [{ name: 'A', width: '18' }],
        charts: [{
          type: 'line',
          dataRange: 'Sheet1!B1:B3',
          categories: 'Sheet1!A2:A3',
          title: '销售趋势',
          anchor: 'D2:L18',
          axismin: 0,
        }],
      }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('(6 cells)');
    const batchCall = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    const operations = JSON.parse(batchCall?.[1]?.stdin as string);
    expect(operations).toContainEqual({
      command: 'set', path: '/Sheet1/A1', props: { value: '日期', bold: 'true', fill: '#D9EAF7' },
    });
    expect(operations).toContainEqual({
      command: 'set', path: '/Sheet1/B3', props: { formula: 'SUM(B2:B2)', numberformat: '#,##0' },
    });
    expect(operations).toContainEqual({
      command: 'add', parent: '/Sheet1', type: 'column', props: { name: 'A', width: '18' },
    });
    expect(operations.at(-2)).toEqual({
      command: 'add',
      parent: '/Sheet1',
      type: 'chart',
      props: {
        chartType: 'line',
        dataRange: 'Sheet1!B1:B3',
        categories: 'Sheet1!A2:A3',
        title: '销售趋势',
        anchor: 'D2:L18',
        axismin: '0',
      },
    });
    expect(operations.at(-1)).toEqual({
      command: 'set',
      path: '/Sheet1/chart[1]',
      props: { axismin: '0' },
    });
  });

  it('rejects retired flat XLSX input before OfficeCLI or publication', async () => {
    const tool = getTool('create_xlsx');
    for (const input of [
      { path: 'retired.xlsx', rows: [['old']] },
      { path: 'mixed.xlsx', sheets: [{ name: 'Current', rows: [['ok']] }], rows: [['old']] },
    ]) expect((await tool.execute(input, ctx())).isError).toBe(true);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('exposes PPTX visual controls and emits native charts in the initial create batch', async () => {
    const tool = getTool('create_pptx');
    const schema = tool.inputSchema as any;
    const slideProps = schema.properties.slides.items.properties;
    expect(tool.description).toContain('editable PPTX');
    expect(tool.description).toContain('charts/diagrams are native');
    expect(slideProps.shapes.items.properties.gradient).toBeDefined();
    expect(slideProps.shapes.items.properties.margin).toBeDefined();
    expect(slideProps.shapes.items.properties.shadow).toMatchObject({
      type: ['string', 'boolean'],
    });
    expect(slideProps.shapes.items.properties.shadow.description).toContain('preset names are unsupported');
    // 2026-12-05 retest: both rounds sent crop as a word (vertical/horizontal)
    // and the retry sent cropLeft 0.12 for 12%, so the description names the
    // unit by example and the comma forms by position.
    expect(slideProps.images.description).toContain('percent of the image, 0-100 (12 = 12%)');
    expect(slideProps.images.description).toContain('"N", "V,H" or "L,T,R,B"');
    expect(slideProps.charts.description).toContain('anchor: x,y,width,height lengths');
    expect(slideProps.charts.description).toContain('gridlines: hex color');
    expect(slideProps.charts.description).toMatch(/shapes\[\]\.text.*cite external data/);
    expect(slideProps.charts.items.properties.type.enum).toContain('waterfall');
    expect(slideProps.tables.items.properties.headerFill).toBeDefined();

    const imagePath = path.join(h.attachments, 'hero.png');
    fs.writeFileSync(imagePath, 'png');
    const result = await tool.execute({
      path: 'out/designed.pptx',
      slides: [{
        background: '#F7F8FC',
        shapes: [{
          text: '增长概览', x: '0.7in', y: '0.55in', width: '4in', height: '0.55in',
          gradient: '#5B5BD6-#8957E5-25', margin: '0.08in', line: '#FFFFFF', lineWidth: '1pt',
        }],
        images: [{ src: imagePath, x: '9.5in', y: '0.5in', width: '3in', height: '2in', crop: '10,5,10,5', alt: '产品界面' }],
        charts: [{
          type: 'column', data: '营收:32,48,66;利润:8,14,21', categories: 'Q1,Q2,Q3',
          x: '0.7in', y: '1.5in', width: '7.6in', height: '4.8in', colors: '#5B5BD6,#22A06B',
        }],
        tables: [{ rows: [['指标', '结果']], x: '8.7in', y: '3in', width: '3.8in', headerFill: '#111827', firstRow: true }],
      }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('(1 slide)');
    expect(result.content).not.toContain('(5 slides)');
    const batchCall = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    const operations = JSON.parse(batchCall?.[1]?.stdin as string);
    expect(operations).toContainEqual({
      command: 'add', parent: '/slide[1]', type: 'chart',
      props: {
        chartType: 'column', data: '营收:32,48,66;利润:8,14,21', categories: 'Q1,Q2,Q3',
        x: '0.7in', y: '1.5in', width: '7.6in', height: '4.8in', colors: '#5B5BD6,#22A06B',
      },
    });
    expect(operations).toContainEqual({
      command: 'add', parent: '/slide[1]', type: 'picture',
      props: {
        src: imagePath, x: '9.5in', y: '0.5in', width: '3in', height: '2in', crop: '10,5,10,5', alt: '产品界面',
      },
    });
    expect(operations).toContainEqual(expect.objectContaining({
      command: 'add', parent: '/slide[1]', type: 'table',
      props: expect.objectContaining({ headerFill: '#111827', firstRow: 'true' }),
    }));
  });

  it('creates the requested canvas, theme and native diagram in one initial transaction', async () => {
    const tool = getTool('create_pptx');
    const props = (tool.inputSchema as any).properties;
    expect(props.canvas.properties.size.enum).toContain('standard');
    expect(props.theme.properties['bodyFont.ea']).toBeDefined();
    expect(props.slides.items.properties.diagrams.items.properties.render).toBeUndefined();
    const result = await tool.execute({ path: 'diagram.pptx', preview: false,
      canvas: { size: 'standard' }, theme: { accent1: '#7C3AED', bodyFont: 'Arial' },
      slides: [{ diagrams: [{ mermaid: 'flowchart LR; A[Input] --> B[Result]', x: '1in', y: '1in', width: '8in', height: '4in' }] }],
    }, ctx());
    expect(result.isError).toBeUndefined();
    expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1);
    const batches = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch');
    expect(batches).toHaveLength(1);
    expect(JSON.parse(batches[0][1].stdin)).toEqual([
      { command: 'set', path: '/', props: { slideSize: 'standard' } },
      { command: 'set', path: '/theme', props: { accent1: '#7C3AED', bodyFont: 'Arial' } },
      { command: 'add', parent: '/', type: 'slide', props: {} },
      { command: 'add', parent: '/slide[1]', type: 'diagram', props: {
        mermaid: 'flowchart LR; A[Input] --> B[Result]', render: 'native', poster: 'false', x: '1in', y: '1in', width: '8in', height: '4in',
      } },
    ]);
  });

  it('exposes optional placeholder styles and applies them in the initial transaction', async () => {
    const tool = getTool('create_pptx');
    const fields = (tool.inputSchema as any).properties.slides.items.properties;
    expect(fields.titleStyle.type).toBe('object');
    expect(fields.bodyStyle.type).toBe('object');
    // Custom layouts need to know these are visible, already-positioned objects
    // and which fields can style them before the later shapes are added.
    expect(fields.title.description).toMatch(/visible.*before.*shapes/i);
    expect(fields.title.description).toMatch(/omit.*(?:custom|shape).*title/i);
    expect(fields.body.description).toMatch(/visible.*before.*shapes/i);
    expect(fields.body.description).toMatch(/newlines/i);
    for (const field of [fields.titleStyle, fields.bodyStyle]) {
      expect(field.description).toContain('x, y, width, height');
      expect(field.description).toMatch(/size.*pt/i);
      expect(field.description).toContain('color');
    }
    expect(fields.background.description).toMatch(/behind.*(?:elements|objects)/i);
    const result = await tool.execute({ path: 'styled.pptx', preview: false, slides: [{
      title: 'Working title', body: 'Supporting copy',
      titleStyle: { size: '28', height: '0.6in', color: '#FFFFFF' },
      bodyStyle: { y: '1.4in', size: '18' },
      background: '#10243A',
      shapes: [{ text: 'Separate detail', x: '1in', y: '3in' }],
    }] }, ctx());
    expect(result.isError).toBeUndefined();
    const batches = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch');
    expect(batches).toHaveLength(1);
    expect(JSON.parse(batches[0][1].stdin)).toEqual([
      { command: 'add', parent: '/', type: 'slide',
        props: { title: 'Working title', text: 'Supporting copy', background: '#10243A' } },
      { command: 'set', path: '/slide[1]/shape[1]',
        props: { size: '28', height: '0.6in', color: '#FFFFFF' } },
      { command: 'set', path: '/slide[1]/shape[2]',
        props: { y: '1.4in', size: '18' } },
      { command: 'add', parent: '/slide[1]', type: 'shape',
        props: { text: 'Separate detail', x: '1in', y: '3in' } },
    ]);
  });

  // 2026-11-23: a file the user names elsewhere on the computer follows the access setting the
  // file tools follow; what the edit writes goes to the workspace, and the source is untouched.
  it('reads a file elsewhere on the computer by the access setting, and edits a copy in the workspace', async () => {
    const elsewhere = path.join(tmpDir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const source = path.join(elsewhere, 'deck.pptx');
    const image = path.join(elsewhere, 'logo.png');
    fs.writeFileSync(source, 'original-deck');
    fs.writeFileSync(image, 'png');
    const edit = () => getTool('edit_office').execute({
      path: source,
      operations: [{ action: 'add', parent: '/slide[1]', type: 'picture', props: { src: image } }],
      preview: false,
    }, ctx());
    try {
      access.mode = 'workspace_approval';
      const refused = await edit();
      expect(refused.isError).toBe(true);
      expect(refused.content).toContain('Ask the user to attach it, or to allow files outside the workspace in Settings.');
      expect(h.runOfficeCli).not.toHaveBeenCalled();
      access.mode = 'all_files_approval';
      const edited = await edit();
      expect(edited.isError, edited.content).toBeUndefined();
      expect(fs.readFileSync(source, 'utf8')).toBe('original-deck');
      expect(fs.readdirSync(elsewhere).sort()).toEqual(['deck.pptx', 'logo.png']);
      expect(fs.existsSync(path.join(h.workspace, 'deck-edited.pptx'))).toBe(true);
      const batches = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch');
      expect(JSON.parse(batches[0][1].stdin)).toContainEqual(expect.objectContaining({ props: { src: image } }));
      h.runOfficeCli.mockClear();
      const read = await getTool('office_read').execute({ path: source }, ctx());
      expect(read.content).not.toContain('E_PATH_OUT_OF_SCOPE');
      expect(h.runOfficeCli).toHaveBeenCalled();
    } finally {
      access.mode = null;
    }
  });

  it('appends a complete page atomically with sandboxed local assets while preserving the source', async () => {
    const source = path.join(h.workspace, 'existing.pptx');
    const image = path.join(h.attachments, 'diagram.png');
    fs.writeFileSync(source, 'original-deck');
    fs.writeFileSync(image, 'local-picture');
    const result = await getTool('edit_office').execute({ path: source, operations: [{
      action: 'add', parent: '/', type: 'slide', props: { title: 'New page',
        titleStyle: { size: '28' }, shapes: [{ text: 'Detail', x: '1in' }],
        images: [{ src: image, x: '2in' }],
        diagrams: [{ mermaid: 'flowchart LR; A --> B', x: '1in', y: '3in', width: '8in', height: '2in' }],
      },
    }] }, ctx());
    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(source, 'utf8')).toBe('original-deck');
    const batches = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch');
    expect(batches).toHaveLength(1);
    expect(JSON.parse(batches[0][1].stdin)).toContainEqual({ command: 'add', parent: '/slide[last()]', type: 'picture',
      props: { src: image, x: '2in' } });
    expect(h.runOfficeCli.mock.calls.some(([args]) => args[0] === 'create')).toBe(false);
  });

  it.each(['titleStyle', 'bodyStyle'])('uses the existing unit contract for %s before creating a file', async field => {
    const result = await getTool('create_pptx').execute({ path: 'units.pptx', slides: [{
      title: 'Title', body: 'Body', [field]: { x: '0.8' },
    }] }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain(`slides[0].${field}.x`);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it.each(['https://example.com/image.png', '/outside/private.png'])('keeps complete-page asset reads inside the existing sandbox: %s', async src => {
    const file = path.join(h.workspace, 'source.pptx');
    fs.writeFileSync(file, 'unchanged');
    const result = await getTool('edit_office').execute({ path: file, operations: [{
      action: 'add', parent: '/', type: 'slide', props: { images: [{ src }] },
    }] }, ctx());
    expect(result.isError).toBe(true);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('unchanged');
    expect(fs.readdirSync(h.workspace)).toEqual(['source.pptx']);
  });

  it.each([
    { canvas: { width: '12in' } },
    { canvas: { size: 'standard', width: '12in', height: '7in' } },
    { canvas: { width: '-12in', height: '7in' } },
    { canvas: { size: { toString: 1 } } },
    { theme: { unexpected: 'value' } },
    { slides: [{ diagrams: [{ mermaid: '' }] }] },
    { slides: [{ diagrams: [{ mermaid: 'flowchart LR; A --> B', render: 'image' }] }] },
    { slides: [{ diagrams: [{ mermaid: 'flowchart LR; A --> B', src: '/outside/private.mmd' }] }] },
  ])('rejects invalid or unsafe new creation options before dispatch: %j', async (options) => {
    const result = await getTool('create_pptx').execute({ path: 'rejected.pptx', preview: false, ...options }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BAD_INPUT');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(h.workspace, 'rejected.pptx'))).toBe(false);
  });

  it('locates the malformed diagram beside valid native graphs and permits the corrected first dispatch', async () => {
    const graph = { mermaid: 'flowchart LR; A --> B', x: '0.8in', y: '1.6in', width: '11.7in', height: '3.4in' };
    const note = { text: 'Supporting copy', x: '1in', y: '5.5in', width: '11in', height: '0.8in', size: '18pt', bold: true, color: '365A4F', fill: 'E7EFE7', margin: '14pt' };
    const prefix = [{ title: 'Overview' }, { title: 'Context' }, { title: 'Goal' }];
    const slides = [...prefix, { diagrams: [graph, note] }, { diagrams: [graph, { ...note, bold: false }] }];
    const input = { path: 'diagram-recovery.pptx', preview: false, slides };
    const refused = await getTool('create_pptx').execute(input, ctx());
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain('E_BAD_INPUT');
    for (const index of [3, 4]) {
      expect(refused.content).toContain(`slides[${index}].diagrams[1]`);
    }
    expect(refused.content).not.toContain('diagrams[0]');
    expect(refused.content).toMatch(/missing required fields?: mermaid/i);
    expect(refused.content).toMatch(/unsupported properties: [^\n]*text[^\n]*size/i);
    expect(refused.content).not.toContain(note.text);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(h.workspace, input.path))).toBe(false);
    const receipt = creationReceipt(refused);
    expect(receipt).toMatchObject({ publication: 'not_published', retry_available: true, attempt: 1 });
    const corrected = await getTool('create_pptx').execute({ ...input, retry_of: receipt.operation_id,
      slides: [...prefix, { diagrams: [graph], shapes: [note] }, { diagrams: [graph], shapes: [note] }] }, ctx());
    expect(corrected.isError, corrected.content).toBeUndefined();
    expect(creationReceipt(corrected)).toMatchObject({ operation_id: receipt.operation_id, publication: 'published', attempt: 1 });
    expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1);
    expect(onFileWritten).toHaveBeenCalledTimes(1);
    const batch = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    const operations = JSON.parse(batch![1].stdin);
    expect(operations).toContainEqual(expect.objectContaining({ parent: '/slide[4]', type: 'diagram' }));
    expect(operations).toContainEqual(expect.objectContaining({ parent: '/slide[4]', type: 'shape', props: expect.objectContaining({ text: note.text }) }));
  });

  it('rejects text boxes misplaced in charts before publication and accepts the corrected retry', async () => {
    const create = getTool('create_pptx');
    const normalChart = { type: 'bar', data: 'Actual:8.6;Target:10', categories: 'Minutes' };
    const legacyChart = { chartType: 'column', data: 'Visits:9870', categories: 'Monthly average' };
    const labels = [{ text: 'Time to first contact' }, { text: 'Source: pilot service log' }];
    const input = { path: 'chart-notes.pptx', preview: false, slides: [
      { charts: [normalChart, labels[0]] },
      { charts: [legacyChart, labels[1]] },
    ] };

    const refused = await create.execute(input, ctx());
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain('E_BAD_INPUT');
    for (const index of [0, 1]) {
      expect(refused.content).toContain(`slides[${index}].charts[1]`);
      expect(refused.content).toContain(`slides[${index}].shapes`);
      expect(refused.content).not.toContain(labels[index].text);
    }
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(h.workspace, input.path))).toBe(false);
    const receipt = creationReceipt(refused);
    expect(receipt).toMatchObject({ publication: 'not_published', retry_available: true, attempt: 1 });

    const corrected = await create.execute({ ...input, retry_of: receipt.operation_id, slides: [
      { charts: [normalChart, {}], shapes: [labels[0]] },
      { charts: [legacyChart], shapes: [labels[1]] },
    ] }, ctx());
    expect(corrected.isError, corrected.content).toBeUndefined();
    expect(creationReceipt(corrected)).toMatchObject({ operation_id: receipt.operation_id, publication: 'published', attempt: 1 });
    expect(onFileWritten).toHaveBeenCalledTimes(1);
    const batch = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    const operations = JSON.parse(batch![1].stdin);
    expect(operations.filter((op: { type?: string }) => op.type === 'chart')).toEqual([
      expect.objectContaining({ parent: '/slide[1]', props: expect.objectContaining({ chartType: 'bar', data: normalChart.data }) }),
      expect.objectContaining({ parent: '/slide[2]', props: expect.objectContaining({ chartType: 'column', data: legacyChart.data }) }),
    ]);
    for (const [i, label] of labels.entries()) {
      expect(operations).toContainEqual(expect.objectContaining({ parent: `/slide[${i + 1}]`, type: 'shape', props: label }));
    }
  });

  it('keeps the chart text preflight scoped to creation when appending to an existing deck', async () => {
    const source = path.join(h.workspace, 'existing.pptx');
    fs.writeFileSync(source, 'source-deck');
    const result = await getTool('edit_office').execute({ path: source, preview: false, operations: [{
      action: 'add', parent: '/', type: 'slide', props: { charts: [
        { chartType: 'line', data: 'Series:1,2', categories: 'Q1,Q2' },
        { text: 'Misplaced text' },
      ] },
    }] }, ctx());
    expect(result.isError, result.content).toBeUndefined();
    expect(onFileWritten).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(source, 'utf8')).toBe('source-deck');
  });

  it('names invalid diagram fields and keeps diagnostic output bounded without echoing values', async () => {
    const bad = { mermaid: ' '.repeat(16001), x: '0.8', y: '1in', width: '0in', height: '-1pt',
      ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`unknown${i}`, 'PRIVATE_VALUE'])) };
    const result = await getTool('create_pptx').execute({ path: 'bad-graphs.pptx', preview: false,
      slides: [{ diagrams: [null, bad] }, ...Array.from({ length: 10 }, () => ({ diagrams: [bad] }))] }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/slides\[0\]\.diagrams\[0\][^\n]*object/i);
    expect(result.content).toMatch(/slides\[0\]\.diagrams\[1\][^\n]*mermaid[^\n]*x[^\n]*width[^\n]*height/i);
    expect(result.content).toContain('unsupported properties');
    expect(result.content).toMatch(/additional input issues/);
    expect(result.content).not.toContain('PRIVATE_VALUE');
    expect(result.content.length).toBeLessThan(4000);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('reports the same field-specific rejection when appending a slide without changing the source', async () => {
    const source = path.join(h.workspace, 'source.pptx');
    fs.writeFileSync(source, 'original-deck');
    const result = await getTool('edit_office').execute({ path: source, preview: false, operations: [{
      action: 'add', parent: '/', type: 'slide', props: { diagrams: [
        { mermaid: 'flowchart LR; A --> B', x: '1in', y: '1in', width: '8in', height: '4in' },
        { text: 'Not a graph', x: '1in', y: '2in', width: '3in', height: '1in' },
      ] },
    }] }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('slides[0].diagrams[1]');
    expect(result.content).toMatch(/missing required fields?: mermaid/i);
    expect(result.content).toMatch(/unsupported properties: [^\n]*text/i);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(fs.readFileSync(source, 'utf8')).toBe('original-deck');
    expect(fs.readdirSync(h.workspace)).toEqual(['source.pptx']);
  });

  it.each([[15, true], [16, true], [17, false]])('bounds native graph count at the declared resource limit: %i', async (count, allowed) => {
    const graph = { mermaid: 'flowchart LR; A --> B', x: '1in', y: '1in', width: '8in', height: '4in' };
    const result = await getTool('create_pptx').execute({ path: 'bounded.pptx', preview: false,
      slides: [{ diagrams: Array.from({ length: count }, () => graph) }],
    }, ctx());
    expect(!!result.isError).toBe(!allowed);
    expect(h.runOfficeCli.mock.calls.some(([args]) => args[0] === 'create')).toBe(allowed);
  });

  it.each([[15999, true], [16000, true], [16001, false]])('bounds native graph source size before dispatch: %i', async (characters, allowed) => {
    const source = 'flowchart LR; A --> B'.padEnd(characters);
    const result = await getTool('create_pptx').execute({ path: 'bounded.pptx', preview: false,
      slides: [{ diagrams: [{ mermaid: source, x: '1in', y: '1in', width: '8in', height: '4in' }] }],
    }, ctx());
    expect(!!result.isError).toBe(!allowed);
    expect(h.runOfficeCli.mock.calls.some(([args]) => args[0] === 'create')).toBe(allowed);
  });

  it.each(['shapes', 'images', 'charts', 'tables'])('locates unitless decimal geometry before creating a file: %s', async (group) => {
    const image = path.join(h.workspace, 'unit-fixture.png');
    fs.writeFileSync(image, Buffer.from('png-fixture'));
    const content = { shapes: { text: 'Source label' }, images: { src: image },
      charts: { type: 'column', data: 'Series:1,2' }, tables: { rows: [['Source', 'Value']] } };
    const result = await getTool('create_pptx').execute({ path: 'units.pptx', preview: false,
      slides: [{ [group]: [{ ...content[group as keyof typeof content], x: '0.8', y: '1in', width: '2in', height: '1in' }] }],
    }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain(`slides[0].${group}[0].x`);
    expect(result.content).toContain('unitless decimal');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
    // An input-only refusal must leave the initial creation available.
    const fixed = await getTool('create_pptx').execute({ path: 'units.pptx', preview: false,
      slides: [{ shapes: [{ text: 'Corrected', x: '0.8in' }] }],
    }, ctx());
    expect(fixed.isError).toBeUndefined();
    expect(creationReceipt(fixed).attempt).toBe(1);
  });

  it('reports independent geometry and missing local images together before dispatch, then corrects once', async () => {
    photo();
    const input = { path: 'complete.pptx', preview: false, slides: [
      { shapes: [{ text: 'Title', x: '0.8', y: '1.5' }], images: [{ src: 'missing.png' }] },
      { shapes: [{ text: 'Other', width: '3.5' }], images: [{ src: 'other-missing.png' }] },
    ] };
    const refusal = await getTool('create_pptx').execute(input, ctx());
    expect(refusal.isError).toBe(true);
    for (const field of ['slides[0].shapes[0].x', 'slides[0].shapes[0].y',
      'slides[1].shapes[0].width', 'slides[0].images[0].src', 'slides[1].images[0].src']) {
      expect(refusal.content).toContain(field);
    }
    expect(refusal.content).toContain('missing.png');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(h.workspace, input.path))).toBe(false);
    const receipt = creationReceipt(refusal);
    expect(receipt).toMatchObject({ publication: 'not_published', retry_available: true });
    const corrected = await getTool('create_pptx').execute({ ...input, retry_of: receipt.operation_id, slides: [
      { shapes: [{ text: 'Title', x: '0.8in', y: '1.5in' }], images: [{ src: 'photo.png' }] },
      { shapes: [{ text: 'Other', width: '3.5in' }], images: [{ src: 'photo.png' }] },
    ] }, ctx());
    expect(corrected.isError, corrected.content).toBeUndefined();
    expect(creationReceipt(corrected)).toMatchObject({ operation_id: receipt.operation_id, publication: 'published', attempt: 1 });
    expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1);
    expect(onFileWritten).toHaveBeenCalledTimes(1);
  });

  it('keeps missing-image diagnostics bounded and does not probe external or sensitive images on invalid input', async () => {
    const outside = path.join(tmpDir, 'external-missing.png');
    const sensitive = path.join(h.workspace, '.ssh', 'id_rsa');
    const result = await getTool('create_pptx').execute({ path: 'bounded-errors.pptx', preview: false,
      slides: [{ shapes: Array.from({ length: 32 }, () => ({ x: '0.8', y: '1.5' })),
        images: [{ src: outside }, { src: sensitive }, { src: 'missing.png' }] }],
    }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('missing.png');
    expect(result.content).not.toContain('external-missing.png');
    expect(result.content).not.toContain('id_rsa');
    expect(result.content).toContain('Image paths not checked (2): slides[0].images[0].src, slides[0].images[1].src');
    expect(result.content).toMatch(/additional.*(?:error|issue)/i);
    expect(result.content.length).toBeLessThan(4000);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('defers the outside image to the existing access gate and does not change allowed creation', async () => {
    photo();
    const outside = path.join(tmpDir, 'outside-photo.png');
    fs.copyFileSync(path.join(h.workspace, 'photo.png'), outside);
    const input = { path: 'outside-image.pptx', preview: false, slides: [{ images: [{ src: outside }] }] };
    try {
      access.mode = 'workspace_approval';
      const denied = await getTool('create_pptx').execute(input, ctx());
      expect(denied.isError).toBe(true);
      expect(denied.content).toContain('outside this conversation');
      expect(h.runOfficeCli).not.toHaveBeenCalled();
      access.mode = 'all_files_auto';
      const accepted = await getTool('create_pptx').execute(input, ctx());
      expect(accepted.isError, accepted.content).toBeUndefined();
      expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1);
      expect(fs.existsSync(outside)).toBe(true);
    } finally {
      access.mode = null;
    }
  });

  it.each(['0', '914400', '1e6', '1.5e2', '0.8in', ' 2.54cm ', '-1mm', '0.5pt'])('preserves native coordinate meanings without guessing a unit: %s', async x => {
    const result = await getTool('create_pptx').execute({ path: 'units.pptx', preview: false,
      slides: [{ shapes: [{ text: 'Native coordinate', x }] }],
    }, ctx());
    expect(result.isError).toBeUndefined();
    const batch = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    expect(JSON.parse(batch![1].stdin)).toContainEqual({ command: 'add', parent: '/slide[1]', type: 'shape', props: { text: 'Native coordinate', x } });
  });

  it('allows intentionally repeated placeholder and shape copy', async () => {
    const result = await getTool('create_pptx').execute({
      path: 'out/duplicate-title.pptx',
      slides: [{
        title: 'One visible title',
        shapes: [{
          text: 'One visible title',
          x: '0.7in', y: '0.5in', width: '5in', height: '0.6in',
        }],
      }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('(1 slide)');
    const batchCall = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    const operations = JSON.parse(batchCall?.[1]?.stdin as string);
    expect(operations).toContainEqual(expect.objectContaining({
      command: 'add',
      parent: '/',
      type: 'slide',
      props: expect.objectContaining({ title: 'One visible title' }),
    }));
    expect(operations).toContainEqual(expect.objectContaining({
      command: 'add',
      parent: '/slide[1]',
      type: 'shape',
      props: expect.objectContaining({ text: 'One visible title' }),
    }));
  });

  it('returns typed create/batch failures and still closes OfficeCLI state', async () => {
    h.runOfficeCli.mockResolvedValueOnce({ code: 2, stdout: '', stderr: 'create failed' });
    const createFailed = await getTool('create_docx').execute({ path: 'failed.docx', preview: false }, ctx());
    expect(createFailed.content).toContain('E_OFFICE_CREATE_FAILED: create failed');
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);

    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 3, stdout: '', stderr: 'batch failed' });
    const batchFailed = await getTool('create_xlsx').execute({path: 'failed.xlsx', preview: false, sheets: [{name: 'Sheet1', rows: [['value']] }]}, ctx());
    expect(batchFailed.content).toContain('E_OFFICE_BATCH_FAILED: batch failed');
    expect(fs.existsSync(path.join(h.workspace, 'failed.xlsx'))).toBe(false);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(2);
  });

  it('closes a stale Office resident and retries one busy batch exactly once', async () => {
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      expect(args[0]).toBe('create');
      fs.mkdirSync(path.dirname(args[1]), { recursive: true });
      fs.writeFileSync(args[1], 'created-office-file');
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    h.runOfficeCli.mockResolvedValueOnce({
      code: 3,
      stdout: '',
      stderr: 'Resident is running but the batch could not be delivered (main pipe busy or unresponsive).',
    });

    const result = await getTool('create_pptx').execute({
      path: 'retry-resident.pptx',
      slides: [{ title: 'Recovered' }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    const batchCalls = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch');
    expect(batchCalls).toHaveLength(2);
    expect(batchCalls[1][0][1]).not.toBe(batchCalls[0][0][1]);
    expect(h.closeOfficeFile).toHaveBeenCalledWith(
      batchCalls[0][0][1],
      path.dirname(batchCalls[0][0][1]),
    );
  });

  it.each([false, true])('restarts private creation after ambiguous delivery without duplicating writes (failure=%s)', async (retryFails) => {
    const target = path.join(h.workspace, 'ambiguous.xlsx');
    fs.writeFileSync(target, 'prior-owned-file');
    produced.add(target);
    let batches = 0;
    const inputStates: string[] = [];
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'create') fs.writeFileSync(args[1], 'pristine');
      if (args[0] === 'batch') {
        batches += 1;
        // A committed non-idempotent edit can lose its reply. Never replay it
        // against the mutated staging file or overwrite the prior final file.
        inputStates.push(fs.readFileSync(args[1], 'utf8'));
        fs.appendFileSync(args[1], ':one-sheet');
        if (batches === 1 || retryFails) return {
          code: 3, stdout: '', stderr: 'batch could not be delivered (main pipe busy)',
        };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const result = await getTool('create_xlsx').execute({path: target, preview: false, sheets: [{name: 'Sheet1', rows: [['value']] }]}, ctx());
    expect(batches).toBe(2);
    expect(inputStates).toEqual(['pristine', 'pristine']);
    expect(fs.readFileSync(target, 'utf8')).toBe(retryFails ? 'prior-owned-file' : 'pristine:one-sheet');
    expect(Boolean(result.isError)).toBe(retryFails);
    expect(onFileWritten).toHaveBeenCalledTimes(retryFails ? 0 : 1);
    expect(fs.readdirSync(h.workspace)).toEqual(['ambiguous.xlsx']);
  });

  it('does not restart or publish creation when cancelled after ambiguous delivery', async () => {
    const abort = new AbortController();
    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      fs.writeFileSync(args[1], 'pristine');
      return { code: 0, stdout: '', stderr: '' };
    }).mockResolvedValueOnce({ code: 3, stdout: '', stderr: 'batch could not be delivered' });
    h.closeOfficeFile.mockImplementationOnce(async () => { abort.abort(); });
    const result = await getTool('create_xlsx').execute({path: 'cancelled.xlsx', preview: false, sheets: [{name: 'Sheet1', rows: [['value']] }]}, ctx({ signal: abort.signal }));
    expect(result.isError).toBe(true);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(2);
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.readdirSync(h.workspace)).toEqual([]);
  });

  it('keeps a delivered workbook intact by rejecting recreation before another batch', async () => {
    const tool = getTool('create_xlsx');
    const first = await tool.execute({path: 'stable.xlsx', preview: false, sheets: [{name: 'Sheet1', rows: [['original']] }]}, ctx());
    expect(first.isError).toBeUndefined();
    const stable = path.join(h.workspace, 'stable.xlsx');
    const before = fs.readFileSync(stable);
    const calls = h.runOfficeCli.mock.calls.length;

    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'create' && args[1]) {
        fs.mkdirSync(path.dirname(args[1]), { recursive: true });
        fs.writeFileSync(args[1], 'replacement');
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'batch') {
        return { code: 3, stdout: '', stderr: 'invalid chart property' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const failed = await tool.execute({path: 'stable.xlsx', preview: false, sheets: [{name: 'Sheet1', rows: [['replacement']] }]}, ctx());

    expect(failed).toMatchObject({ isError: true });
    expect(failed.content).toContain('E_OFFICE_RETRY_NOT_ALLOWED');
    expect(h.runOfficeCli.mock.calls).toHaveLength(calls);
    expect(fs.readFileSync(stable)).toEqual(before);
    expect(fs.readdirSync(h.workspace).some((name) => name.startsWith('.orkas-office-create-')))
      .toBe(false);
  });

  it('rejects conflicting or malformed read scopes before reading any part of a workbook', async () => {
    const file = path.join(h.workspace, 'source.xlsx');
    fs.writeFileSync(file, 'fixture');
    const read = getTool('office_read');
    const outline = await read.execute({ path: file, mode: 'outline', targets: ['/Q1/B3'] }, ctx());
    expect(outline.isError).toBe(true);
    expect(outline.content).toMatch(/outline.*targets.*text/i);
    for (const input of [
      { targets: [] }, { mode: 'unknown', targets: ['/Q1/B3'] },
      { targets: ['/Q1/B3', '/Q1/XFE1'] }, { mode: 'text', targets: ['/Q1/cell[B3]'] },
      { mode: 'text', targets: ['/Q1/B3', '--save=invalid'] },
    ]) {
      const result = await read.execute({ path: file, ...input }, ctx());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_BAD_INPUT');
    }
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('reports partial and failed text targets without substituting a full read', async () => {
    const file = path.join(h.workspace, 'source.xlsx');
    fs.writeFileSync(file, 'fixture');
    const read = getTool('office_read');
    h.runOfficeCli.mockImplementation(async (args: string[]) => args.includes('/Q1/B3')
      ? { code: 0, stdout: 'B3=42', stderr: '' }
      : { code: 1, stdout: '', stderr: 'sheet not found' });
    const partial = await read.execute({ path: file, targets: ['/Q1/B3', '/Absent/B3'] }, ctx());
    expect(partial.isError).not.toBe(true);
    expect(partial.content.split('\n')).toEqual(['status: partial', '[/Q1/B3]', 'B3=42', '[/Absent/B3] error: sheet not found']);
    const failed = await read.execute({ path: file, mode: 'text', targets: ['/Absent/B3'] }, ctx());
    expect(failed.isError).toBe(true);
    expect(failed.content.split('\n')).toEqual(['status: failed', '[/Absent/B3] error: sheet not found']);
  });

  it('shares the native text read budget across selected paths and closes on cancellation', async () => {
    const file = path.join(h.workspace, 'source.xlsx');
    fs.writeFileSync(file, 'fixture');
    const read = getTool('office_read');
    const input = { path: file, targets: ['/Q1/B3', '/Q1/B4'] };
    h.runOfficeCli.mockResolvedValue({ code: 0, stdout: 'B3=春', stderr: '' });
    await read.execute(input, ctx());
    const [first, second] = h.runOfficeCli.mock.calls.map(([, options]) => options);
    expect(first.maxOutputBytes).toBe(16 * 1024 * 1024);
    expect(second.maxOutputBytes).toBe(first.maxOutputBytes - Buffer.byteLength('B3=春'));
    expect(second.timeoutMs).toBeLessThanOrEqual(first.timeoutMs);
    h.runOfficeCli.mockRejectedValueOnce(new OfficeCliError('E_OFFICE_ABORTED', 'cancelled'));
    await expect(read.execute(input, ctx())).rejects.toMatchObject({ code: 'E_OFFICE_ABORTED' });
    expect(h.runOfficeCli).toHaveBeenCalledTimes(3);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(2);
  });

  it('reads every supported mode with positional argv tokens and rejects option injection', async () => {
    const file = path.join(h.workspace, 'existing.docx');
    fs.writeFileSync(file, 'fixture');
    const read = getTool('office_read');

    const text = await read.execute({ path: file }, ctx());
    const outline = await read.execute({ path: file, mode: 'outline' }, ctx());
    const get = await read.execute({ path: file, mode: 'get', targets: ['/body/p[1]'] }, ctx());
    const query = await read.execute({ path: file, mode: 'query', targets: ['p.title'] }, ctx());
    const queryWithoutTargets = await read.execute({ path: file, mode: 'query' }, ctx());
    const injected = await read.execute({ path: file, mode: 'get', targets: ['--save=escaped.bin'] }, ctx());
    const legacy = await read.execute({ path: file, mode: 'get', target: '/body/p[1]' }, ctx());
    const tooMany = await read.execute({
      path: file,
      mode: 'get',
      targets: Array.from({ length: 33 }, (_, index) => `/body/p[${index + 1}]`),
    }, ctx());

    expect(JSON.parse(text.content)).toMatchObject({ status: 'partial',
      unread_sections: ['/body', '/footnotes', '/endnotes'], sections: [{ target: '/body', content: 'ok', status: 'partial' },
        { target: '/footnotes', status: 'unavailable' }, { target: '/endnotes', status: 'unavailable' }] });
    expect(outline.content).toBe('ok');
    // Non-JSON engine output is passed through as the target's data.
    expect(get.content).toBe('ok');
    expect(query.content).toBe('ok');
    expect(queryWithoutTargets).toMatchObject({ isError: true });
    expect(queryWithoutTargets.content).toContain('requires at least one entry in `targets`');
    expect(injected).toMatchObject({ isError: true });
    expect(injected.content).toContain('must not start with');
    expect(legacy).toMatchObject({ isError: true });
    expect(legacy.content).toContain('use `targets`');
    expect(tooMany).toMatchObject({ isError: true });
    expect(tooMany.content).toContain('1 to 32');
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['view', file, 'text'],
      ['get', file, '/footnotes', '--json'],
      ['get', file, '/endnotes', '--json'],
      ['query', file, 'table', '--json'],
      ['view', file, 'outline'],
      ['get', file, '/body/p[1]', '--json'],
      ['query', file, 'p.title', '--json'],
    ]);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(4);
    const schema = read.inputSchema as any;
    expect(schema.properties.target).toBeUndefined();
    expect(schema.properties.targets).toMatchObject({ type: 'array', minItems: 1, maxItems: 32 });
  });

  // A content review must retain facts outside the body and disclose incomplete scope.
  const noBodyTables = { code: 0, stdout: '{"success":true,"data":{"matches":0,"results":[]}}', stderr: '' };
  function docxReadFixture(noteFailure?: 'failure' | 'malformed' | 'overflow') {
    const file = path.join(h.workspace, 'annotated.docx');
    fs.writeFileSync(file, 'protected source bytes');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'view') return { code: 0, stdout: '[/body/p[1]] Body fact 418', stderr: '' };
      if (args[0] === 'query') return noBodyTables;
      if (args[2] === '/footnotes' && noteFailure === 'overflow') {
        throw new OfficeCliError('E_OFFICE_OUTPUT_LIMIT', 'private source diagnostic');
      }
      if (args[2] === '/footnotes' && noteFailure) return {
        code: noteFailure === 'failure' ? 3 : 0,
        stdout: noteFailure === 'malformed' ? 'not JSON' : '', stderr: 'private source diagnostic',
      };
      const kind = args[2] === '/footnotes' ? 'footnote' : 'endnote';
      return { code: 0, stderr: '', stdout: JSON.stringify({ success: true, data: {
        matches: 1, results: [{ path: args[2], type: kind + 's', children: [
          { path: args[2] + '/' + kind + '[3]', type: kind,
            format: { id: kind === 'footnote' ? 7 : 12 }, text: kind + ' fact 529' },
        ] }],
      } }) };
    });
    return file;
  }

  it('default DOCX content includes separate body, footnote and endnote identities without writes', async () => {
    const file = docxReadFixture();
    const result = await getTool('office_read').execute({ path: file }, ctx());
    const payload = JSON.parse(result.content);
    expect(result.isError).toBeUndefined();
    expect(payload).toMatchObject({ status: 'complete', scope: ['/body', '/footnotes', '/endnotes'],
      other_regions: 'not_read', source_truncated: false, unread_sections: [], sections: [
        { target: '/body', status: 'complete', content: '[/body/p[1]] Body fact 418' },
        { target: '/footnotes', status: 'complete', data: { results: [{ children: [
          { path: '/footnotes/footnote[3]', type: 'footnote', format: { id: 7 }, text: 'footnote fact 529' },
        ] }] } },
        { target: '/endnotes', status: 'complete', data: { results: [{ children: [
          { path: '/endnotes/endnote[3]', type: 'endnote', format: { id: 12 }, text: 'endnote fact 529' },
        ] }] } },
      ] });
    expect(fs.readFileSync(file, 'utf8')).toBe('protected source bytes');
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(4);
  });

  it('marks authoritatively absent DOCX notes as absent rather than unread', async () => {
    const file = docxReadFixture();
    h.runOfficeCli.mockImplementation(async (args: string[]) => args[0] === 'view'
      ? { code: 0, stdout: 'Body', stderr: '' }
      : args[0] === 'query' ? noBodyTables
        : { code: 1, stdout: JSON.stringify({ success: false, error: { code: 'not_found' } }), stderr: '' });
    const p = JSON.parse((await getTool('office_read').execute({ path: file }, ctx())).content);
    expect(p.status).toBe('complete');
    expect(p.unread_sections).toEqual([]);
    expect(p.sections.slice(1)).toEqual([
      { target: '/footnotes', status: 'absent' }, { target: '/endnotes', status: 'absent' },
    ]);
  });

  it.each(['failure', 'malformed'] as const)('retains readable sections and discloses a %s note read without private errors', async failure => {
    const file = docxReadFixture(failure);
    const result = await getTool('office_read').execute({ path: file }, ctx());
    const p = JSON.parse(result.content);
    expect(result.isError).toBeUndefined();
    expect(p).toMatchObject({ status: 'partial', unread_sections: ['/footnotes'], source_truncated: false });
    expect(p.sections[0].content).toContain('Body fact 418');
    expect(p.sections[1]).toEqual({ target: '/footnotes', status: 'unavailable', error: 'E_OFFICE_READ_FAILED' });
    expect(p.sections[2].data.results[0].children[0].text).toBe('endnote fact 529');
    expect(result.content).not.toContain('private source diagnostic');
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
  });

  it('shares the source byte budget and reports overflow plus unattempted notes without replay', async () => {
    const file = docxReadFixture('overflow');
    const p = JSON.parse((await getTool('office_read').execute({ path: file }, ctx())).content);
    expect(p).toMatchObject({ status: 'partial', source_truncated: true, unread_sections: ['/body', '/footnotes', '/endnotes'] });
    expect(p.sections.slice(1)).toEqual([
      { target: '/footnotes', status: 'truncated', error: 'E_OFFICE_OUTPUT_LIMIT' },
      { target: '/endnotes', status: 'not_read', error: 'E_OFFICE_OUTPUT_LIMIT' },
    ]);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(2);
    expect(h.runOfficeCli.mock.calls[1][1].maxOutputBytes).toBeLessThan(h.runOfficeCli.mock.calls[0][1].maxOutputBytes);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
  });

  it('uses one monotonic source deadline and names sections not started before expiry', async () => {
    const file = docxReadFixture();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const readNative = h.runOfficeCli.getMockImplementation()!;
    h.runOfficeCli.mockImplementation(async (args: string[], opts: unknown) => {
      const result = await readNative(args, opts);
      clock.mockReturnValue(args[0] === 'view' ? 59_500 : 60_001);
      return result;
    });
    const p = JSON.parse((await getTool('office_read').execute({ path: file }, ctx())).content);
    expect(p).toMatchObject({ status: 'partial', unread_sections: ['/body', '/endnotes'], source_truncated: false });
    expect(p.sections[2]).toEqual({ target: '/endnotes', status: 'not_read', error: 'E_OFFICE_TIMEOUT' });
    expect(h.runOfficeCli).toHaveBeenCalledTimes(2);
    expect(h.runOfficeCli.mock.calls[1][1].timeoutMs).toBe(500);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
  });

  it('stops source reads on cancellation and still releases the resident', async () => {
    const file = docxReadFixture();
    const abort = new AbortController();
    h.runOfficeCli.mockImplementationOnce(async () => {
      abort.abort(); return { code: 0, stdout: 'Body', stderr: '' };
    });
    await expect(getTool('office_read').execute({ path: file }, ctx({ signal: abort.signal })))
      .rejects.toMatchObject({ code: 'E_OFFICE_ABORTED' });
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('reports a failed scoped read when no section was acquired instead of claiming an empty document', async () => {
    const file = docxReadFixture();
    h.runOfficeCli.mockResolvedValue({ code: 3, stdout: '', stderr: 'private source diagnostic' });
    const result = await getTool('office_read').execute({ path: file }, ctx());
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ status: 'failed',
      unread_sections: ['/body', '/footnotes', '/endnotes'] });
    expect(result.content).not.toContain('private source diagnostic');
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('retains late DOCX notes losslessly when the complete receipt exceeds inline capacity', async () => {
    const file = docxReadFixture();
    h.runOfficeCli.mockImplementationOnce(async () => ({ code: 0,
      stdout: '[/body/p[1]] ' + 'Long body text. '.repeat(2000), stderr: '' }));
    const dir = path.join(tmpDir, 'result-store');
    const tool = wrapToolWithCap(getTool('office_read'), { maxInlineTokens: 1000, toolResultsDir: dir });
    const result = await tool.execute({ path: file }, ctx());
    expect(result.content).toContain('<persisted-output');
    expect(result.content).toContain('source_truncated="false"');
    expect(result.persistedOutput?.ref).toMatch(/^office_read\.[a-f0-9]{64}$/);
    const complete = JSON.parse(fs.readFileSync(path.join(dir, result.persistedOutput!.ref + '.txt'), 'utf8'));
    expect(complete.status).toBe('complete');
    expect(complete.sections[0].content).toBe('[/body/p[1]] ' + 'Long body text. '.repeat(2000));
    expect(complete.sections[1].data.results[0].children[0].text).toBe('footnote fact 529');
    expect(complete.sections[2].data.results[0].children[0].text).toBe('endnote fact 529');
    expect(h.runOfficeCli).toHaveBeenCalledTimes(4);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('keeps a complete worksheet inline with every address and value, and still stores larger results', async () => {
    const file = path.join(h.workspace, 'records.xlsx');
    fs.writeFileSync(file, 'fixture');
    const rows = Array.from({ length: 50 }, (_, i) => ({
      type: 'row', path: `/Q1/row[${i + 1}]`, childCount: 5, children: [...'ABCDE'].map(col => ({
        path: `/Q1/${col}${i + 1}`, type: 'cell', text: `item ${col}-${i + 1}`, preview: col + (i + 1),
        format: { type: 'String' }, children: [], childCount: 0,
      })),
    }));
    const sheet = { type: 'sheet', path: '/Q1', preview: 'Q1', childCount: 50, children: rows };
    const stdout = JSON.stringify({ success: true, data: { matches: 1, results: [sheet] } });
    h.runOfficeCli.mockResolvedValue({ code: 0, stdout, stderr: '' });
    const dir = path.join(tmpDir, 'result-store');
    const read = (maxInlineTokens: number, context = ctx()) => wrapToolWithCap(getTool('office_read'), { maxInlineTokens, toolResultsDir: dir })
      .execute({ path: file, mode: 'get', targets: ['/Q1'] }, context);
    const inline = await read(10_000);
    expect(inline.persistedOutput).toBeUndefined();
    const lines = inline.content.split('\n');
    expect(lines[0]).toBe('/Q1 sheet');
    expect(lines.slice(1)).toEqual(rows.map((row, i) =>
      `  /Q1/row[${i + 1}] row: ` + [...'ABCDE'].map(col => `${col}${i + 1}=item ${col}-${i + 1}`).join(' | ')));
    const program = await read(10_000, programCtx());
    expect(JSON.parse(program.content).results[0].data.results[0]).toEqual({ ...sheet, children: rows.map(row => ({
      ...row, children: row.children.map(({ path, type, text }) => ({ path, type, text })),
    })) });
    expect(inline.content.length).toBeLessThan(program.content.length / 2);
    const limited = await read(1000);
    expect(limited.persistedOutput).toBeDefined();
    expect(fs.readFileSync(limited.persistedOutput!.path, 'utf8')).toBe(inline.content);
  });

  it.each(['get', 'query'])('keeps typed values, formulas, meaningful previews and children in XLSX %s', async mode => {
    const file = path.join(h.workspace, 'audit.xlsx');
    fs.writeFileSync(file, 'fixture');
    const plain = { type: 'cell', path: '/Q1/A1', text: '001', preview: 'A1', childCount: 0, children: [],
      format: { type: 'String', ...(mode === 'query' ? { value: '001' } : {}) } };
    const number = { ...plain, path: '/Q1/B1', preview: '1.00', text: '1',
      format: { type: 'Number', value: '1', formula: 'SUM(A2:A3)', cachedValue: '1', computedValue: '1', evaluated: true } };
    const styled = { ...plain, path: '/Q1/C1', preview: 'C1', format: { type: 'String', bold: true } };
    const nested = { ...plain, path: '/Q1/D1', preview: 'D1', childCount: 1, children: [{ type: 'note', text: 'keep' }] };
    const raw = { ...plain, path: '/Q1/E1', preview: 'E1', format: { type: 'String', value: 'raw' } };
    const empty = { ...plain, path: '/Q1/F1', preview: 'F1', text: '', format: { type: 'Number', empty: true } };
    const cells = [plain, number, styled, nested, raw, empty];
    const results = mode === 'query' ? cells : [{ type: 'range', path: '/Q1/A1:F1', children: cells }];
    h.runOfficeCli.mockResolvedValue({ code: 0, stderr: '', stdout: JSON.stringify({ success: true, data: { results } }) });
    const read = async (path: string) => JSON.parse((await getTool('office_read').execute({
      path, mode, targets: [mode === 'query' ? 'cell' : '/Q1/A1:F1'],
    }, programCtx())).content).results[0].data.results;
    const data = await read(file);
    expect(mode === 'query' ? data : data[0].children).toEqual([
      { type: 'cell', path: '/Q1/A1', text: '001' },
      { type: 'cell', path: '/Q1/B1', text: '1', preview: '1.00', format: number.format },
      { type: 'cell', path: '/Q1/C1', text: '001', format: styled.format },
      nested,
      { type: 'cell', path: '/Q1/E1', text: '001', format: raw.format },
      { type: 'cell', path: '/Q1/F1', text: '', format: empty.format },
    ]);
    const other = path.join(h.workspace, 'unchanged.docx');
    fs.writeFileSync(other, 'fixture');
    expect(await read(other)).toEqual(results);
    // A direct call shows the same retained facts compactly.
    const direct = (await getTool('office_read').execute({ path: file, mode,
      targets: [mode === 'query' ? 'cell' : '/Q1/A1:F1'] }, ctx())).content;
    expect(direct).toContain('A1=001');
    expect(direct).toContain('B1=1 {preview=1.00, type=Number, value=1, formula=SUM(A2:A3), cachedValue=1, computedValue=1, evaluated=true}');
    expect(direct).toContain('C1=001 {type=String, bold=true}');
    expect(direct).toMatch(/\/Q1\/D1 cell "001"[^\n]*\n\s+note "keep"/);
    expect(direct).toContain('E1=001 {type=String, value=raw}');
    expect(direct).toContain('F1="" {type=Number, empty=true}');
  });

  it('returns successful formula evidence when one batched target fails', async () => {
    const file = path.join(h.workspace, 'formula-audit.xlsx');
    fs.writeFileSync(file, 'fixture');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[2] === '/Summary/B3') {
        return {
          code: 0,
          stdout: '{"success":false,"error":{"code":"not_found","error":"cell not found"}}',
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          success: true,
          data: {
            text: '15390',
            format: { formula: 'SUM(Data!D2:D13)' },
            cachedValue: 15390,
            computedValue: 15390,
            evaluated: true,
          },
        }),
        stderr: '',
      };
    });

    const direct = await getTool('office_read').execute({
      path: file,
      mode: 'get',
      targets: ['/Summary/B2', '/Summary/B3'],
    }, ctx());
    expect(direct.isError).toBeUndefined();
    expect(direct.content.split('\n')).toEqual([
      'status: partial',
      '[/Summary/B2]',
      '"15390" cachedValue=15390 computedValue=15390 evaluated=true formula=SUM(Data!D2:D13)',
      '[/Summary/B3] error: {"code":"not_found","error":"cell not found"}',
    ]);
    h.runOfficeCli.mockClear();
    h.closeOfficeFile.mockClear();
    const result = await getTool('office_read').execute({
      path: file,
      mode: 'get',
      targets: ['/Summary/B2', '/Summary/B3'],
    }, programCtx());
    const payload = JSON.parse(result.content);

    expect(result.isError).toBeUndefined();
    expect(payload).toMatchObject({
      status: 'partial',
      results: [
        {
          target: '/Summary/B2',
          ok: true,
          data: {
            format: { formula: 'SUM(Data!D2:D13)' },
            cachedValue: 15390,
            computedValue: 15390,
            evaluated: true,
          },
        },
        { target: '/Summary/B3', ok: false, error: { code: 'not_found', error: 'cell not found' } },
      ],
    });
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['get', file, '/Summary/B2', '--json'],
      ['get', file, '/Summary/B3', '--json'],
    ]);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
  });

  it('edits a pre-existing Office source through a validated copy and leaves the source byte-identical', async () => {
    const file = path.join(h.workspace, 'existing.xlsx');
    const output = path.join(h.workspace, 'existing-edited.xlsx');
    fs.writeFileSync(file, 'source-bytes');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'edited-bytes');
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const edit = getTool('edit_office');

    const result = await edit.execute({
      path: file,
      operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'updated' } }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(`Edited ${output}`);
    expect(result.content).toContain(`source preserved: ${file}`);
    const receipt = /<office-artifact>(.+)<\/office-artifact>/.exec(result.content)?.[1];
    expect(JSON.parse(receipt!)).toEqual({
      artifact_path: output,
      artifact_revision: createHash('sha256').update('edited-bytes').digest('hex').slice(0, 16),
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('source-bytes');
    expect(fs.readFileSync(output, 'utf8')).toBe('edited-bytes');
    const batchArgs = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch')?.[0] as string[];
    const validateArgs = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'validate')?.[0] as string[];
    expect(batchArgs[1]).not.toBe(file);
    expect(batchArgs).toContain('--stop-on-error');
    expect(validateArgs).toEqual(['validate', batchArgs[1], '--json']);
    expect(onFileWritten).toHaveBeenCalledWith(output);
  });

  it.each(['edit', 'create'] as const)('keeps two independently published Office results when a copy-edit overlaps a %s', async secondKind => {
    const file = path.join(h.workspace, 'existing.xlsx');
    const base = path.join(h.workspace, 'existing-edited.xlsx');
    const next = path.join(h.workspace, 'existing-edited-2.xlsx');
    fs.writeFileSync(file, 'source-bytes');
    const naming = await import('../../../../src/main/util/uniquify-path');
    const reserve = naming.reserveUniquePath;
    const reservations: string[] = [];
    vi.spyOn(naming, 'reserveUniquePath').mockImplementation(async (...args) => {
      const claim = await reserve(...args);
      reservations.push(claim.finalPath);
      return claim;
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const firstEntered = new Promise<void>(resolve => { entered = resolve; });
    let batchCount = 0;
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'create') fs.writeFileSync(args[1], 'draft');
      if (args[0] === 'batch') {
        const n = ++batchCount;
        if (n === 1) { entered(); await gate; }
        fs.writeFileSync(args[1], `edited-bytes-${n}`);
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const edit = (value: string) => getTool('edit_office').execute({
      path: file, operations: [{ action: 'set', path: '/Sheet1/A1', props: { value } }], preview: false,
    }, ctx());
    const first = edit('first');
    await firstEntered;
    const second = secondKind === 'edit'
      ? edit('second')
      : getTool('create_xlsx').execute({ path: base, sheets: [{ name: 'Sheet1', rows: [['second']] }], preview: false }, ctx());
    try {
      await vi.waitFor(() => expect(reservations).toHaveLength(2));
      expect(reservations).toEqual([base, next]);
    } finally { release(); }
    const results = await Promise.all([first, second]);
    expect(results.every(result => !result.isError)).toBe(true);
    const receipts = results.map(result => JSON.parse(/<office-artifact>(.+)<\/office-artifact>/.exec(result.content)![1]));
    expect(receipts.map(receipt => receipt.artifact_path)).toEqual([base, next]);
    expect(receipts.map(receipt => receipt.artifact_revision)).toEqual([
      createHash('sha256').update('edited-bytes-1').digest('hex').slice(0, 16),
      createHash('sha256').update('edited-bytes-2').digest('hex').slice(0, 16),
    ]);
    expect(fs.readFileSync(base, 'utf8')).toBe('edited-bytes-1');
    expect(fs.readFileSync(next, 'utf8')).toBe('edited-bytes-2');
    expect(fs.readFileSync(file, 'utf8')).toBe('source-bytes');
    expect(onFileWritten.mock.calls.map(args => args[0]).sort()).toEqual([base, next].sort());
    expect(fs.readdirSync(h.workspace).sort()).toEqual(['existing-edited-2.xlsx', 'existing-edited.xlsx', 'existing.xlsx']);
  });

  it.each(['batch', 'validate', 'abort'] as const)('releases an unpublished copy name after %s', async failure => {
    const source = path.join(h.workspace, 'original.xlsx');
    const output = path.join(h.workspace, 'original-edited.xlsx');
    fs.writeFileSync(source, 'source-bytes');
    const controller = new AbortController();
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') {
        if (failure === 'abort') { controller.abort(); throw controller.signal.reason; }
        fs.writeFileSync(args[1], 'failed-draft');
      }
      return args[0] === failure ? { code: 1, stdout: '', stderr: 'fixture rejected' }
        : { code: 0, stdout: 'ok', stderr: '' };
    });
    const input = { path: source, operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'updated' } }] };
    expect((await getTool('edit_office').execute(input, { ...ctx(), signal: controller.signal })).isError).toBe(true);
    expect(fs.existsSync(output)).toBe(false);
    expect(onFileWritten).not.toHaveBeenCalled();
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'successful-edit');
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const result = await getTool('edit_office').execute(input, ctx());
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(`Edited ${output}`);
    expect(fs.readFileSync(output, 'utf8')).toBe('successful-edit');
    expect(fs.readFileSync(source, 'utf8')).toBe('source-bytes');
  });

  it('preserves an independent file that appears at the reserved copy name before publication', async () => {
    const source = path.join(h.workspace, 'original.xlsx');
    const output = path.join(h.workspace, 'original-edited.xlsx');
    fs.writeFileSync(source, 'source-bytes');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') {
        fs.writeFileSync(args[1], 'draft-edit');
        fs.writeFileSync(output, 'independent output');
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const result = await getTool('edit_office').execute({
      path: source, operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'updated' } }],
    }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_OFFICE_OUTPUT_CONFLICT');
    expect(fs.readFileSync(output, 'utf8')).toBe('independent output');
    expect(fs.readFileSync(source, 'utf8')).toBe('source-bytes');
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(h.closeOfficeFile.mock.calls.some(([file]) => file === output)).toBe(false);
  });

  it('keeps edit previews opt-in while preserving an explicit first-page preview', async () => {
    const file = path.join(h.workspace, 'intermediate.xlsx');
    const defaultOutput = path.join(h.workspace, 'intermediate-edited.xlsx');
    const previewOutput = path.join(h.workspace, 'review-now.xlsx');
    fs.writeFileSync(file, 'source-workbook');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'edited-workbook');
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const edit = getTool('edit_office');
    const schema = edit.inputSchema as any;

    const intermediate = await edit.execute({
      path: file,
      operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'draft' } }],
    }, ctx());

    expect(intermediate.isError).toBeUndefined();
    expect(intermediate.images).toBeUndefined();
    expect(fs.existsSync(defaultOutput)).toBe(true);
    expect(h.renderOfficePageToPng).not.toHaveBeenCalled();
    expect(schema.properties.preview.description).toContain('default false');
    expect(edit.description).not.toContain('preview is opt-in');

    const requested = await edit.execute({
      path: file,
      output_path: previewOutput,
      operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'review' } }],
      preview: true,
    }, ctx());

    expect(requested.isError).toBeUndefined();
    expect(requested.images).toEqual([{
      data: Buffer.from('png-bytes').toString('base64'),
      mediaType: 'image/png',
    }]);
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(1);
    expect(h.renderOfficePageToPng).toHaveBeenCalledWith(
      previewOutput,
      path.dirname(previewOutput),
      '1',
      undefined,
    );
  });

  it('regresses production table edits by seeding a grid into one atomic working-copy batch', async () => {
    const file = path.join(h.workspace, 'telemetry-report.docx');
    const output = path.join(h.workspace, 'telemetry-report-edited.docx');
    fs.writeFileSync(file, 'complete-original-document');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'original-plus-section-3.2-table');
      return { code: 0, stdout: 'ok', stderr: '' };
    });

    const result = await getTool('edit_office').execute({
      path: file,
      operations: [{
        action: 'add',
        parent: '/body',
        type: 'table',
        props: {
          rows: [
            ['Parameter', 'Overall'],
            ['Records', 57_750],
            ['Completeness', '98.7%'],
          ],
          style: 'medium2',
        },
      }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(`Edited ${output}`);
    expect(fs.readFileSync(file, 'utf8')).toBe('complete-original-document');
    expect(fs.readFileSync(output, 'utf8')).toBe('original-plus-section-3.2-table');
    const batchCalls = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch');
    expect(batchCalls).toHaveLength(1);
    expect(JSON.parse(String(batchCalls[0]?.[1].stdin))).toEqual([{
      command: 'add',
      parent: '/body',
      type: 'table',
      props: {
        rows: '3', cols: '2', style: 'medium2',
        r1c1: 'Parameter', r1c2: 'Overall', r2c1: 'Records', r2c2: '57750',
        r3c1: 'Completeness', r3c2: '98.7%',
      },
    }]);
    expect(h.runOfficeCli.mock.calls.some(([args]) => args[0] === 'create')).toBe(false);
  });

  it('rejects invalid nested edit props before creating a working copy', async () => {
    const file = path.join(h.workspace, 'telemetry-report.docx');
    const output = path.join(h.workspace, 'telemetry-report-edited.docx');
    fs.writeFileSync(file, 'complete-original-document');

    const ragged = await getTool('edit_office').execute({
      path: file,
      operations: [{
        action: 'add', parent: '/body', type: 'table',
        props: { rows: [['Parameter', 'Overall'], ['Records']] },
      }],
      preview: false,
    }, ctx());

    expect(ragged).toMatchObject({ isError: true });
    expect(ragged.content).toContain('E_BAD_INPUT');
    expect(ragged.content).toContain('must be rectangular');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('complete-original-document');
    expect(fs.existsSync(output)).toBe(false);
  });

  it('documents add element types by Office format instead of mixing incompatible examples', () => {
    const edit = getTool('edit_office');
    const schema = edit.inputSchema as any;
    const typeDescription = schema.properties.operations.items.properties.type.description;

    expect(typeDescription).toContain('DOCX p/table/picture');
    expect(typeDescription).toContain('XLSX cell/table/chart/picture');
    expect(typeDescription).toContain('PPTX shape/textbox/picture/chart/table/slide');
  });

  it('advertises nested edit requirements and rejects fields from another operation action', async () => {
    const file = path.join(h.workspace, 'action-contract.docx');
    fs.writeFileSync(file, 'source-document');
    const edit = getTool('edit_office');
    const operationSchema = (edit.inputSchema as any).properties.operations.items;
    expect(operationSchema.properties.action.description)
      .toContain('set: path/optional props');
    expect(operationSchema.properties.action.description)
      .toContain('add: parent/type/optional props');
    expect(operationSchema.properties.action.description)
      .toContain('remove: path');

    const rejected = await edit.execute({
      path: file,
      operations: [{ action: 'set', path: '/body/p[1]', parent: '/body', props: { text: 'x' } }],
    }, ctx());
    expect(rejected).toMatchObject({ isError: true });
    expect(rejected.content).toContain('edit_office set at operations[0] does not accept: parent');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('locates missing or invalid edit operations without touching the workbook', async () => {
    const file = path.join(h.workspace, 'prices.xlsx');
    fs.writeFileSync(file, 'original');
    for (const [args, field] of [
      [{ mode: 'outline' }, 'operations'],
      [{ operations: [] }, 'operations'],
      [{ operations: [{ action: 'unknown' }] }, 'operations[0].action'],
    ] as const) {
      const result = await getTool('edit_office').execute({ path: file, ...args }, ctx());
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content)).toMatchObject({ code: 'E_BAD_INPUT', issues: [{ field }] });
    }
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });

  it('shares the XLSX cell property contract between create_xlsx and XLSX edit operations', () => {
    const create = getTool('create_xlsx').inputSchema as any;
    const edit = getTool('edit_office').inputSchema as any;
    const createCell = create.properties.sheets.items.properties.rows.items.items.properties;
    const editProps = edit.properties.operations.items.properties.props;

    for (const key of ['value', 'formula', 'format', 'type', 'bold', 'italic', 'fill', 'font.name', 'font.color']) {
      expect(editProps.properties[key]).toEqual(createCell[key]);
    }
    expect(editProps.description).toMatch(/PPTX shape[^:]* text: props\.text/);
    expect(editProps.description).toContain('XLSX cell values: props.value');
    expect(edit.properties.operations.items.properties.path.description).toContain('/Sheet1/A2');
    expect(edit.properties.operations.items.properties.path.description).toContain('never use');
  });

  it('distinguishes XLSX sheet paths from cell and range targets in the tool descriptions', () => {
    const read = getTool('office_read').inputSchema as any;
    const edit = getTool('edit_office').inputSchema as any;
    const targets = read.properties.targets.description;
    expect(read.properties.mode.description).toMatch(/text.*targets.*outline.*no targets/i);
    expect(targets).toMatch(/XLSX.*\/Sheet1\b(?!\/).*cell.*\/Sheet1\/[A-Z]\d+.*range.*\/Sheet1\/[A-Z]\d+:[A-Z]\d+/);
    expect(edit.properties.operations.items.properties.path.description).toMatch(/XLSX.*\/Sheet1\b(?!\/).*\/Sheet1\/A2/);
  });

  it('exposes the native PPTX notes write and read targets to the model', () => {
    const edit = getTool('edit_office').inputSchema as any;
    const params = edit.properties.operations.items.properties;
    expect(params.type.description).toMatch(/PPTX[^.]*\bnotes\b/);
    expect(params.parent.description).toMatch(/notes.*\/slide\[\d+\]/i);
    expect(params.props.description).toMatch(/PPTX shape\/notes text: props\.text/);

    const read = getTool('office_read').inputSchema as any;
    expect(read.properties.targets.description).toMatch(/PPTX speaker notes.*\/slide\[\d+\]\/notes/i);
  });

  it.each(['/slide[1]/shape[2]', '/slide[1]/shape[@id=20]'])(
    'rejects a PPTX shape value at %s before applying any operation',
    async (target) => {
      const file = path.join(h.workspace, 'shape.pptx');
      const output = path.join(h.workspace, 'new', 'updated.pptx');
      fs.writeFileSync(file, 'original deck');
      const result = await getTool('edit_office').execute({
        path: file,
        output_path: output,
        operations: [
          { action: 'set', path: '/slide[1]/shape[1]', props: { text: 'Valid change' } },
          { action: 'set', path: target, props: { value: 'Invalid field' } },
        ],
      }, ctx());

      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain('E_BAD_INPUT');
      expect(result.content).toContain('operations[1].props.value');
      expect(result.content).toContain('props.text');
      expect(result.content).toContain('No files were modified.');
      expect(h.runOfficeCli).not.toHaveBeenCalled();
      expect(onFileWritten).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe('original deck');
      expect(fs.existsSync(path.dirname(output))).toBe(false);
    },
  );

  it('shows actual before and after values once per cell in the same atomic edit, even for repeated writes', async () => {
    const file = path.join(h.workspace, 'review.xlsx');
    fs.writeFileSync(file, 'original');
    const target = '/Sheet1/H48';
    const observed = (index: number, text: string) => ({ index, success: true, output: {
      results: [{ path: target, type: 'cell', text }],
    } });
    h.runOfficeCli.mockResolvedValueOnce({ code: 0, stderr: '', stdout: JSON.stringify({
      success: true, data: { results: [observed(0, 'Original'), { index: 1, success: true },
        { index: 2, success: true }, observed(3, 'Actual')] },
    }) });
    const result = await getTool('edit_office').execute({ path: file, operations: [
      { action: 'set', path: target, props: { value: 'First' } },
      { action: 'set', path: target, props: { value: 'Requested' } },
    ] }, ctx());
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('2 operations');
    expect(result.content).toContain('/Sheet1/H48: "Original" → "Actual"');
    expect(result.content).not.toContain('Requested');
    expect(h.runOfficeCli.mock.calls.map(([args]) => args[0])).toEqual(['batch', 'validate']);
    const [args, options] = h.runOfficeCli.mock.calls[0];
    expect(args).toContain('--json');
    const get = { command: 'get', path: target };
    expect(JSON.parse(options.stdin)).toEqual([get,
      { command: 'set', path: target, props: { value: 'First' } },
      { command: 'set', path: target, props: { value: 'Requested' } }, get]);
  });

  it('bounds edit observations and never reports unconfirmed values or exposes rollback reads', async () => {
    const file = path.join(h.workspace, 'many.xlsx');
    fs.writeFileSync(file, 'source');
    const operations = Array.from({ length: 33 }, (_, i) => ({
      action: 'set', path: '/Q1/A' + (i + 1), props: { value: 'proposed' },
    }));
    const edit = getTool('edit_office');
    const result = await edit.execute({ path: file, operations }, ctx());
    expect(result.isError).toBeFalsy();
    expect(result.content).not.toContain('proposed');
    const batch = JSON.parse(h.runOfficeCli.mock.calls[0][1].stdin);
    expect(batch.filter((op: { command: string }) => op.command === 'get')).toHaveLength(64);
    expect(batch.filter((op: { command: string }) => op.command === 'set')).toHaveLength(33);
    // The mock returns no node reads, so nothing may be claimed as changed or unchanged.
    expect(result.content).toContain('Effective changes: 0 changed, 0 unchanged, 33 not observed.');
    h.runOfficeCli.mockResolvedValueOnce({ code: 1, stderr: '', stdout: JSON.stringify({
      success: false, data: { results: [{ index: 0, success: true, output: { results: [{ text: 'private' }] } },
        { index: 32, success: false, error: 'missing sheet' }] },
    }) });
    const failed = await edit.execute({ path: file, operations }, ctx());
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain('missing sheet');
    expect(failed.content).not.toContain('private');
    expect(failed.content).not.toContain('<office-artifact>');
    expect(fs.readFileSync(file, 'utf8')).toBe('source');
  });

  it('completes a valid edit without observations when an observation read fails, but never retries a failed operation', async () => {
    const file = path.join(h.workspace, 'notes.docx');
    fs.writeFileSync(file, 'source');
    const target = '/body/p[2]';
    const operations = [{ action: 'set', path: target, props: { text: 'Revised' } }];
    h.runOfficeCli.mockResolvedValueOnce({ code: 1, stderr: '', stdout: JSON.stringify({
      success: false, data: { results: [{ index: 0, success: false, error: 'unsupported read path' }] },
    }) });
    const edit = getTool('edit_office');
    const result = await edit.execute({ path: file, operations }, ctx());
    expect(result.isError, result.content).toBeFalsy();
    expect(result.content).toContain('Effective changes: 0 changed, 0 unchanged, 1 not observed.');
    const batches = h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch');
    expect(batches).toHaveLength(2);
    expect(JSON.parse(batches[0][1].stdin).map((op: { command: string }) => op.command)).toEqual(['get', 'set', 'get']);
    expect(JSON.parse(batches[1][1].stdin)).toEqual([{ command: 'set', path: target, props: { text: 'Revised' } }]);
    expect(batches[1][0]).not.toContain('--json');

    h.runOfficeCli.mockClear();
    h.runOfficeCli.mockResolvedValueOnce({ code: 1, stderr: '', stdout: JSON.stringify({
      success: false, data: { results: [{ index: 0, success: true, output: { results: [{ path: target, text: 'private original' }] } },
        { index: 1, success: false, error: 'invalid property' }] },
    }) });
    const failed = await edit.execute({ path: file, operations }, ctx());
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain('invalid property');
    expect(failed.content).not.toContain('private original');
    expect(h.runOfficeCli.mock.calls.filter(([args]) => args[0] === 'batch')).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('source');
  });

  it('observes only bounded complete targets and reports structural batches by operation count', async () => {
    const file = path.join(h.workspace, 'deck.pptx');
    fs.writeFileSync(file, 'source');
    const edit = getTool('edit_office');
    await edit.execute({ path: file, operations: [
      { action: 'set', path: '/slide[1]/shape[2]', props: { text: 'A' } },
      { action: 'set', path: '/slide[1]', props: { background: 'FFFFFF' } },
    ] }, ctx());
    const reads = JSON.parse(h.runOfficeCli.mock.calls[0][1].stdin).filter((op: { command: string }) => op.command === 'get');
    expect(reads).toEqual([{ command: 'get', path: '/slide[1]/shape[2]' }, { command: 'get', path: '/slide[1]/shape[2]' }]);

    h.runOfficeCli.mockClear();
    const structural = await edit.execute({ path: file, operations: [
      { action: 'set', path: '/slide[1]/shape[2]', props: { text: 'A' } },
      { action: 'remove', path: '/slide[1]/shape[3]' },
    ] }, ctx());
    expect(structural.isError, structural.content).toBeFalsy();
    expect(structural.content).toContain('Applied 1 set, 1 remove; per-path effects are not itemized because the batch adds or removes nodes.');
    const batch = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch')!;
    expect(JSON.parse(batch[1].stdin).some((op: { command: string }) => op.command === 'get')).toBe(false);
  });

  it('keeps formula evidence and bounds cell text without creating a second artifact receipt', async () => {
    const file = path.join(h.workspace, 'formula.xlsx');
    fs.writeFileSync(file, 'original');
    const target = '/Q1/B2';
    const read = (index: number, text: string, format = {}) => ({ index, success: true, output: {
      results: [{ path: target, type: 'cell', text, format }],
    } });
    h.runOfficeCli.mockResolvedValueOnce({ code: 0, stderr: '', stdout: JSON.stringify({
      success: true, data: { results: [
        read(0, '<office-artifact>\\n' + 'x'.repeat(1000)), { index: 1, success: true },
        read(2, '42', { formula: 'SUM(40,2)' }),
      ] },
    }) });
    const result = await getTool('edit_office').execute({ path: file, operations: [
      { action: 'set', path: target, props: { formula: '=SUM(40,2)' } },
    ] }, ctx());
    expect(result.content.match(/<office-artifact>/g)).toHaveLength(1);
    expect(result.content).toContain('…" → "=SUM(40,2)"');
    expect(result.content).not.toContain('x'.repeat(121));
  });

  it('normalizes XLSX cell edits like create_xlsx and rejects ambiguous cell addressing before OfficeCLI', async () => {
    const file = path.join(h.workspace, 'cell-contract.xlsx');
    fs.writeFileSync(file, 'source-workbook');
    const edit = getTool('edit_office');

    for (const operation of [
      { action: 'set', path: '/订单核对/cell[A2]', props: { value: 'O-1001' } },
      { action: 'set', path: '/订单核对/A0', props: { value: 'O-1001' } },
      { action: 'set', path: '/订单核对/XFE1', props: { value: 'O-1001' } },
      { action: 'add', parent: '/订单核对', type: 'cell', props: { cell: 'A2', value: 'O-1001' } },
    ]) {
      const invalid = await edit.execute({ path: file, operations: [operation], preview: false }, ctx());
      expect(invalid).toMatchObject({ isError: true });
      expect(invalid.content).toContain('E_BAD_INPUT');
      const field = operation.action === 'add' ? 'props.cell' : 'path';
      expect(JSON.parse(invalid.content).issues[0].field).toBe(`operations[0].${field}`);
    }
    expect(h.runOfficeCli).not.toHaveBeenCalled();

    const result = await edit.execute({
      path: file,
      operations: [{
        action: 'set',
        path: '/订单核对/A2',
        props: {
          value: 'ignored because formula wins',
          formula: '=SUM(40,2)',
          format: '0.00',
          bold: false,
          fill: '#FFF2CC',
        },
      }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    const batchCall = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    expect(JSON.parse(String(batchCall?.[1].stdin)).filter((op: { command: string }) => op.command !== 'get')).toEqual([{
      command: 'set',
      path: '/订单核对/A2',
      props: {
        formula: 'SUM(40,2)',
        numberformat: '0.00',
        bold: 'false',
        fill: '#FFF2CC',
      },
    }]);
  });

  it('limits XLSX get metadata_only to workbook and sheet nodes, preserving explicit targets', async () => {
    const file = path.join(h.workspace, 'reports.xlsx');
    fs.writeFileSync(file, 'source-workbook');
    const read = getTool('office_read');
    expect((read.inputSchema as any).properties.metadata_only).toMatchObject({ type: 'boolean' });
    const input = { path: file, mode: 'get', metadata_only: true };
    const targets = ['/Sheet1', '/Q1', '/Sales data', '/Sheet1/B6', '/Q1/A1:B20', '/Q1/row[1]'];
    const result = await read.execute({ ...input, targets }, ctx());
    expect(result.isError).not.toBe(true);
    await read.execute(input, ctx());
    await read.execute({ ...input, metadata_only: false, targets: ['/Q1'] }, ctx());
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ...targets.slice(0, 3).map(target => ['get', file, target, '--depth', '0', '--json']),
      ...targets.slice(3).map(target => ['get', file, target, '--json']),
      ['get', file, '/', '--depth', '0', '--json'],
      ['get', file, '/Q1', '--json'],
    ]);
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(3);
  });

  it('rejects invalid metadata_only requests before doing any native work', async () => {
    const file = path.join(h.workspace, 'reports.xlsx');
    const doc = path.join(h.workspace, 'letter.docx');
    fs.writeFileSync(file, 'source-workbook');
    fs.writeFileSync(doc, 'source-document');
    for (const change of [{ mode: 'query' }, { mode: 'outline' }, { mode: undefined }, { path: doc },
      { metadata_only: 'false' }, { metadata_only: null }, { targets: ['/Q1', '/Q1/XFE1'] }]) {
      const result = await getTool('office_read').execute({
        path: file, mode: 'get', metadata_only: true, targets: ['/Q1'], ...change,
      }, ctx());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_BAD_INPUT');
    }
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('reads worksheets with numeric suffixes alongside cells and ranges in one batch', async () => {
    const file = path.join(h.workspace, 'reports.xlsx');
    fs.writeFileSync(file, 'source-workbook');
    const targets = ['/Sheet1', '/Q1', '/Sheet1/B6', '/Sheet1/A1:B20', '/Q1/XFD1048576'];
    const result = await getTool('office_read').execute({ path: file, mode: 'get', targets }, ctx());
    expect(result.isError, result.content).not.toBe(true);
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual(
      targets.map(target => ['get', file, target, '--json']),
    );
    expect(fs.readFileSync(file, 'utf8')).toBe('source-workbook');
  });

  it('edits a sheet and its contents without treating a sheet name as a cell address', async () => {
    const file = path.join(h.workspace, 'reports.xlsx');
    fs.writeFileSync(file, 'source-workbook');
    const result = await getTool('edit_office').execute({ path: file, operations: [
      { action: 'set', path: '/Sheet1', props: { name: 'Q1' } },
      { action: 'set', path: '/Q1/B6', props: { formula: '=1+2' } },
      { action: 'add', parent: '/Q1', type: 'table', props: { ref: 'A1:B6' } },
    ] }, ctx());
    expect(result.isError, result.content).not.toBe(true);
    const batch = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    expect(JSON.parse(batch?.[1].stdin)).toMatchObject([
      { command: 'set', path: '/Sheet1', props: { name: 'Q1' } },
      { command: 'set', path: '/Q1/B6', props: { formula: '1+2' } },
      { command: 'add', parent: '/Q1', type: 'table' },
    ]);
    expect(fs.readFileSync(file, 'utf8')).toBe('source-workbook');
  });

  it('rejects malformed XLSX get paths locally while preserving DOCX paths', async () => {
    const workbook = path.join(h.workspace, 'read-paths.xlsx');
    const document = path.join(h.workspace, 'read-paths.docx');
    fs.writeFileSync(workbook, 'source-workbook');
    fs.writeFileSync(document, 'source-document');
    const read = getTool('office_read');

    const invalid = await read.execute({
      path: workbook,
      mode: 'get',
      targets: ['/订单核对/cell[A2]'],
    }, ctx());
    expect(invalid).toMatchObject({ isError: true });
    expect(invalid.content).toContain('/Sheet1/A2');
    for (const target of ['/Sheet1/A0', '/Sheet1/A1:XFE1', '/Q1/A1:B1048577']) {
      const rejected = await read.execute({ path: workbook, mode: 'get', targets: ['/Sheet1', target] }, ctx());
      expect(rejected.isError).toBe(true);
      expect(rejected.content).toContain(target.split('/').at(-1));
    }
    expect(h.runOfficeCli).not.toHaveBeenCalled();

    const docx = await read.execute({ path: document, mode: 'get', targets: ['/body/p[1]'] }, ctx());
    expect(docx.isError).toBeUndefined();
    expect(h.runOfficeCli).toHaveBeenCalledWith(
      ['get', document, '/body/p[1]', '--json'],
      expect.objectContaining({ cwd: path.dirname(document) }),
    );
  });

  it('requires an explicit worksheet range before adding a populated XLSX table', async () => {
    const file = path.join(h.workspace, 'channel-report.xlsx');
    const output = path.join(h.workspace, 'channel-report-edited.xlsx');
    fs.writeFileSync(file, 'source-workbook');
    const edit = getTool('edit_office');
    const schema = edit.inputSchema as any;

    const missingPlacement = await edit.execute({
      path: file,
      operations: [{
        action: 'add', parent: '/渠道分析', type: 'table',
        props: { rows: [['渠道', '销售额'], ['淘宝天猫', 96_540]] },
      }],
      preview: false,
    }, ctx());

    expect(missingPlacement).toMatchObject({ isError: true });
    expect(missingPlacement.content).toContain('E_BAD_INPUT');
    expect(missingPlacement.content).toContain('requires props.ref or props.range');
    expect(JSON.parse(missingPlacement.content).issues[0].field).toBe('operations[0].props');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('source-workbook');
    expect(fs.existsSync(output)).toBe(false);

    const result = await edit.execute({
      path: file,
      operations: [{
        action: 'add', parent: '/渠道分析', type: 'table',
        props: { ref: 'A1:B2', rows: [['渠道', '销售额'], ['淘宝天猫', 96_540]] },
      }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(schema.properties.operations.items.properties.props.description).toContain('require ref or range');
    const batchCall = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    expect(JSON.parse(String(batchCall?.[1].stdin))).toEqual([{
      command: 'add',
      parent: '/渠道分析',
      type: 'table',
      props: {
        rows: '2', cols: '2', ref: 'A1:B2',
        r1c1: '渠道', r1c2: '销售额', r2c1: '淘宝天猫', r2c2: '96540',
      },
    }]);
  });

  it('refines a conversation-produced Office file in place through an atomic validated temporary copy', async () => {
    const file = path.join(h.workspace, 'generated.docx');
    fs.writeFileSync(file, 'generated-v1');
    produced.add(file);
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'generated-v2');
      return { code: 0, stdout: 'ok', stderr: '' };
    });

    const result = await getTool('edit_office').execute({
      path: file,
      operations: [{ action: 'set', path: '/body/p[1]', props: { text: 'updated' } }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(`Edited ${file}`);
    expect(result.content).not.toContain('source preserved');
    const receipt = /<office-artifact>(.+)<\/office-artifact>/.exec(result.content)?.[1];
    expect(JSON.parse(receipt!)).toEqual({
      artifact_path: file,
      artifact_revision: createHash('sha256').update('generated-v2').digest('hex').slice(0, 16),
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('generated-v2');
    expect(result.observations?.fileChanges).toEqual([{ operation: 'update', sourcePath: file, beforeExists: true, afterExists: true, beforeBytes: 12, afterBytes: 12, afterHash: 'sha256:' + createHash('sha256').update('generated-v2').digest('hex'), binary: true, coverage: 'partial' }]);
    expect(onFileWritten).toHaveBeenCalledWith(file);
  });

  it('preserves a conversation-produced PPTX when explicitly saving the revision as a new file', async () => {
    const source = path.join(h.workspace, 'current.pptx');
    const output = path.join(h.workspace, 'revised.pptx');
    fs.writeFileSync(source, 'original deck');
    produced.add(source);
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'revised deck');
      return { code: 0, stdout: 'ok', stderr: '' };
    });

    const result = await getTool('edit_office').execute({
      path: source,
      output_path: output,
      operations: [{ action: 'set', path: '/slide[1]/shape[1]', props: { text: 'Updated' } }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(output);
    expect(fs.readFileSync(source, 'utf8')).toBe('original deck');
    expect(fs.readFileSync(output, 'utf8')).toBe('revised deck');
    expect(onFileWritten).toHaveBeenCalledWith(output);
    expect(onFileWritten).not.toHaveBeenCalledWith(source);
  });

  it('does not claim a replacement as the newly created Office revision', async () => {
    onFileWritten.mockImplementationOnce(name => { fs.writeFileSync(name, 'outside-user-save'); });
    const result = await getTool('create_xlsx').execute({
      path: 'new.xlsx', sheets: [{ name: 'Summary', rows: [['Draft']] }], preview: false,
    }, ctx());
    expect(result.content).toContain('E_OFFICE_OUTPUT_CONFLICT');
    expect(result.content).not.toContain('<office-artifact>');
    expect(creationReceipt(result)).toMatchObject({ publication: 'published', retry_available: false });
    expect(fs.readFileSync(path.join(h.workspace, 'new.xlsx'), 'utf8')).toBe('outside-user-save');
  });

  it.each(['stable', 'waiting', 'preview', 'deleted'])('checks edit authority through lock and preview (%s)', async action => {
    const { fileEditLock } = await import('../../../../src/main/util/locks');
    const { readProducedFileVersion } = await import('../../../../src/main/model/core-agent/task-file-ownership');
    const file = path.join(h.workspace, 'report.xlsx');
    fs.writeFileSync(file, 'original');
    let owned = readProducedFileVersion(file);
    const registrations: (string | null)[] = [];
    let observed!: () => void;
    const selected = new Promise<void>(done => { observed = done; });
    const tool = createOfficeTools({
      userId: 'user-1', cid: 'conversation-1',
      creationStateDir: path.join(tmpDir, 'office-creation-state'),
      hasProducedPath: name => {
        observed();
        return name === file && !!owned && owned === readProducedFileVersion(name);
      },
      onFileWritten: name => {
        owned = readProducedFileVersion(name);
        registrations.push(owned ? fs.readFileSync(name, 'utf8') : null);
      },
    }).find(t => t.name === 'edit_office')!;
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'revised!');
      return {code: 0, stdout: 'ok', stderr: ''};
    });
    h.renderOfficePageToPng.mockImplementation(async () => {
      if (action === 'preview') fs.writeFileSync(file, 'outside-user-save');
      if (action === 'deleted') fs.unlinkSync(file);
      return Buffer.from('png-bytes');
    });
    const release = await fileEditLock(file).acquire();
    const edit = tool.execute({ path: file, preview: true,
      operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'new' } }],
    }, ctx());
    try {
      await selected;
      if (action === 'waiting') fs.writeFileSync(file, 'outside-user-save');
    } finally { release(); }
    const result = await edit;
    const saved = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const canRefine = !!owned && owned === readProducedFileVersion(file);
    expect(registrations).toEqual(action === 'waiting' ? [] : ['revised!']);
    expect(saved).toBe(action === 'stable' ? 'revised!' : action === 'deleted' ? null : 'outside-user-save');
    expect(canRefine).toBe(action === 'stable');
    if (action !== 'stable') {
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_OFFICE_OUTPUT_CONFLICT');
      expect(result.content).not.toContain('<office-artifact>');
    } else expect(result.isError).toBeUndefined();
  });

  it.each(['stable', 'changed', 'removed'])('checks the original after closing the destination resident (%s)', async action => {
    const file = path.join(h.workspace, 'inspected.xlsx');
    fs.writeFileSync(file, 'original-workbook');
    produced.add(file);
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'validated-edit');
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    let closingDestination = false;
    let releaseResident!: () => void;
    const residentClosed = new Promise<void>((resolve) => { releaseResident = resolve; });
    h.closeOfficeFile.mockImplementation(async (target: string) => {
      if (target === file) {
        closingDestination = true;
        await residentClosed;
      }
    });

    const edit = getTool('edit_office').execute({
      path: file,
      operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'updated' } }],
      preview: false,
    }, ctx());
    try {
      await vi.waitFor(() => expect(closingDestination).toBe(true));
      expect(fs.readFileSync(file, 'utf8')).toBe('original-workbook');
      expect(onFileWritten).not.toHaveBeenCalled();
      if (action === 'changed') fs.writeFileSync(file, 'manually-modified');
      if (action === 'removed') fs.unlinkSync(file);
    } finally {
      releaseResident();
      await edit;
    }
    const result = await edit;
    if (action !== 'stable') {
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_OFFICE_OUTPUT_CONFLICT');
      expect(onFileWritten).not.toHaveBeenCalled();
      expect(result.observations?.fileChanges).toBeUndefined();
      if (action === 'removed') expect(fs.existsSync(file)).toBe(false);
      else expect(fs.readFileSync(file, 'utf8')).toBe('manually-modified');
      return;
    }
    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('validated-edit');
    expect(onFileWritten).toHaveBeenCalledWith(file);
  });

  it('does not overwrite an existing working-copy name when deriving the safe output path', async () => {
    const source = path.join(h.workspace, 'review.xlsx');
    const occupied = path.join(h.workspace, 'review-edited.xlsx');
    const output = path.join(h.workspace, 'review-edited-2.xlsx');
    fs.writeFileSync(source, 'source');
    fs.writeFileSync(occupied, 'someone-else-output');
    h.runOfficeCli.mockImplementation(async (args: string[]) => {
      if (args[0] === 'batch') fs.writeFileSync(args[1], 'new-output');
      return { code: 0, stdout: 'ok', stderr: '' };
    });

    const result = await getTool('edit_office').execute({
      path: source,
      operations: [{ action: 'set', path: '/Sheet1/A1', props: { value: 'new' } }],
      preview: false,
    }, ctx());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(output);
    expect(result.content).toContain('<file-renamed>');
    expect(fs.readFileSync(source, 'utf8')).toBe('source');
    expect(fs.readFileSync(occupied, 'utf8')).toBe('someone-else-output');
    expect(fs.readFileSync(output, 'utf8')).toBe('new-output');
  });

  it('rejects source overwrite and removes failed or invalid working copies without changing the source', async () => {
    const file = path.join(h.workspace, 'contract.docx');
    const output = path.join(h.workspace, 'contract-edited.docx');
    fs.writeFileSync(file, 'source-contract');
    const edit = getTool('edit_office');

    const overwrite = await edit.execute({
      path: file,
      output_path: file,
      operations: [{ action: 'remove', path: '/body/p[1]' }],
      preview: false,
    }, ctx());
    expect(overwrite).toMatchObject({ isError: true });
    expect(overwrite.content).toContain('E_SOURCE_OVERWRITE');
    expect(h.runOfficeCli).not.toHaveBeenCalled();

    h.runOfficeCli.mockImplementationOnce(async (args: string[]) => {
      fs.writeFileSync(args[1], 'partial-edit');
      return { code: 4, stdout: '', stderr: 'edit failed' };
    });
    const failed = await edit.execute({
      path: file,
      operations: [{ action: 'remove', path: '/Sheet1/A1' }],
      preview: false,
    }, ctx());
    expect(failed.content).toContain('E_OFFICE_EDIT_FAILED: edit failed');
    expect(fs.readFileSync(file, 'utf8')).toBe('source-contract');
    expect(fs.existsSync(output)).toBe(false);

    const validationDetails = JSON.stringify({ success: false, warnings: [
      { message: '[Schema] Unexpected child element uiPriority.' },
      { message: 'Path: /w:styles[1]/w:style[1]' },
      { message: 'Part: /word/styles.xml' },
    ] });
    h.runOfficeCli.mockReset();
    h.runOfficeCli
      .mockImplementationOnce(async (args: string[]) => {
        fs.writeFileSync(args[1], 'structurally-invalid');
        return { code: 0, stdout: '', stderr: '' };
      })
      .mockResolvedValueOnce({ code: 1, stdout: validationDetails, stderr: '' });
    const invalid = await edit.execute({
      path: file,
      operations: [{ action: 'set', path: '/body/p[1]', props: { text: 'bad package' } }],
      preview: false,
    }, ctx());
    expect(invalid.isError).toBe(true);
    expect(invalid.content).toContain('E_OFFICE_VALIDATION_FAILED');
    expect(invalid.content).toContain('edited copy failed validation');
    expect(invalid.content).toContain('source file was preserved');
    expect(invalid.content).toContain(validationDetails);
    const workingCopy = h.runOfficeCli.mock.calls[0][0][1];
    expect(workingCopy).not.toBe(file);
    // The paragraph edit is observed in the same atomic batch.
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['batch', workingCopy, '--stop-on-error', '--json'], ['validate', workingCopy, '--json'],
    ]);
    expect(fs.readFileSync(file, 'utf8')).toBe('source-contract');
    expect(fs.existsSync(output)).toBe(false);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('normalizes sandboxed file props and rejects external, missing, or unsafe references before editing', async () => {
    const file = path.join(h.workspace, 'deck.pptx');
    const image = path.join(h.attachments, 'logo.png');
    fs.writeFileSync(file, 'source-deck');
    fs.writeFileSync(image, 'png');
    const edit = getTool('edit_office');

    await edit.execute({
      path: file,
      operations: [{ action: 'add', parent: '/slide[1]', type: 'picture', props: { src: image } }],
      preview: false,
    }, ctx());
    const batchCall = h.runOfficeCli.mock.calls.find(([args]) => args[0] === 'batch');
    expect(batchCall?.[1].stdin).toBeTypeOf('string');
    const normalizedOperations = JSON.parse(String(batchCall?.[1].stdin)) as Array<{
      props?: { src?: string };
    }>;
    expect(normalizedOperations[0]?.props?.src).toBe(image);

    h.runOfficeCli.mockClear();
    const outside = path.join(tmpDir, 'secret.png');
    fs.writeFileSync(outside, 'private');
    const outsideResult = await edit.execute({
      path: file,
      operations: [{ action: 'add', parent: '/slide[1]', type: 'picture', props: { src: outside } }],
      preview: false,
    }, ctx());
    const remoteResult = await edit.execute({
      path: file,
      operations: [{ action: 'add', parent: '/slide[1]', type: 'picture', props: { src: 'https://example.com/logo.png' } }],
      preview: false,
    }, ctx());
    const nestedOutsideResult = await edit.execute({
      path: file,
      operations: [{
        action: 'add',
        parent: '/slide[1]',
        type: 'picture',
        props: { media: { image_src: outside } },
      }],
      preview: false,
    }, ctx());
    const activeLinkResult = await edit.execute({
      path: file,
      operations: [{ action: 'set', path: '/slide[1]/shape[1]', props: { href: 'javascript:alert(1)' } }],
      preview: false,
    }, ctx());

    expect(outsideResult).toMatchObject({ isError: true });
    expect(outsideResult.content).toContain("is outside this conversation's files");
    expect(remoteResult).toMatchObject({ isError: true });
    expect(remoteResult.content).toContain('does not accept URI');
    expect(nestedOutsideResult).toMatchObject({ isError: true });
    expect(nestedOutsideResult.content).toContain("is outside this conversation's files");
    expect(activeLinkResult).toMatchObject({ isError: true });
    expect(activeLinkResult.content).toContain('unsafe URI scheme');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
  });

  it('checks OpenXML validity and document issues without hiding validation findings', async () => {
    const file = path.join(h.workspace, 'existing.docx');
    fs.writeFileSync(file, 'fixture');
    const artifactSha256 = `sha256:${createHash('sha256').update('fixture').digest('hex')}`;
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 2, stdout: '{"valid":false,"errors":["bad rel"]}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"issues":[{"type":"format"}]}', stderr: '' });

    const result = await getTool('office_review').execute({ action: 'check', path: file }, ctx());
    const payload = JSON.parse(result.content);

    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      valid: false,
      issue_count: 1,
      artifact_revision: artifactSha256.slice('sha256:'.length, 'sha256:'.length + 16),
      path: file,
      artifact_sha256: artifactSha256,
      validation_exit_code: 2,
      validation: { valid: false, errors: ['bad rel'] },
      issue_scan_ok: true,
      issues: { issues: [{ type: 'format' }] },
    });
    expect(result.observations).toEqual({
      fileReads: [{ path: file, hash: artifactSha256 }],
    });
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['validate', file, '--json'],
      ['view', file, 'issues', '--json'],
    ]);
    expect(h.closeOfficeFile).toHaveBeenCalledWith(file, path.dirname(file));

    h.runOfficeCli.mockReset();
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({
        code: 0,
        stdout: '{"success":true,"data":{"count":18,"issues":[{"type":"format","severity":"warning"}]}}',
        stderr: '',
      });
    const warningOnly = await getTool('office_review').execute({ action: 'check', path: file }, ctx());
    expect(warningOnly.isError).toBeUndefined();
    expect(JSON.parse(warningOnly.content)).toMatchObject({
      valid: true,
      issue_count: 18,
      issue_severity_counts: { blocker: 0, warning: 1, info: 0, unknown: 17 },
      structural_review_status: 'indeterminate',
      artifact_revision: artifactSha256.slice('sha256:'.length, 'sha256:'.length + 16),
      issues: { data: { count: 18, issues: [{ severity: 'warning' }] } },
    });
  });

  it.each([true, false])('retries only one read-only validation on a busy resident (recovers=%s)', async (recovers) => {
    const file = path.join(h.workspace, 'existing.docx');
    fs.writeFileSync(file, 'fixture');
    const busy = { code: 3, stdout: JSON.stringify({
      success: false, message: 'Resident is running but the command could not be delivered (main pipe busy or unresponsive).',
    }), stderr: '' };
    h.runOfficeCli
      .mockResolvedValueOnce(busy)
      .mockResolvedValueOnce(recovers ? { code: 0, stdout: '{"valid":true}', stderr: '' } : busy)
      .mockResolvedValueOnce({ code: 0, stdout: '{"issues":[]}', stderr: '' });

    const result = await getTool('office_review').execute({ action: 'check', path: file }, ctx());

    expect(Boolean(result.isError)).toBe(!recovers);
    expect(JSON.parse(result.content)).toMatchObject({ valid: recovers, validation_exit_code: recovers ? 0 : 3 });
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['validate', file, '--json'], ['validate', file, '--json'], ['view', file, 'issues', '--json'],
    ]);
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it.each(['docx', 'xlsx', 'pptx'])('preserves native numeric issue severity for %s review', async (extension) => {
    const file = path.join(h.workspace, `numeric-review.${extension}`);
    fs.writeFileSync(file, 'fixture');
    // Pinned OfficeCLI v1.0.139 DocumentIssue.cs: Error=0, Warning=1, Info=2.
    // Native values take precedence over the legacy subtype fallback.
    for (const includeError of [false, true]) {
      h.runOfficeCli.mockReset();
      const issues = [
        { severity: 1, type: 0, message: 'Body paragraph missing first-line indent' },
        { severity: 2, type: 0, message: 'Mixed CJK/Latin punctuation' },
        ...(includeError ? [{ severity: 0, subtype: 'formula_cache_stale' }] : []),
      ];
      h.runOfficeCli.mockImplementation(async (args: string[]) => ({
        code: 0, stderr: '', stdout: JSON.stringify(args[0] === 'validate' ? { valid: true }
          : args[2] === 'issues' ? { success: true, data: { count: issues.length, issues } }
            : args[2] === 'stats' ? { success: true, data: { sheets: 1, totalCells: 1, formulaCells: 0, errorCells: 0 } }
              : { success: true, data: { results: [] } }),
      }));
      const result = await getTool('office_review').execute({ action: 'check', path: file }, ctx());
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content)).toMatchObject({
        valid: true,
        issue_severity_counts: { blocker: includeError ? 1 : 0, warning: 1, info: 1, unknown: 0 },
        structural_review_status: includeError ? 'blockers_found' : 'reviewed',
      });
      expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
    }
  });

  it('keeps unrecognized severity values and unreturned issues indeterminate', async () => {
    const file = path.join(h.workspace, 'unknown-severity.docx');
    fs.writeFileSync(file, 'fixture');
    const issues = [3, -1, 1.5, '1', null, false, {}].map(severity => ({ severity }));
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ count: issues.length + 1, issues }), stderr: '' });
    const result = await getTool('office_review').execute({ action: 'check', path: file }, ctx());
    expect(JSON.parse(result.content)).toMatchObject({
      valid: true, issue_severity_counts: { blocker: 0, warning: 0, info: 0, unknown: 8 },
      structural_review_status: 'indeterminate',
    });
  });

  it('adds compact XLSX statistics and keeps incomplete issue severity explicit', async () => {
    const file = path.join(h.workspace, 'formula-review.xlsx');
    fs.writeFileSync(file, 'fixture');
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify({
          success: true,
          data: {
            count: 4,
            issues: [
              { subtype: 'formula_eval_error' },
              { subtype: 'formula_cache_stale' },
              { type: 'format' },
            ],
          },
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify({
          success: true,
          data: { sheets: 2, totalCells: 48, emptyCells: 4, formulaCells: 6, errorCells: 1 },
        }),
        stderr: '',
      });

    const result = await getTool('office_review').execute({ action: 'check', path: file }, ctx());
    const payload = JSON.parse(result.content);

    expect(result.isError).toBeUndefined();
    expect(payload).toMatchObject({
      valid: true,
      issue_count: 4,
      issue_severity_counts: { blocker: 1, warning: 1, info: 0, unknown: 2 },
      structural_review_status: 'blockers_found',
      xlsx_stats_scan_ok: true,
      xlsx_stats: { sheet_count: 2, total_cells: 48, formula_cells: 6, error_cells: 1 },
    });
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['validate', file, '--json'],
      ['view', file, 'issues', '--json'],
      ['view', file, 'stats', '--json'],
    ]);

    h.runOfficeCli.mockReset();
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"success":true,"data":{"count":0,"issues":[]}}', stderr: '' })
      .mockResolvedValueOnce({ code: 3, stdout: '', stderr: 'stats unavailable' });
    const incomplete = await getTool('office_review').execute({ action: 'check', path: file }, ctx());
    expect(incomplete.isError).toBeUndefined();
    expect(JSON.parse(incomplete.content)).toMatchObject({
      valid: true,
      issue_count: 0,
      structural_review_status: 'indeterminate',
      xlsx_stats_scan_ok: false,
    });
  });

  it.each([
    ['check', false], ['check_and_render', false], ['check', true],
  ] as const)('reports a chart range mismatch during %s (incomplete native scan: %s) without changing the workbook or blocking render', async (action, incomplete) => {
    const file = path.join(h.workspace, 'chart-review.xlsx');
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="Report"/></sheets></workbook>'));
    zip.addFile('xl/charts/chart1.xml', Buffer.from('<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart><c:ser><c:cat><c:strRef><c:f>Report!A22:A25</c:f></c:strRef></c:cat><c:val><c:numRef><c:f>Report!B23:B25</c:f></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>'));
    zip.writeZip(file);
    const before = fs.readFileSync(file);
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ success: true, data: { count: incomplete ? 3 : 1, issues: [{ subtype: 'formula_cache_stale' }] } }), stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"success":true,"data":{"sheets":1,"totalCells":8,"formulaCells":0,"errorCells":0}}', stderr: '' });
    const result = await getTool('office_review').execute({ action, path: file, ...(action === 'check_and_render' ? { pages: ['1'] } : {}) }, ctx());
    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(action === 'check' ? result.content : result.content.match(/<office-check>\s*([\s\S]*?)\s*<\/office-check>/)![1]);
    const warning = { subtype: 'chart_category_value_range_mismatch', severity: 'warning', category_count: 4, value_count: 3 };
    expect(payload).toMatchObject({ valid: true, xlsx_chart_range_scan_ok: true, xlsx_chart_range_findings: 1 });
    if (incomplete) {
      expect(payload).toMatchObject({
        structural_review_status: 'indeterminate', issue_count: 3,
        issue_severity_counts: { blocker: 0, warning: 1, info: 0, unknown: 2 },
        issues: { data: { count: 3, issues: [{ subtype: 'formula_cache_stale' }] } },
        xlsx_chart_range_warnings: [warning],
      });
    } else {
      expect(payload).toMatchObject({
        structural_review_status: 'reviewed', issue_count: 2,
        issue_severity_counts: { blocker: 0, warning: 2, info: 0, unknown: 0 },
        issues: { data: { count: 2, issues: [{ subtype: 'formula_cache_stale' }, warning] } },
      });
    }
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['validate', file, '--json'], ['view', file, 'issues', '--json'], ['view', file, 'stats', '--json'],
    ]);
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(action === 'check_and_render' ? 1 : 0);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it.each(['check', 'check_and_render'])('reports incomplete PPTX contrast coverage for %s without changing the document', async (action) => {
    const file = path.join(h.workspace, 'unreviewed.pptx');
    fs.writeFileSync(file, 'original-document');
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"success":true,"data":{"count":0,"issues":[]}}', stderr: '' })
      .mockResolvedValueOnce({ code: 3, stdout: '', stderr: 'Synthetic contrast scan unavailable' });
    h.renderOfficePageToPng.mockResolvedValueOnce(Buffer.from('png-bytes'));
    const result = await getTool('office_review').execute({ action, path: file }, ctx());
    const body = action === 'check' ? result.content : result.content.match(/<office-check>\n([\s\S]*?)\n<\/office-check>/)![1];
    expect(JSON.parse(body)).toMatchObject({ valid: true, contrast_scan_ok: false, picture_scan_ok: false,
      structural_review_status: 'indeterminate' });
    expect(fs.readFileSync(file, 'utf8')).toBe('original-document');
    expect(h.closeOfficeFile).toHaveBeenCalledWith(file, h.workspace);
  });

  it('supplements the PPTX issue scan with theme-aware contrast findings', async () => {
    const file = path.join(h.workspace, 'existing.pptx');
    fs.writeFileSync(file, 'fixture');
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"success":true,"data":{"count":0,"issues":[]}}', stderr: '' })
      .mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify({
          success: true,
          data: { matches: 1, results: [{
            path: '/',
            type: 'presentation',
            format: { 'theme.color.dk1': '#000000', 'theme.color.lt1': '#FFFFFF' },
            children: [{
              path: '/slide[1]',
              type: 'slide',
              format: { background: '#0F172A' },
              children: [{
                path: '/slide[1]/shape[1]',
                type: 'placeholder',
                children: [{
                  path: '/slide[1]/shape[1]/p[1]/r[1]',
                  type: 'run',
                  text: 'AI 办公助手',
                  format: { 'effective.size': '44pt' },
                }],
              }],
            }],
          }] },
        }),
        stderr: '',
      });

    const result = await getTool('office_review').execute({ action: 'check', path: file }, ctx());
    const payload = JSON.parse(result.content);

    expect(result.isError).toBeUndefined();
    expect(payload).toMatchObject({
      valid: true,
      issue_count: 1,
      contrast_scan_ok: true,
      contrast_findings: 1,
      contrast_text_runs: 1,
      issues: {
        data: {
          count: 1,
          issues: [expect.objectContaining({
            subtype: 'low_contrast',
            severity: 'blocker',
            path: '/slide[1]/shape[1]',
          })],
        },
      },
    });
    expect(h.runOfficeCli.mock.calls.map(([args]) => args)).toEqual([
      ['validate', file, '--json'],
      ['view', file, 'issues', '--json'],
      ['get', file, '/', '--depth', '6', '--json'],
    ]);
  });

  it('checks before rendering and batches requested pages in one review call', async () => {
    const file = path.join(h.workspace, 'review.pptx');
    fs.writeFileSync(file, 'fixture');
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 2, stdout: '{"valid":false}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"issues":[]}', stderr: '' });

    const blocked = await getTool('office_review').execute({
      action: 'check_and_render',
      path: file,
      pages: ['1', '2'],
      analysis_mode: 'quality_review',
    }, ctx());
    expect(blocked.isError).toBe(true);
    expect(h.renderOfficePageToPng).not.toHaveBeenCalled();
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);

    h.runOfficeCli.mockReset();
    h.closeOfficeFile.mockReset();
    h.closeOfficeFile.mockResolvedValue(undefined);
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"issues":[]}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"success":true,"data":{"count":0,"issues":[]}}', stderr: '' });
    let activeRenders = 0;
    let maxActiveRenders = 0;
    h.renderOfficePageToPng.mockImplementation(async () => {
      activeRenders += 1;
      maxActiveRenders = Math.max(maxActiveRenders, activeRenders);
      await Promise.resolve();
      activeRenders -= 1;
      return Buffer.from('png-bytes');
    });
    const reviewed = await getTool('office_review').execute({
      action: 'check_and_render',
      path: file,
      pages: ['1', '2'],
      analysis_mode: 'quality_review',
    }, ctx());

    expect(reviewed.isError).toBeUndefined();
    expect(reviewed.images).toHaveLength(2);
    expect(reviewed.content).toContain('<office-check>');
    expect(reviewed.content).toContain('<office-render page="1">');
    expect(reviewed.content).toContain('<office-render page="2">');
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(2);
    expect(maxActiveRenders).toBe(1);
    // One resident serves the check and both pages: a single close at the end,
    // and the full artifact hash is stated once in the check block rather than
    // repeated in every page block.
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
    expect(reviewed.content).toContain('"artifact_sha256"');
    const pageBlocks = reviewed.content.split('<office-render').slice(1);
    expect(pageBlocks).toHaveLength(2);
    for (const block of pageBlocks) {
      expect(block).toContain('artifact_revision=');
      expect(block).not.toContain('artifact_sha256=');
    }
    expect(reviewed.content).not.toContain('artifact_changed_during_review');
    expect(reviewed.content).not.toContain('<office-review-note>');
  });

  it('reopens the resident and rehashes when the file changes on disk mid-review', async () => {
    // The resident holds an in-memory copy. If an external editor or another
    // conversation rewrites the file between pages, the later page must show
    // the current bytes and say so, instead of silently rendering the old
    // revision behind a check that no longer describes the file.
    const file = path.join(h.workspace, 'review-changed.pptx');
    fs.writeFileSync(file, 'fixture-v1');
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"issues":[]}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"success":true,"data":{"count":0,"issues":[]}}', stderr: '' });
    h.renderOfficePageToPng.mockImplementation(async (_file: string, _cwd: string, page: string) => {
      if (page === '1') fs.writeFileSync(file, 'fixture-v2-longer-than-before');
      return Buffer.from(`png-page-${page}`);
    });

    const reviewed = await getTool('office_review').execute({
      action: 'check_and_render',
      path: file,
      pages: ['1', '2', '3'],
    }, ctx());

    expect(reviewed.isError).toBeUndefined();
    expect(reviewed.images).toHaveLength(3);
    // guard reopen before page 2 + final close; page 3 sees no further change
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(2);
    expect(reviewed.content).toContain('<office-render page="1">');
    expect(reviewed.content).toContain('<office-render page="2" artifact_changed_during_review="true">');
    expect(reviewed.content).toContain('<office-render page="3">');
    expect(reviewed.content).toContain('<office-review-note>');
    expect(reviewed.content).toContain('page(s) 2 rendered');
    const revisions = [...reviewed.content.matchAll(/Rendered page=(\d) .*?artifact_revision=([0-9a-f]+)/g)]
      .map((m) => [m[1], m[2]]);
    expect(revisions.map(([page]) => page)).toEqual(['1', '2', '3']);
    expect(revisions[0][1]).not.toBe(revisions[1][1]);
    expect(revisions[1][1]).toBe(revisions[2][1]);
    const hashes = new Set((reviewed.observations?.fileReads ?? []).map((read) => read.hash));
    expect(hashes.size).toBe(2);
  });

  it('closes the resident once even when a later page fails during check_and_render', async () => {
    const file = path.join(h.workspace, 'review-partial.pptx');
    fs.writeFileSync(file, 'fixture');
    h.runOfficeCli
      .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"issues":[]}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '{"success":true,"data":{"count":0,"issues":[]}}', stderr: '' });
    h.renderOfficePageToPng.mockImplementation(async (_file: string, _cwd: string, page: string) => {
      if (page === '2') throw new Error('page 2 render failed');
      return Buffer.from(`png-page-${page}`);
    });

    const reviewed = await getTool('office_review').execute({
      action: 'check_and_render',
      path: file,
      pages: ['1', '2'],
    }, ctx());

    expect(reviewed.isError).toBe(true);
    expect(reviewed.images).toHaveLength(1);
    expect(reviewed.content).toContain('<office-check>');
    expect(reviewed.content).toContain('E_OFFICE_RENDER_FAILED');
    expect(reviewed.content).toContain('page 2 render failed');
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
    expect(h.closeOfficeFile).toHaveBeenCalledWith(file, path.dirname(file));
  });

  it.each(['overwrite', 'replace', 'delete'])('does not reuse stale resident pages after a timestamp-preserving %s', async (operation) => {
    const file = path.join(h.workspace, 'resident-source.pptx');
    const fixedTime = new Date('2026-01-01T00:00:00Z');
    fs.writeFileSync(file, 'version-one');
    fs.utimesSync(file, fixedTime, fixedTime);
    let resident: string | undefined;
    h.closeOfficeFile.mockImplementation(async () => { resident = undefined; });
    h.renderOfficePageToPng.mockImplementation(async () => {
      resident ??= fs.readFileSync(file, 'utf8');
      const rendered = Buffer.from(`image:${resident}`);
      if (h.renderOfficePageToPng.mock.calls.length === 1) {
        await new Promise(resolve => setTimeout(resolve, 20));
        if (operation === 'delete') {
          fs.unlinkSync(file);
        } else {
          const target = operation === 'replace' ? `${file}.replacement` : file;
          fs.writeFileSync(target, 'version-two');
          fs.utimesSync(target, fixedTime, fixedTime);
          if (operation === 'replace') fs.renameSync(target, file);
          expect(fs.statSync(file).size).toBe(Buffer.byteLength('version-one'));
          expect(fs.statSync(file).mtimeMs).toBe(fixedTime.getTime());
        }
      }
      return rendered;
    });
    const result = await getTool('office_review').execute({ action: 'render', path: file, pages: ['1', '2', '3'] }, ctx());
    const images = result.images?.map(image => Buffer.from(image.data, 'base64').toString());
    if (operation === 'delete') {
      expect(result.isError).toBe(true);
      expect(images).toEqual(['image:version-one']);
      expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(1);
    } else {
      expect(result.isError).toBeUndefined();
      expect(images).toEqual(['image:version-one', 'image:version-two', 'image:version-two']);
      expect(result.content).toContain('artifact_changed_during_review="true"');
      const hashes = new Set(result.observations?.fileReads?.map(read => read.hash));
      expect(hashes).toEqual(new Set(['version-one', 'version-two'].map(value => `sha256:${createHash('sha256').update(value).digest('hex')}`)));
    }
    expect(h.closeOfficeFile).toHaveBeenCalled();
  });

  it('reports the paginated Word page count for the exact reviewed revision without images', async () => {
    const file = path.join(h.workspace, 'long-report.docx');
    fs.writeFileSync(file, 'document bytes');
    h.countWordPreviewPages.mockResolvedValue(53);
    const review = getTool('office_review');
    expect((review.inputSchema as any).properties.action.enum).toContain('count_pages');

    const result = await review.execute({ action: 'count_pages', path: 'long-report.docx' }, ctx());

    const hash = createHash('sha256').update('document bytes').digest('hex');
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content)).toEqual({ page_count: 53, pagination: 'orkas_word_preview',
      artifact_revision: hash.slice(0, 16), artifact_sha256: `sha256:${hash}` });
    expect(result.images).toBeUndefined();
    expect(result.observations?.fileReads).toEqual([{ path: file, hash: `sha256:${hash}` }]);
    expect(h.countWordPreviewPages).toHaveBeenCalledExactlyOnceWith(Buffer.from('document bytes'), undefined);
    expect(h.renderOfficePageToPng).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it.each(['pagination timeout', 'revision changed'])('reports an unverified Word page count on %s', async failure => {
    const file = path.join(h.workspace, 'long-report.docx');
    fs.writeFileSync(file, 'document bytes');
    h.countWordPreviewPages.mockImplementation(async () => {
      if (failure === 'pagination timeout') throw new OfficeCliError('E_OFFICE_TIMEOUT', 'pagination timed out');
      fs.writeFileSync(file, 'new revision');
      return 53;
    });
    const result = await getTool('office_review').execute({ action: 'count_pages', path: file }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain(failure === 'pagination timeout' ? 'E_OFFICE_TIMEOUT' : 'E_OFFICE_FILE_CHANGED');
    expect(result.content).not.toContain('page_count');
    expect(result.observations).toBeUndefined();
    expect(h.closeOfficeFile).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('rejects a same-size DOCX rewrite when the filesystem reports identical whole-second timestamps', async () => {
    const file = path.join(h.workspace, 'coarse-time.docx');
    fs.writeFileSync(file, 'revision-a');
    const stat = fs.statSync;
    const coarse = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, ...args: unknown[]) => {
      const result = Reflect.apply(stat, fs, [target, ...args]);
      if (target === file && result) {
        result.mtimeMs = result.ctimeMs = 1_700_000_000_000;
      }
      return result;
    }) as typeof fs.statSync);
    syncBuiltinESMExports();
    try {
      h.countWordPreviewPages.mockImplementation(async () => {
        fs.writeFileSync(file, 'revision-b');
        return 53;
      });
      const result = await getTool('office_review').execute({ action: 'count_pages', path: file }, ctx());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_OFFICE_FILE_CHANGED');
      expect(result.observations).toBeUndefined();
    } finally {
      coarse.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('retains review read scope and accepts only DOCX without render inputs for page counts', async () => {
    const outside = path.join(tmpDir, 'outside.docx');
    const spreadsheet = path.join(h.workspace, 'report.xlsx');
    fs.writeFileSync(outside, 'outside');
    fs.writeFileSync(spreadsheet, 'spreadsheet');
    const review = getTool('office_review');

    for (const [input, code] of [
      [{ path: outside }, 'E_PATH_OUT_OF_SCOPE'],
      [{ path: spreadsheet }, 'E_BAD_INPUT'],
      [{ path: 'report.docx', pages: ['2'] }, 'E_BAD_INPUT'],
      [{ path: 'report.docx' }, 'E_NOT_FOUND'],
    ] as const) {
      const result = await review.execute({ action: 'count_pages', ...input }, ctx());
      expect(result.isError).toBe(true);
      expect(result.content).toContain(code);
    }
    expect(h.countWordPreviewPages).not.toHaveBeenCalled();
    expect(h.renderOfficePageToPng).not.toHaveBeenCalled();
  });

  it('keeps Word pagination within programmatic workspace-read scope', async () => {
    const file = path.join(h.workspace, 'report.docx');
    const outside = path.join(tmpDir, 'outside.docx');
    fs.writeFileSync(file, 'report bytes');
    fs.writeFileSync(outside, 'private bytes');
    h.countWordPreviewPages.mockResolvedValue(53);

    const result = await runProgramWithTools([getTool('office_review')], `
      const inside = await tools.office_review({action:"count_pages", path:"report.docx"});
      const outside = await tools.office_review({action:"count_pages", path:${JSON.stringify(outside)}});
      json({pages:JSON.parse(inside.content).page_count, outside:outside.ok});
    `, h.workspace);

    expect(result.isError, result.content).not.toBe(true);
    expect(result.content).toContain('"pages":53,"outside":false');
    expect(h.countWordPreviewPages).toHaveBeenCalledTimes(1);
  });

  it('rejects an unknown review action before validation or rendering', async () => {
    const file = path.join(h.workspace, 'unknown-action.pptx');
    fs.writeFileSync(file, 'fixture');

    const result = await getTool('office_review').execute({
      action: 'inspect',
      path: file,
      pages: ['1'],
    }, ctx());

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_BAD_INPUT');
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(h.renderOfficePageToPng).not.toHaveBeenCalled();
  });

  it('returns successful page evidence while marking a partially failed render batch as failed', async () => {
    const file = path.join(h.workspace, 'partial-render.pptx');
    fs.writeFileSync(file, 'fixture');
    h.renderOfficePageToPng.mockImplementation(async (
      _file: string,
      _cwd: string,
      page: string,
    ) => {
      if (page === '2') throw new Error('page 2 render failed');
      return Buffer.from(`png-page-${page}`);
    });

    const result = await getTool('office_review').execute({
      action: 'render',
      path: file,
      pages: ['1', '2'],
      analysis_mode: 'quality_review',
    }, ctx());

    expect(result.isError).toBe(true);
    expect(result.images).toHaveLength(1);
    expect(result.images?.[0]?.data).toBe(Buffer.from('png-page-1').toString('base64'));
    expect(result.content).toContain('<office-render page="1">');
    expect(result.content).toContain('<office-render page="2">');
    expect(result.content).toContain('E_OFFICE_RENDER_FAILED');
    expect(result.content).toContain('page 2 render failed');
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(2);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    // Render-only reviews name the source file once instead of echoing the
    // full artifact hash in every page block.
    expect(result.content.match(/<office-render-source /g)).toHaveLength(1);
    expect(result.content).toContain(`path="${file}"`);
    expect(result.content.split('<office-render page').slice(1).join('')).not.toContain('artifact_sha256=');
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
  });

  // Mirrors the renderer's OfficePageRenderError: the code is a structured
  // field, and the message carries the same prefix the real renderer writes.
  function pageUnavailable(page: string) {
    return Object.assign(new Error(`E_OFFICE_RENDER_PAGE_UNAVAILABLE: page ${page} has no visible Office page or worksheet.`),
      { code: 'E_OFFICE_RENDER_PAGE_UNAVAILABLE' });
  }

  function renderDiagnostics(content: string) {
    return [...content.matchAll(/<office-render-error>(.*?)<\/office-render-error>/g)].map(match => JSON.parse(match[1]));
  }

  it.each(['render', 'check_and_render'] as const)(
    '%s reviews the page a one-page document has and lists the absent requested page as a warning', async (action) => {
      const file = path.join(h.workspace, 'one-page.docx');
      fs.writeFileSync(file, 'one-page document');
      if (action === 'check_and_render') {
        h.runOfficeCli
          .mockResolvedValueOnce({ code: 0, stdout: '{"valid":true}', stderr: '' })
          .mockResolvedValueOnce({ code: 0, stdout: '{"issues":[]}', stderr: '' });
      }
      h.renderOfficePageToPng.mockImplementation(async (_file: string, _cwd: string, page: string) => {
        if (page !== '1') throw pageUnavailable(page);
        return Buffer.from('png-page-1');
      });

      const result = await getTool('office_review').execute({ action, path: file, pages: ['1', '2'] }, ctx());

      expect(result.isError, result.content).toBeUndefined();
      expect(result.images?.map(image => Buffer.from(image.data, 'base64').toString())).toEqual(['png-page-1']);
      expect(result.content).toContain('<office-render page="1">\nRendered page=1 ');
      expect(result.content).not.toContain('<office-render page="2"');
      expect(result.content).not.toContain('E_OFFICE_RENDER_FAILED');
      expect(renderDiagnostics(result.content)).toEqual([]);
      expect(result.content).toContain('<office-review-note>Not rendered: page(s) 2 (E_OFFICE_RENDER_PAGE_UNAVAILABLE');
      if (action === 'check_and_render') {
        expect(JSON.parse(result.content.match(/<office-check>\n([\s\S]*?)\n<\/office-check>/)![1])).toMatchObject({ valid: true });
      } else {
        expect(result.content).toContain(`<office-render-source path="${file}"`);
      }
      expect(result.observations?.fileReads).toEqual([
        { path: file, hash: `sha256:${createHash('sha256').update('one-page document').digest('hex')}` },
      ]);
      expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(2);
      expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(file, 'utf8')).toBe('one-page document');
    });

  it('keeps failing as before when none of the requested pages exists', async () => {
    const file = path.join(h.workspace, 'one-page.docx');
    fs.writeFileSync(file, 'one-page document');
    h.renderOfficePageToPng.mockImplementation(async (_file: string, _cwd: string, page: string) => {
      throw pageUnavailable(page);
    });

    const result = await getTool('office_review').execute({ action: 'render', path: file, pages: ['2', '3'] }, ctx());

    expect(result.isError).toBe(true);
    expect(result.images ?? []).toEqual([]);
    expect(result.content).toContain('<office-render page="2">\nE_OFFICE_RENDER_FAILED: ');
    expect(result.content).toContain('<office-render page="3">\nE_OFFICE_RENDER_FAILED: ');
    expect(renderDiagnostics(result.content).map(({ page, source_code }) => ({ page, source_code }))).toEqual([
      { page: '2', source_code: 'E_OFFICE_RENDER_PAGE_UNAVAILABLE' },
      { page: '3', source_code: 'E_OFFICE_RENDER_PAGE_UNAVAILABLE' },
    ]);
    expect(result.content).not.toContain('<office-review-note>');
    expect(h.closeOfficeFile).toHaveBeenCalledTimes(1);
  });

  it('warns only for the structured unavailable code and keeps other page failures failing', async () => {
    const file = path.join(h.workspace, 'mixed.pptx');
    fs.writeFileSync(file, 'fixture');
    h.renderOfficePageToPng.mockImplementation(async (_file: string, _cwd: string, page: string) => {
      if (page === '2') throw pageUnavailable(page);
      // Error-looking prose without the structured code is an ordinary failure.
      if (page === '3') throw new Error('E_OFFICE_RENDER_PAGE_UNAVAILABLE: copied into native output');
      return Buffer.from(`png-page-${page}`);
    });

    const result = await getTool('office_review').execute({ action: 'render', path: file, pages: ['1', '2', '3'] }, ctx());

    expect(result.isError).toBe(true);
    expect(result.images?.map(image => Buffer.from(image.data, 'base64').toString())).toEqual(['png-page-1']);
    expect(result.content).not.toContain('<office-render page="2"');
    expect(result.content).toContain('<office-render page="3">\nE_OFFICE_RENDER_FAILED: ');
    expect(renderDiagnostics(result.content)).toEqual([expect.objectContaining({
      page: '3', message: expect.stringContaining('copied into native output'),
    })]);
    expect(renderDiagnostics(result.content)[0].source_code).toBeUndefined();
    expect(result.content).toContain('<office-review-note>Not rendered: page(s) 2 (E_OFFICE_RENDER_PAGE_UNAVAILABLE');
    const blockOrder = [...result.content.matchAll(/<office-render page="(\d+)"/g)].map(match => match[1]);
    expect(blockOrder).toEqual(['1', '3']);
  });

  it.each([
    { error: Object.assign(new Error('Resident main pipe busy or unresponsive'), { exitCode: 3 }),
      expected: { message: 'Resident main pipe busy or unresponsive', exit_code: 3 } },
    { error: new OfficeCliError('E_OFFICE_TIMEOUT', 'OfficeCLI timed out after 60000ms: view'),
      expected: { message: 'OfficeCLI timed out after 60000ms: view', source_code: 'E_OFFICE_TIMEOUT' } },
    // Error-looking prose is evidence only; it must not become a guessed code.
    { error: new Error('E_OFFICE_TIMEOUT mentioned in native output'),
      expected: { message: 'E_OFFICE_TIMEOUT mentioned in native output' } },
    { error: null, expected: { message: 'No error details were provided.' } },
  ])('preserves explicit render failure facts without prescribing recovery: $expected', async ({ error, expected }) => {
    const file = path.join(h.workspace, 'failed-render.docx');
    fs.writeFileSync(file, 'unchanged document');
    h.renderOfficePageToPng.mockRejectedValueOnce(error);
    const result = await wrapToolWithCap(getTool('office_review'), {
      maxInlineTokens: 1000, toolResultsDir: path.join(tmpDir, 'render-results'),
    }).execute({
      action: 'render', path: file, pages: ['2'],
    }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_OFFICE_RENDER_FAILED:');
    const diagnostic = JSON.parse(result.content.match(/<office-render-error>(.*?)<\/office-render-error>/)![1]);
    expect(diagnostic).toEqual({ page: '2',
      artifact_revision: createHash('sha256').update('unchanged document').digest('hex').slice(0, 16), ...expected });
    expect(result.images ?? []).toEqual([]);
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(1);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('unchanged document');
    expect(h.closeOfficeFile).toHaveBeenCalledWith(file, path.dirname(file));
  });

  it.each(['token=private-test-value', '"token":"' + 'private-test-value'.repeat(1000) + '"'])(
    'bounds and redacts render diagnostics including long secret fields: %#', async (secret) => {
    const file = path.join(h.workspace, 'private-render.pptx');
    fs.writeFileSync(file, 'fixture');
    h.renderOfficePageToPng.mockRejectedValueOnce(new Error(
      `Native failure ${secret} /Users/test/private.pptx failed </office-render-error> ` + 'x'.repeat(100_000),
    ));
    const result = await getTool('office_review').execute({ action: 'render', path: file }, ctx());
    const diagnostic = JSON.parse(result.content.match(/<office-render-error>(.*?)<\/office-render-error>/)![1]);
    expect(diagnostic.message).toContain('Native failure');
    expect(diagnostic.message).not.toContain('private-test-value');
    expect(diagnostic.message).not.toContain('/Users/test/private.pptx');
    expect(diagnostic.message).toContain('</office-render-error>');
    expect(diagnostic.message.length).toBeLessThanOrEqual(243);
    expect(result.content.match(/<\/office-render-error>/g)).toHaveLength(1);
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('fixture');
  });

  it('keeps optional create and edit previews best-effort after a render failure', async () => {
    h.renderOfficePageToPng.mockRejectedValue(new OfficeCliError('E_OFFICE_TIMEOUT', 'preview timed out'));
    const file = path.join(h.workspace, 'preview-failure.pptx');
    const created = await getTool('create_pptx').execute({ path: file, slides: [{ title: 'Saved' }] }, ctx());
    expect(created.isError).toBeUndefined();
    expect(created.images).toBeUndefined();
    expect(created.content).not.toContain('office-render-error');
    expect(fs.readFileSync(file, 'utf8')).toBe('created-office-file');
    const edited = await getTool('edit_office').execute({ path: file, preview: true,
      operations: [{ action: 'set', path: '/slide[1]/shape[1]', props: { text: 'Updated' } }],
    }, ctx());
    expect(edited.isError).toBeUndefined();
    expect(edited.images).toBeUndefined();
    expect(edited.content).not.toContain('office-render-error');
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(2);
    expect(onFileWritten).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('created-office-file');
  });

  it('renders a page to an inline PNG and validates the page before execution', async () => {
    const file = path.join(h.workspace, 'existing.pptx');
    fs.writeFileSync(file, 'fixture');
    const render = getTool('office_review');
    const schema = render.inputSchema as any;

    const result = await render.execute({
      action: 'render',
      path: file,
      pages: ['2'],
      analysis_mode: 'quality_review',
    }, ctx());
    const invalid = await render.execute({ action: 'render', path: file, pages: ['--save=escaped.bin'] }, ctx());
    const zero = await render.execute({ action: 'render', path: file, pages: ['0'] }, ctx());
    const worksheetName = await render.execute({ action: 'render', path: file, pages: ['每日趋势'] }, ctx());

    expect(result.isError).toBeUndefined();
    expect(schema.properties.analysis_mode.enum).toEqual(['understand', 'quality_review']);
    expect(schema.properties.analysis_mode.description).toContain('default understand');
    expect(schema.properties.pages.description).toContain('worksheet positions');
    expect(render.description).not.toContain('quality_review');
    expect(schema.properties.action.description).toContain('check_and_render');
    expect(result.images).toEqual([{
      data: Buffer.from('png-bytes').toString('base64'),
      mediaType: 'image/png',
      analysisMode: 'quality_review',
    }]);
    const artifactSha256 = `sha256:${createHash('sha256').update('fixture').digest('hex')}`;
    const imageSha256 = `sha256:${createHash('sha256').update('png-bytes').digest('hex')}`;
    expect(result.content).toContain('page=2 mode=quality_review');
    expect(result.content).toContain(`artifact_revision=${artifactSha256.slice(7, 23)}`);
    expect(result.content).toContain(`image_revision=${imageSha256.slice(7, 23)}`);
    expect(result.observations).toEqual({
      fileReads: [{ path: file, hash: artifactSha256 }],
    });
    expect(invalid).toMatchObject({ isError: true });
    expect(invalid.content).toContain('positive integer');
    expect(zero).toMatchObject({ isError: true });
    expect(worksheetName).toMatchObject({ isError: true });
    expect(worksheetName.content).toContain('worksheet order, not a name or range');
    expect(h.renderOfficePageToPng).toHaveBeenCalledWith(file, path.dirname(file), '2', undefined, {
      onTextCollisionAudit: expect.any(Function),
    });
    expect(h.renderOfficePageToPng).toHaveBeenCalledTimes(1);
    expect(h.runOfficeCli).not.toHaveBeenCalled();
    expect(h.closeOfficeFile).toHaveBeenCalledWith(file, path.dirname(file));
  });

  it('binds nonfatal collision evidence to each reviewed PPT page and preserves other render modes', async () => {
    const file = path.join(h.workspace, 'collisions.pptx');
    fs.writeFileSync(file, 'unchanged');
    h.renderOfficePageToPng.mockImplementation(async (_file, _cwd, page, _signal, options) => {
      const audit = unassessedTextCollision(`page_${page}_not_assessed`);
      if (page === '1') {
        audit.status = 'checked'; audit.skipped = {}; audit.assessed_text_elements = 2;
        audit.warnings = [{ type: 'text_collision_candidate', severity: 'warning',
          paths: ['/slide[1]/shape[1]', '/slide[1]/shape[2]'], bounds: { x: 100, y: 100, width: 10, height: 20 } }];
        audit.table_visibility = { status: 'checked', coordinate_space: 'image_css_px', assessed_tables: 1,
          assessed_cells: 3, skipped: {}, limitations: [], warnings: [
            { type: 'table_outside_slide', severity: 'warning', path: '/slide[1]/table[@id=9]', clipped_rows: 2,
              overflow_px: { left: 0, top: 0, right: 0, bottom: 40 } },
          ] };
      }
      options?.onTextCollisionAudit(audit);
      return Buffer.from(`image-${page}`);
    });
    const reviewed = await getTool('office_review').execute({ action: 'render', path: file,
      pages: ['1', '2'], analysis_mode: 'quality_review' }, ctx());
    expect(reviewed.isError).toBeUndefined();
    expect(reviewed.images).toHaveLength(2);
    const blocks = reviewed.content.split('<office-render page=').slice(1);
    expect(blocks[0]).toContain('text_collision_candidate');
    expect(blocks[0]).toContain('/slide[1]/shape[1]');
    expect(blocks[0]).toContain('<office-table-visibility>');
    expect(blocks[0]).toContain('table_outside_slide');
    expect(blocks[0]).toContain('/slide[1]/table[@id=9]');
    expect(blocks[1]).not.toContain('office-table-visibility');
    expect(blocks[0]).not.toContain('page_2_not_assessed');
    expect(blocks[1]).toContain('page_2_not_assessed');
    expect(fs.readFileSync(file, 'utf8')).toBe('unchanged');
    for (const [ext, mode] of [['pptx', 'understand'], ['docx', 'quality_review'], ['xlsx', 'quality_review']]) {
      const other = path.join(h.workspace, `other.${ext}`);
      fs.writeFileSync(other, 'unchanged');
      const result = await getTool('office_review').execute({ action: 'render', path: other,
        pages: ['1'], analysis_mode: mode }, ctx());
      expect(result.content).not.toContain('office-text-collision');
      expect(result.content).not.toContain('office-table-visibility');
      expect(h.renderOfficePageToPng).toHaveBeenLastCalledWith(other, path.dirname(other), '1', undefined);
    }
  });

  it('ignores render-only fields on the check action and reports them', async () => {
    const file = path.join(h.workspace, 'existing.pptx');
    fs.writeFileSync(file, 'fixture');
    const review = getTool('office_review');
    const actionDescription = (review.inputSchema as any).properties.action.description;
    expect(actionDescription).toContain('path only');
    expect(actionDescription).toContain('Omit unrelated fields');

    const result = await review.execute({
      action: 'check',
      path: file,
      pages: ['1'],
    }, ctx());
    expect(result.content).toContain('ignored_fields');
    expect(result.content).toContain('pages');
    expect(h.runOfficeCli).toHaveBeenCalled();
  });
});
