import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';
import { runProgramWithTools } from '../../../helpers/programmatic-tools';

// Real OfficeCLI. A reviewer edits or rereads a file and must be able to trust
// the edit receipt and the direct read without rereading the whole document.
const platformReady = ['darwin', 'win32'].includes(process.platform);

async function withWorkspace(name: string, run: (ctx: {
  workspace: string;
  context: { workingDir: string; state: Record<string, unknown> };
  tool: (name: string) => ReturnType<typeof createOfficeTools>[number];
  tools: ReturnType<typeof createOfficeTools>;
}) => Promise<void>) {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `office-${name}-`)));
  try {
    const written = new Set<string>();
    const tools = createOfficeTools({ userId: `office-${name}-fixture`, extraRoots: [workspace],
      creationStateDir: path.join(workspace, 'creation-state'),
      hasProducedPath: (file: string) => written.has(file),
      onFileWritten: (file: string) => { written.add(file); },
    });
    const tool = (toolName: string) => {
      const found = tools.find(candidate => candidate.name === toolName);
      if (!found) throw new Error(`missing ${toolName}`);
      return found;
    };
    await run({ workspace, context: { workingDir: workspace, state: {} }, tool, tools });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}

describe.skipIf(!platformReady)('Office edit receipts report effective changes', () => {
  it('recovers an overlapping merge at the anchor without damaging adjacent rows', async () => {
    await withWorkspace('xlsx-unmerge', async ({ workspace, context, tool }) => {
      const source = path.join(workspace, 'prices.xlsx');
      const created = await tool('create_xlsx').execute({ path: source, preview: false,
        sheets: [{ name: 'Prices', rows: [[{ value: 'Prices', merge: 'A1:B1' }], ['Birch', 15]] }],
      }, context);
      expect(created.isError, created.content).toBeFalsy();
      const before = fs.readFileSync(source);
      const setMerge = (merge: string) => tool('edit_office').execute({ path: source, operations: [
        { action: 'set', path: '/Prices/A1', props: { merge } },
      ] }, context);
      const failed = await setMerge('A1:A1');
      expect(failed.isError).toBe(true);
      expect(fs.readFileSync(source)).toEqual(before);
      const cleared = await setMerge('false');
      expect(cleared.isError, cleared.content).toBeFalsy();
      const read = await tool('office_read').execute({ path: source, mode: 'get', targets: ['/Prices/A1:B2'] }, context);
      expect(read.content).toContain('A2=Birch');
      expect(read.content).toContain('B2=15');
      expect(read.content).not.toContain('merge=A1:B1');
      expect(failed.content).toContain('E_OFFICE_EDIT_FAILED');
      expect(failed.content).toMatch(/merge.*"false".*anchor/i);
    });
  }, process.platform === 'win32' ? 90_000 : undefined); // Four sequential operations use the real OfficeCLI.

  it('separates changed and already-correct workbook cells and matches a fresh reread', async () => {
    await withWorkspace('xlsx-effects', async ({ workspace, context, tool }) => {
      const source = path.join(workspace, 'draft.xlsx');
      const created = await tool('create_xlsx').execute({ path: source, preview: false,
        sheets: [{ name: 'Sheet1', rows: [['Name', 'Phrase'], ['Lin', 'red cherry'], ['Chen', 'blue sky']] }],
      }, context);
      expect(created.isError, created.content).toBeUndefined();
      const original = fs.readFileSync(source);

      const edit = await tool('edit_office').execute({ path: source, output_path: 'checked.xlsx', operations: [
        { action: 'set', path: '/Sheet1/B2', props: { value: 'red apple' } },
        { action: 'set', path: '/Sheet1/B3', props: { value: 'blue sky' } },
        { action: 'set', path: '/Sheet1/A2', props: { value: 'Lin' } },
        { action: 'set', path: '/Sheet1/C2', props: { value: 'new note' } },
        { action: 'set', path: '/Sheet1/D2', props: { value: '(empty)' } },
      ] }, context);
      expect(edit.isError, edit.content).toBeUndefined();
      expect(edit.content).toContain('Effective changes: 3 changed, 2 unchanged.');
      // A blank cell is shown as blank, distinct from the literal text "(empty)".
      expect(edit.content).toContain('/Sheet1/C2: "" → "new note"');
      expect(edit.content).toContain('/Sheet1/D2: "" → "(empty)"');
      expect(edit.content).toContain('/Sheet1/B2: "red cherry" → "red apple"');
      expect(edit.content).toMatch(/Unchanged \(already had the requested result\): \/Sheet1\/B3, \/Sheet1\/A2/);
      expect(edit.content).not.toMatch(/\/Sheet1\/B3: /);
      expect(fs.readFileSync(source)).toEqual(original);

      const reread = await tool('office_read').execute({ path: 'checked.xlsx', mode: 'get', targets: ['/Sheet1/A2:B3'] }, context);
      expect(reread.isError, reread.content).toBeUndefined();
      expect(reread.content).toMatch(/A2=Lin \| B2="?red apple"? \| A3=Chen \| B3="?blue sky"?/);
    });
  });

  // Several real OfficeCLI operations run in sequence; the Windows cold path can exceed 30 seconds.
  it('reports Word text, formatting and no-op paragraph edits, and itemizes nothing for structural batches', async () => {
    await withWorkspace('docx-effects', async ({ context, tool }) => {
      const created = await tool('create_docx').execute({ path: 'notes.docx', preview: false,
        paragraphs: [{ text: 'Opening line' }, { text: 'Keep this line' }, { text: 'Make this bold' }] }, context);
      expect(created.isError, created.content).toBeUndefined();
      const outline = await tool('office_read').execute({ path: 'notes.docx', mode: 'get', targets: ['/body'] }, context);
      const paragraphs = [...outline.content.matchAll(/^\s*(\/body\/p\[[^\]]+\]) paragraph "([^"]*)"/gm)]
        .map(match => ({ path: match[1], text: match[2] }));
      const pathOf = (text: string) => {
        const found = paragraphs.find(paragraph => paragraph.text === text);
        expect(found, outline.content).toBeDefined();
        return found!.path;
      };
      const edit = await tool('edit_office').execute({ path: 'notes.docx', output_path: 'reviewed-notes.docx', operations: [
        { action: 'set', path: pathOf('Opening line'), props: { text: 'Revised opening' } },
        { action: 'set', path: pathOf('Keep this line'), props: { text: 'Keep this line' } },
        { action: 'set', path: pathOf('Make this bold'), props: { bold: true } },
      ] }, context);
      expect(edit.isError, edit.content).toBeUndefined();
      expect(edit.content).toContain('Effective changes: 2 changed, 1 unchanged.');
      expect(edit.content).toContain(`${pathOf('Opening line')}: "Opening line" → "Revised opening"`);
      expect(edit.content).toMatch(new RegExp(`${pathOf('Make this bold').replace(/[[\]]/g, '\\$&')}: changed [^\\n]*content`));
      expect(edit.content).toContain(`Unchanged (already had the requested result): ${pathOf('Keep this line')}`);
      const formatted = await tool('office_read').execute({
        path: 'reviewed-notes.docx', mode: 'get', targets: [pathOf('Make this bold')],
      }, context);
      expect(formatted.isError, formatted.content).toBeUndefined();
      expect(formatted.content).toMatch(/run "Make this bold"[^\n]*bold=true/);

      const structural = await tool('edit_office').execute({ path: 'notes.docx', operations: [
        { action: 'add', parent: '/body', type: 'p', props: { text: 'Appended line' } },
        { action: 'set', path: pathOf('Keep this line'), props: { text: 'Changed after add' } },
      ] }, context);
      expect(structural.isError, structural.content).toBeUndefined();
      expect(structural.content).toContain('Applied 1 set, 1 add; per-path effects are not itemized');
      expect(structural.content).not.toContain('unchanged');
    });
  }, 90_000);

  it('reports PowerPoint shape text changes and never calls an unread slide root unchanged', async () => {
    await withWorkspace('pptx-effects', async ({ context, tool }) => {
      const created = await tool('create_pptx').execute({ path: 'deck.pptx', preview: false,
        slides: [{ title: 'Quarterly review' }, { title: 'Next steps' }] }, context);
      expect(created.isError, created.content).toBeUndefined();
      const edit = await tool('edit_office').execute({ path: 'deck.pptx', operations: [
        { action: 'set', path: '/slide[1]/shape[1]', props: { text: 'Quarterly review' } },
        { action: 'set', path: '/slide[2]/shape[1]', props: { text: 'Decisions' } },
        { action: 'set', path: '/slide[2]', props: { background: 'FFFFFF' } },
      ] }, context);
      expect(edit.isError, edit.content).toBeUndefined();
      expect(edit.content).toContain('Effective changes: 1 changed, 1 unchanged, 1 not observed.');
      expect(edit.content).toContain('/slide[2]/shape[1]: "Next steps" → "Decisions"');
      expect(edit.content).toContain('Unchanged (already had the requested result): /slide[1]/shape[1]');
      expect(edit.content).not.toMatch(/Unchanged[^\n]*\/slide\[2\](?!\/)/);
    });
  });
});

