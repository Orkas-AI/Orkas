import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import * as engine from '../../../../src/main/features/office/office_engine';
import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';

const require = createRequire(import.meta.url);
const { foreignDocxBytes } = require('../../../fixtures/office/foreign-docx.cjs') as {
  foreignDocxBytes: (spacedBreaks: boolean) => Buffer;
};

const CITED = 'CITED_CLAIM_202 revenue grew 18%.';
const NOTE = 'Source: FOOTNOTE_EVIDENCE_314';

/** Three body paragraphs and no notes part, authored without OfficeCLI so the
 *  engine's own output cannot define the document its edit is checked against. */
function sourceDocx(): Buffer {
  const zip = new AdmZip(foreignDocxBytes(false));
  zip.updateFile('word/document.xml', Buffer.from(zip.readAsText('word/document.xml').replace('<w:sectPr>',
    `<w:p><w:r><w:t>${CITED}</w:t></w:r></w:p><w:p><w:r><w:t>Closing paragraph.</w:t></w:r></w:p><w:sectPr>`)));
  return zip.toBuffer();
}

const CELL = 'Venue rental 6.8';
const tableCell = (text: string) => `<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;

/** One body paragraph followed by a 2x2 budget table, also authored without OfficeCLI. */
function tableDocx(): Buffer {
  const zip = new AdmZip(foreignDocxBytes(false));
  const table = '<w:tbl><w:tblPr><w:tblW w:w="8000" w:type="dxa"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>'
    + `<w:tr>${tableCell('Item')}${tableCell('Amount')}</w:tr>`
    + `<w:tr>${tableCell('Venue')}${tableCell(CELL)}</w:tr></w:tbl>`;
  zip.updateFile('word/document.xml', Buffer.from(zip.readAsText('word/document.xml').replace('<w:sectPr>',
    `<w:p><w:r><w:t>Budget request.</w:t></w:r></w:p>${table}<w:sectPr>`)));
  return zip.toBuffer();
}

function bodyParagraphs(documentXml: string): string[] {
  // `<w:p\b` excludes `<w:pPr>`; body paragraphs here are not nested.
  return documentXml.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) ?? [];
}

// Real OfficeCLI through the model-visible edit_office executor. OfficeCLI is
// bundled for desktop macOS and Windows only.
describe.skipIf(!['darwin', 'win32'].includes(process.platform))('Word footnotes through edit_office', () => {
  let workspace = '';
  let source = '';
  let before: Buffer;
  let written: string[];
  let commands: Array<{ verb: string; code: number; stderr: string }>;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-office-footnote-'));
    source = path.join(workspace, 'report.docx');
    before = sourceDocx();
    fs.writeFileSync(source, before);
    written = [];
    commands = [];
    const native = engine.runOfficeCli;
    vi.spyOn(engine, 'runOfficeCli').mockImplementation(async (args, opts) => {
      const output = await native(args, opts);
      commands.push({ verb: args[0], code: output.code, stderr: output.stderr });
      return output;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });

  function tool(name: string) {
    const found = createOfficeTools({ userId: 'office-footnote-fixture', extraRoots: [workspace],
      onFileWritten: file => { written.push(file); } }).find(candidate => candidate.name === name);
    if (!found) throw new Error(`missing ${name}`);
    return found;
  }

  it('reads just the requested Word paragraph without returning adjacent text', async () => {
    const read = await tool('office_read').execute({ path: source, mode: 'text', targets: ['/body/p[2]'] },
      { workingDir: workspace, state: {} });
    expect(read.isError, read.content).toBeUndefined();
    expect(read.content).toContain(CITED);
    expect(read.content).not.toContain('Closing paragraph.');
    expect(fs.readFileSync(source)).toEqual(before);
  });

  it('adds a native footnote to the cited paragraph and preserves the source', async () => {
    const target = path.join(workspace, 'report-cited.docx');
    const result = await tool('edit_office').execute({ path: source, output_path: target, preview: false,
      operations: [{ action: 'add', parent: '/body/p[2]', type: 'footnote', props: { text: NOTE } }],
    }, { workingDir: workspace, state: {} });

    expect(result.isError, result.content).toBeUndefined();
    expect(written).toEqual([target]);
    expect(fs.readFileSync(source)).toEqual(before);
    expect(commands.map(command => command.verb)).toEqual(expect.arrayContaining(['batch', 'validate']));
    expect(commands.filter(command => command.code !== 0 || command.stderr !== '')).toEqual([]);

    const zip = new AdmZip(fs.readFileSync(target));
    const footnotes = zip.readAsText('word/footnotes.xml');
    const notes = [...footnotes.matchAll(/<w:footnote\b([^>]*)>([\s\S]*?)<\/w:footnote>/g)]
      .filter(([, attributes]) => !/w:type="(?:separator|continuationSeparator|continuationNotice)"/.test(attributes));
    expect(notes).toHaveLength(1);
    const [, attributes, body] = notes[0];
    expect(body).toContain(NOTE);
    const id = /w:id="(-?\d+)"/.exec(attributes)?.[1];
    expect(id).toBeDefined();

    const paragraphs = bodyParagraphs(zip.readAsText('word/document.xml'));
    expect(paragraphs).toHaveLength(3);
    const references = paragraphs.map(paragraph => [...paragraph.matchAll(/<w:footnoteReference\b[^>]*w:id="(-?\d+)"/g)].map(match => match[1]));
    expect(references).toEqual([[], [id], []]);
    expect(paragraphs[1].indexOf(CITED)).toBeLessThan(paragraphs[1].indexOf('<w:footnoteReference'));
    expect(paragraphs[1]).not.toContain(NOTE);
    expect(paragraphs[2]).toContain('Closing paragraph.');
    expect(zip.readAsText('[Content_Types].xml')).toMatch(/PartName="\/word\/footnotes\.xml"[^>]*wordprocessingml\.footnotes\+xml/);
    expect(zip.readAsText('word/_rels/document.xml.rels')).toMatch(/relationships\/footnotes"[^>]*Target="\/?(?:word\/)?footnotes\.xml"|Target="\/?(?:word\/)?footnotes\.xml"[^>]*relationships\/footnotes"/);

    // The model's next read of the edited file finds the note as a footnote.
    const read = await tool('office_read').execute({ path: target }, { workingDir: workspace, state: {} });
    expect(read.isError, read.content).toBeUndefined();
    const footnoteSection = JSON.parse(read.content).sections.find((section: { target: string }) => section.target === '/footnotes');
    expect(footnoteSection.status).toBe('complete');
    expect(JSON.stringify(footnoteSection.data)).toContain(NOTE);
  }, 60_000);

  it('retains both independently edited native Office copies when concurrent tasks request one output name', async () => {
    const target = path.join(workspace, 'report-review.docx');
    const notes = ['First independent review 721.', 'Second independent review 935.'];
    const results = await Promise.all(notes.map(text => tool('edit_office').execute({
      path: source, output_path: target, preview: false,
      operations: [{ action: 'add', parent: '/body/p[2]', type: 'footnote', props: { text } }],
    }, { workingDir: workspace, state: {} })));
    const paths = results.map(result => {
      expect(result.isError, result.content).toBeUndefined();
      return JSON.parse(/<office-artifact>(.+)<\/office-artifact>/.exec(result.content)![1]).artifact_path as string;
    });
    expect(paths.slice().sort()).toEqual([path.join(workspace, 'report-review-2.docx'), target].sort());
    expect(written.slice().sort()).toEqual(paths.slice().sort());
    expect(fs.readFileSync(source)).toEqual(before);
    for (const [i, output] of paths.entries()) {
      const zip = new AdmZip(fs.readFileSync(output));
      const footnotes = zip.readAsText('word/footnotes.xml');
      expect(footnotes).toContain(notes[i]);
      expect(footnotes).not.toContain(notes[1 - i]);
    }
    expect(commands.filter(command => command.code !== 0 || command.stderr !== '')).toEqual([]);
    expect(fs.readdirSync(workspace).filter(name => name.startsWith('.orkas-office-edit-'))).toEqual([]);
  }, 60_000);

  // A cited figure inside a table keeps its note on that cell's paragraph.
  it('adds a native footnote to a table cell paragraph', async () => {
    fs.writeFileSync(source, tableDocx());
    const table = fs.readFileSync(source);
    const target = path.join(workspace, 'request-cited.docx');
    const result = await tool('edit_office').execute({ path: source, output_path: target, preview: false,
      operations: [{ action: 'add', parent: '/body/tbl[1]/tr[2]/tc[2]/p[1]', type: 'footnote', props: { text: NOTE } }],
    }, { workingDir: workspace, state: {} });

    expect(result.isError, result.content).toBeUndefined();
    expect(written).toEqual([target]);
    expect(fs.readFileSync(source)).toEqual(table);
    expect(commands.filter(command => command.code !== 0 || command.stderr !== '')).toEqual([]);

    const zip = new AdmZip(fs.readFileSync(target));
    const notes = [...zip.readAsText('word/footnotes.xml').matchAll(/<w:footnote\b([^>]*)>([\s\S]*?)<\/w:footnote>/g)]
      .filter(([, attributes]) => !/w:type="(?:separator|continuationSeparator|continuationNotice)"/.test(attributes));
    expect(notes).toHaveLength(1);
    expect(notes[0][2]).toContain(NOTE);
    const id = /w:id="(-?\d+)"/.exec(notes[0][1])?.[1];
    const document = zip.readAsText('word/document.xml');
    const cells = (/<w:tbl>[\s\S]*<\/w:tbl>/.exec(document)?.[0] ?? '').match(/<w:tc>[\s\S]*?<\/w:tc>/g) ?? [];
    expect(cells).toHaveLength(4);
    const references = cells.map(cell => [...cell.matchAll(/<w:footnoteReference\b[^>]*w:id="(-?\d+)"/g)].map(match => match[1]));
    expect(references).toEqual([[], [], [], [id]]);
    expect(cells[3].indexOf(CELL)).toBeLessThan(cells[3].indexOf('<w:footnoteReference'));
    expect(document.replace(/<w:tbl>[\s\S]*<\/w:tbl>/, '')).not.toContain('<w:footnoteReference');
  }, 60_000);

  it.each([
    ['/', 'Footnotes must be added to a paragraph'],
    ['/body/p[9]', 'Path not found: /body/p[9]'],
    ['/body/tbl[1]/tr[2]/tc[2]', 'table cells only accept paragraphs'],
  ])('refuses a footnote whose parent is %s without writing an output', async (parent, reason) => {
    if (parent.startsWith('/body/tbl')) { before = tableDocx(); fs.writeFileSync(source, before); }
    const target = path.join(workspace, 'report-refused.docx');
    const result = await tool('edit_office').execute({ path: source, output_path: target, preview: false,
      operations: [{ action: 'add', parent, type: 'footnote', props: { text: NOTE } }],
    }, { workingDir: workspace, state: {} });

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/^E_OFFICE_EDIT_FAILED:/);
    expect(result.content).toContain(reason);
    expect(fs.existsSync(target)).toBe(false);
    expect(written).toEqual([]);
    expect(fs.readFileSync(source)).toEqual(before);
    expect(fs.readdirSync(workspace).filter(name => name.startsWith('.orkas-office-edit-'))).toEqual([]);
  }, 60_000);
});
