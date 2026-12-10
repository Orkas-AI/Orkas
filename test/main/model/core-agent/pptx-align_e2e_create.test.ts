import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import * as engine from '../../../../src/main/features/office/office_engine';
import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';

function creationReceipt(result: { content: string }) {
  const receipt = /<office-creation>(.+)<\/office-creation>/.exec(result.content)?.[1];
  expect(receipt).toBeDefined();
  return JSON.parse(receipt!);
}

// The advertised alignment values must be the ones the bundled OfficeCLI
// accepts (2026-12-05: every live deck sent valign "mid" and lost its batch).
// OfficeCLI is bundled for desktop macOS and Windows only.
describe.skipIf(!['darwin', 'win32'].includes(process.platform))('Office alignment values on the real engine', () => {
  let workspace = '';

  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-office-align-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });

  function tool(name: string) {
    const found = createOfficeTools({ userId: 'office-align-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state') }).find(candidate => candidate.name === name);
    if (!found) throw new Error(`missing ${name}`);
    return found;
  }

  function schemaEnum(name: string, pick: (schema: any) => any): string[] {
    return pick(tool(name).inputSchema as any).enum;
  }

  it('creates a deck whose shapes use every listed align and valign value', async () => {
    const valigns = schemaEnum('create_pptx', s => s.properties.slides.items.properties.shapes.items.properties.valign);
    const aligns = schemaEnum('create_pptx', s => s.properties.slides.items.properties.shapes.items.properties.align);
    const shapes = valigns.flatMap((valign, row) => aligns.map((align, column) => ({
      text: `${align}-${valign}`, align, valign,
      x: `${0.5 + column * 3}in`, y: `${0.5 + row * 1.5}in`, width: '2.8in', height: '1.2in',
    })));
    const result = await tool('create_pptx').execute({ path: 'aligned.pptx', preview: false,
      slides: [{ title: 'Alignment', shapes }] }, { workingDir: workspace, state: {} });
    expect(result.isError, result.content).toBeUndefined();
    const slide = new AdmZip(path.join(workspace, 'aligned.pptx')).readAsText('ppt/slides/slide1.xml');
    for (const anchor of ['t', 'ctr', 'b']) expect(slide).toContain(`anchor="${anchor}"`);
    for (const algn of ['ctr', 'r', 'just']) expect(slide).toContain(`algn="${algn}"`);
  }, 90_000);

  it('creates a workbook whose cells use every listed halign and valign value', async () => {
    const cell = (s: any) => s.properties.sheets.items.properties.rows.items.items.properties;
    const valigns = schemaEnum('create_xlsx', s => cell(s).valign);
    const haligns = schemaEnum('create_xlsx', s => cell(s).halign);
    const rows = valigns.map(valign => haligns.map(halign => ({ value: `${halign}-${valign}`, halign, valign })));
    const result = await tool('create_xlsx').execute({ path: 'aligned.xlsx', preview: false,
      sheets: [{ name: 'Alignment', rows }] }, { workingDir: workspace, state: {} });
    expect(result.isError, result.content).toBeUndefined();
    const styles = new AdmZip(path.join(workspace, 'aligned.xlsx')).readAsText('xl/styles.xml');
    for (const vertical of ['top', 'center']) expect(styles).toContain(`vertical="${vertical}"`);
    for (const horizontal of ['left', 'center', 'right', 'justify']) expect(styles).toContain(`horizontal="${horizontal}"`);
  }, 90_000);

  it('still rejects the unlisted "mid" as a correctable authoring error', async () => {
    const result = await tool('create_pptx').execute({ path: 'mid.pptx', preview: false,
      slides: [{ title: 'Mid', shapes: [{ text: 'mid', valign: 'mid', x: '1in', y: '1in', width: '3in', height: '1in' }] }],
    }, { workingDir: workspace, state: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid valign: mid');
    expect(creationReceipt(result)).toMatchObject({ publication: 'not_published', retry_available: true });
    expect(fs.existsSync(path.join(workspace, 'mid.pptx'))).toBe(false);
  }, 90_000);

  it('creates a native chart with the three labelled values at their three corresponding categories', async () => {
    const result = await tool('create_pptx').execute({
      path: 'category-chart.pptx', preview: false,
      slides: [{ title: '利用率', charts: [{
        type: 'column', data: '使用率:东工位:75,西工位:35,北工位:90', categories: '东工位,西工位,北工位',
        x: '1in', y: '1in', width: '6in', height: '4in',
      }] }],
    }, { workingDir: workspace, state: {} });
    expect(result.isError, result.content).toBeUndefined();
    const zip = new AdmZip(path.join(workspace, 'category-chart.pptx'));
    const chart = zip.getEntries().find(row => /\/charts\/chart\d+\.xml$/i.test(row.entryName))?.getData().toString('utf8');
    expect(chart).toBeDefined();
    expect(chart!.match(/<c:ser>/g)).toHaveLength(1);
    const points = (name: 'cat' | 'val') => {
      const section = new RegExp(`<c:${name}>([\\s\\S]*?)</c:${name}>`).exec(chart!)?.[1] ?? '';
      return [...section.matchAll(/<c:pt idx="(\d+)"><c:v>([^<]*)<\/c:v><\/c:pt>/g)].map(([, index, value]) => [index, value]);
    };
    expect(points('cat')).toEqual([['0', '东工位'], ['1', '西工位'], ['2', '北工位']]);
    expect(points('val')).toEqual([['0', '75'], ['1', '35'], ['2', '90']]);
  }, 90_000);

  it('reports a category-labelled series with missing or duplicate labels before creating the deck', async () => {
    for (const [index, data] of ['利用:东:75,北:90', '利用:东:75,东:35,北:90'].entries()) {
      const file = `bad-chart-${index}.pptx`;
      const result = await tool('create_pptx').execute({
        path: file, preview: false,
        slides: [{ charts: [{ type: 'column', data, categories: '东,西,北' }] }],
      }, { workingDir: workspace, state: {} });
      expect(result.isError).toBe(true);
      expect(result.content).toContain('category labels');
      expect(fs.existsSync(path.join(workspace, file))).toBe(false);
    }
  }, 90_000);

  it('creates editable tables with each advertised style family, accent variants and an explicit GUID', async () => {
    const styleGuid = '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}';
    const styles = ['medium1', 'medium2', 'medium3', 'medium4', 'light1', 'light2', 'light3',
      'dark1', 'dark2', 'none', 'dark2-accent1', 'medium3-accent4', styleGuid];
    const slides = styles.map(style => ({ title: style, tables: [{ rows: [['Site', 'Value'], ['North', 42]], style }] }));
    const result = await tool('create_pptx').execute({ path: 'styled-tables.pptx', preview: false, slides },
      { workingDir: workspace, state: {} });
    expect(result.isError, result.content).toBeUndefined();
    const zip = new AdmZip(path.join(workspace, 'styled-tables.pptx'));
    const writtenStyles = styles.map((_, index) => {
      const slide = zip.readAsText(`ppt/slides/slide${index + 1}.xml`);
      expect(slide).toContain('<a:tbl>');
      expect(slide).toContain('<a:t>North</a:t>');
      expect(slide).toContain('<a:t>42</a:t>');
      const id = /<a:tableStyleId>([^<]+)<\/a:tableStyleId>/.exec(slide)?.[1];
      expect(id).toMatch(/^\{[0-9A-F-]{36}\}$/i);
      return id;
    });
    expect(new Set(writtenStyles).size).toBe(styles.length);
    expect(writtenStyles.at(-1)).toBe(styleGuid);
  }, 90_000);

  it('rolls back an invalid table style and preserves the existing one-correction path', async () => {
    const create = tool('create_pptx');
    const ctx = { workingDir: workspace, state: {} };
    const slides = [
      { title: 'Overview' },
      { title: 'Appendix', tables: [{ rows: [['Site', 'Value'], ['North', 42]], style: 'invalid-custom-style' }] },
    ];
    const failed = await create.execute({ path: 'appendix.pptx', preview: false, slides }, ctx);
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain('Invalid table style');
    const receipt = creationReceipt(failed);
    expect(receipt).toMatchObject({ publication: 'not_published', retry_available: true, attempt: 1 });
    expect(fs.existsSync(path.join(workspace, 'appendix.pptx'))).toBe(false);
    const corrected = await create.execute({
      path: 'appendix.pptx', preview: false, retry_of: receipt.operation_id,
      slides: [slides[0], { ...slides[1], tables: [{ rows: [['Site', 'Value'], ['North', 42]], style: 'medium2' }] }],
    }, ctx);
    expect(corrected.isError, corrected.content).toBeUndefined();
    expect(creationReceipt(corrected)).toMatchObject({ operation_id: receipt.operation_id, publication: 'published', attempt: 2 });
    const zip = new AdmZip(path.join(workspace, 'appendix.pptx'));
    expect(zip.readAsText('ppt/slides/slide1.xml')).toContain('Overview');
    expect(zip.readAsText('ppt/slides/slide2.xml')).toContain('<a:t>North</a:t>');
    expect(zip.readAsText('ppt/slides/slide2.xml')).toContain('<a:tableStyleId>{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}</a:tableStyleId>');
    expect(fs.readdirSync(workspace).filter(file => file.endsWith('.pptx'))).toEqual(['appendix.pptx']);
  }, 90_000);

});