describe.skipIf(!platformReady)('Direct office_read get returns compact complete facts', () => {
  it('keeps every workbook address, value and sheet property while programs still receive the JSON tree', async () => {
    await withWorkspace('xlsx-compact', async ({ workspace, context, tool }) => {
      const rows = [['Name', 'Phrase', 'Total'], ['Lin', 'red | cherry', 3], ['', 'blue sky', 4], ['Sum', '', '=C2+C3']];
      const created = await tool('create_xlsx').execute({ path: 'sheet.xlsx', preview: false,
        sheets: [{ name: 'Sheet1', rows }] }, context);
      expect(created.isError, created.content).toBeUndefined();
      const direct = await tool('office_read').execute({ path: 'sheet.xlsx', mode: 'get', targets: ['/Sheet1'] }, context);
      expect(direct.isError, direct.content).toBeUndefined();
      expect(() => JSON.parse(direct.content)).toThrow();
      expect(direct.content).toMatch(/^\/Sheet1 sheet/m);
      expect(direct.content).toContain('A2=Lin');
      // A value containing the cell separator stays one quoted cell.
      expect(direct.content).toContain('B2="red | cherry"');
      expect(direct.content).toContain('B3=blue sky');
      expect(direct.content).not.toMatch(/A3=/);
      expect(direct.content).toMatch(/C4=7? ?\{[^}]*formula=C2\+C3/);

      const program = await runProgramWithTools([tool('office_read')], `
        const result = await tools.office_read({ path: ${JSON.stringify(path.join(workspace, 'sheet.xlsx'))}, mode: 'get', targets: ['/Sheet1'] });
        if (!result.ok) throw Error(result.content);
        const tree = JSON.parse(result.content);
        json(tree.results[0].data.results[0].children.flatMap(row => row.children.map(cell => cell.path + '=' + cell.text)));
      `, workspace, 'office-xlsx-compact-fixture');
      expect(program.isError, program.content).not.toBe(true);
      expect(program.content).toContain('/Sheet1/B2=red | cherry');
      expect(program.content).toContain('/Sheet1/B3=blue sky');
    });
  });

  it('marks omitted children for a metadata-only sheet and keeps explicit ranges complete', async () => {
    await withWorkspace('xlsx-metadata', async ({ context, tool }) => {
      const created = await tool('create_xlsx').execute({ path: 'report.xlsx', preview: false,
        sheets: [{ name: 'Q1', rows: [['outside', 'selected'], ['skip', 'second']] }] }, context);
      expect(created.isError, created.content).toBeUndefined();
      const slim = await tool('office_read').execute({ path: 'report.xlsx', mode: 'get', metadata_only: true,
        targets: ['/Q1/B1', '/Q1', '/Q1/B1:B2'] }, context);
      expect(slim.isError, slim.content).toBeUndefined();
      expect(slim.content).not.toMatch(/outside|skip/);
      expect(slim.content).toMatch(/^\/Q1 sheet[^\n]*\(2 children not shown\)/m);
      expect(slim.content).toMatch(/B1=selected/);
      expect(slim.content).toMatch(/B1=selected \| B2=second/);
    });
  });

  it('keeps Word paragraph paths and run formatting needed for a follow-up edit', async () => {
    await withWorkspace('docx-compact', async ({ context, tool }) => {
      const created = await tool('create_docx').execute({ path: 'memo.docx', preview: false,
        paragraphs: [{ text: 'Budget memo', bold: true }, { text: 'Second paragraph' }] }, context);
      expect(created.isError, created.content).toBeUndefined();
      const direct = await tool('office_read').execute({ path: 'memo.docx', mode: 'get', targets: ['/body/p[1]'] }, context);
      expect(direct.isError, direct.content).toBeUndefined();
      expect(direct.content).toMatch(/^\/body\/p\[[^\]]+\] paragraph "Budget memo"/m);
      expect(direct.content).toMatch(/^ {2}\/body\/p\[[^\]]+\]\/r\[1\] run "Budget memo"[^\n]*bold=true/m);
    });
  });
});
