import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { projectToolInput } from '../../../../bin/tool-input-compat.cjs';
import { toToolDefinition } from '../../../../src/core-agent/src/tools/base';
import * as engine from '../../../../src/main/features/office/office_engine';
import { createCustomOpenAICompatibleProvider } from '../../../../src/main/model/core-agent/external-providers';
import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';
import { createLocalTools } from '../../../../src/main/model/core-agent/local-tools';
import { markProgrammaticToolCallState } from '#core-agent';
import { runProgramWithTools } from '../../../helpers/programmatic-tools';
import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

// Read the generated package directly so the tool's own view of the deck is
// independent from verification. Follow presentation and notes relationships.
function readSlides(file: string) {
  const zip = new AdmZip(file);
  const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    isArray: name => ['Relationship', 'p:sldId', 'p:sp', 'a:p', 'a:r'].includes(name),
  });
  const parsePart = (part: string) => parser.parse(zip.readAsText(part));
  const relationships = (part: string): Array<{ '@_Id': string; '@_Target': string; '@_Type': string }> => {
    const file = path.posix.join(path.posix.dirname(part), '_rels', path.posix.basename(part) + '.rels');
    return parsePart(file).Relationships?.Relationship ?? [];
  };
  const resolve = (part: string, relative: string) => relative.startsWith('/')
    ? relative.slice(1) : path.posix.join(path.posix.dirname(part), relative);
  const textFromShapes = (shapes: Array<Record<string, any>>): string[] => shapes.flatMap(shape =>
    (shape['p:txBody']?.['a:p'] ?? []).map((paragraph: Record<string, any>) =>
      (paragraph['a:r'] ?? []).map((run: Record<string, string>) => run['a:t']).join('').trim(),
    ).filter(Boolean),
  );
  const presentation = 'ppt/presentation.xml';
  return (parsePart(presentation)['p:presentation']['p:sldIdLst']['p:sldId'] as Array<Record<string, string>>)
    .map(ref => {
      const slide = relationships(presentation).find(row => row['@_Id'] === ref['@_r:id']);
      expect(slide).toBeDefined();
      const part = resolve(presentation, slide!['@_Target']);
      const shapes = parsePart(part)['p:sld']['p:cSld']['p:spTree']['p:sp'] ?? [];
      const note = relationships(part).find(row => row['@_Type'].endsWith('/notesSlide'));
      const notes = note ? parsePart(resolve(part, note['@_Target']))['p:notes']['p:cSld']['p:spTree']['p:sp'] ?? [] : [];
      return { lines: textFromShapes(shapes), notes: textFromShapes(notes) };
    });
}

type Protocol = 'chat' | 'responses';

function toolCallWire(protocol: Protocol, input: Record<string, unknown>): Response {
  const args = JSON.stringify(input);
  const item = { type: 'function_call', id: 'fc_doc', call_id: 'call_doc', name: 'create_docx', arguments: args, status: 'completed' };
  const response = { id: 'resp_fixture', status: 'completed', model: 'fixture', output: [item], usage: { input_tokens: 3, output_tokens: 2 } };
  const chunks = protocol === 'responses' ? [
    { type: 'response.created', response: { ...response, output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: args },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ] : [
    { delta: { role: 'assistant', tool_calls: [{ index: 0, id: item.call_id, type: 'function',
      function: { name: item.name, arguments: args } }] }, finish_reason: null },
    { delta: {}, finish_reason: 'tool_calls' },
  ].map(choice => ({ id: 'fixture', model: 'fixture', choices: [{ index: 0, ...choice }] }));
  return new Response(chunks.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    + (protocol === 'chat' ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } });
}

function creationReceipt(result: { content: string }) {
  const receipt = /<office-creation>(.+)<\/office-creation>/.exec(result.content)?.[1];
  expect(receipt).toBeDefined();
  return JSON.parse(receipt!);
}

afterEach(() => vi.restoreAllMocks());

// Real provider adapters and OfficeCLI, with synthetic responses at the HTTP boundary.
describe.skipIf(!['darwin', 'win32'].includes(process.platform))('Word creation over a custom model protocol', () => {
  it.each(['chat', 'responses'] as const)('%s reports malformed input and recovers a native rejection once', async protocol => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-word-protocol-'));
    const target = path.join(workspace, 'report.docx');
    const written: string[] = [];
    const native = engine.runOfficeCli;
    const commands = vi.spyOn(engine, 'runOfficeCli').mockImplementation(async (args, opts) => {
      const output = await native(args, opts);
      expect(output.stderr, `OfficeCLI ${args[0]} stderr`).toBe('');
      return output;
    });
    try {
      const provider = await createCustomOpenAICompatibleProvider({ apiKey: 'synthetic', baseUrl: 'https://office-fixture.invalid/v1',
        modelId: 'fixture', protocol: protocol === 'responses' ? 'responses' : undefined, contextWindow: 128_000, maxTokens: 2048 });
      const fetch = vi.spyOn(globalThis, 'fetch');
      const input = { path: 'report.docx', locale: 'en-US', preview: false, paragraphs: [{ text: 'Report body.' }] };
      const stateDir = path.join(workspace, 'creation-state');
      async function run(args: Record<string, unknown>) {
        const tool = createOfficeTools({ userId: 'office-protocol-fixture', extraRoots: [workspace], creationStateDir: stateDir,
          onFileWritten: file => { written.push(file); } }).find(tool => tool.name === 'create_docx');
        if (!tool) throw new Error('Word creation tool unavailable');
        fetch.mockImplementation(async (url, init) => {
          expect(new URL(String(url)).hostname).toBe('office-fixture.invalid');
          const { tools } = JSON.parse(String(init?.body));
          const definition = protocol === 'responses' ? tools[0] : tools[0].function;
          expect(definition.parameters.required).toEqual(['path']);
          return toolCallWire(protocol, args);
        });
        const response = await provider.complete({ model: 'fixture', maxTokens: 512, tools: [toToolDefinition(tool)],
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Create the Word report.' }] }] });
        const call = response.content.find(block => block.type === 'tool_use');
        expect(call?.name).toBe('create_docx');
        if (!call) throw new Error('Expected a Word creation call');
        const { input: projected } = projectToolInput(call.input, Object.keys(tool.inputSchema.properties!));
        return tool.execute(projected, { workingDir: workspace, state: {} });
      }

      const invalid = await run({ ...input, paragraphs: [...input.paragraphs, { style: 'Heading2' }] });
      expect(invalid.isError).toBe(true);
      expect(JSON.parse(invalid.content)).toMatchObject({ code: 'E_BAD_INPUT', issues: [{ field: 'paragraphs[1].text' }] });
      expect(commands).not.toHaveBeenCalled();
      expect(fs.readdirSync(workspace)).toEqual([]);

      const failed = await run({ ...input, paragraphs: [{ text: 'Report body.', size: 'not-a-size' }] });
      expect(failed.isError).toBe(true);
      const failure = creationReceipt(failed);
      expect(failure).toMatchObject({ attempt: 1, publication: 'not_published', retry_available: true });
      expect(fs.existsSync(target)).toBe(false);
      const beforeRetry = commands.mock.calls.length;
      const missing = await run({ ...input, retry_of: null });
      expect(missing.isError).toBe(true);
      expect(creationReceipt(missing)).toEqual(failure);
      expect(commands).toHaveBeenCalledTimes(beforeRetry);

      const corrected = await run({ ...input, retry_of: failure.operation_id });
      const retryCode = corrected.content.match(/^E_[A-Z_]+(?=:)/)?.[0] ?? 'no error code';
      const retryCommands = commands.mock.calls.slice(beforeRetry).map(([args]) => args[0]);
      expect(corrected.isError, `Word correction: ${retryCode}; commands: ${retryCommands.join(', ')}`).toBeUndefined();
      expect(creationReceipt(corrected)).toMatchObject({ attempt: 2, publication: 'published', retry_available: false });
      const saved = fs.readFileSync(target);
      expect(new AdmZip(saved).readAsText('word/document.xml')).toMatch(/<w:t[^>]*>Report body\.<\/w:t>/);
      const afterRetry = commands.mock.calls.length;
      expect((await run({ ...input, retry_of: failure.operation_id })).isError).toBe(true);
      expect(commands).toHaveBeenCalledTimes(afterRetry);
      expect(fs.readFileSync(target)).toEqual(saved);
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(written).toEqual([target]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  });
});

describe.skipIf(!['darwin', 'win32'].includes(process.platform))('Office program artifact delivery', () => {
  it('delivers a new deck with native notes on the requested slide only', async () => {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-ppt-speaker-notes-')));
    const written = new Set<string>();
    const published: string[] = [];
    const context = { workingDir: workspace, state: {} };
    const title = 'Lantern walk briefing';
    const lastEntry = 'Last entry 20:40';
    const exitInstructions = 'Last entry instructions';
    const note = 'Keep the rear walkway clear and direct exiting guests to the south lane.';
    try {
      const opts = { userId: 'ppt-speaker-notes-fixture', extraRoots: [workspace],
        creationStateDir: path.join(workspace, 'creation-state'),
        hasProducedPath: (file: string) => written.has(file),
        onFileWritten: (file: string) => { written.add(file); },
      };
      const [create, edit, read] = ['create_pptx', 'edit_office', 'office_read'].map(name => {
        const tool = createOfficeTools(opts).find(candidate => candidate.name === name);
        if (!tool) throw new Error(`missing ${name}`);
        return tool;
      });
      const publish = createLocalTools({ ...opts, onOutputsPublished: paths => {
        published.push(...paths);
        return paths;
      } }).find(tool => tool.name === 'publish_outputs')!;

      const artifact = 'lantern-brief.pptx';
      const target = path.join(workspace, artifact);
      const createResult = await create.execute({ path: artifact, preview: false,
        slides: [{ title }, { title: exitInstructions }, { title: lastEntry }, { title: 'Close 21:10' }],
      }, context);
      expect(createResult.isError, createResult.content).toBeUndefined();
      const original = readSlides(target);
      expect(original.map(slide => slide.lines)).toEqual([[title], [exitInstructions], [lastEntry], ['Close 21:10']]);
      expect(original.map(slide => slide.notes)).toEqual([[], [], [], []]);

      const editResult = await edit.execute({ path: artifact, preview: false,
        operations: [{ action: 'add', parent: '/slide[3]', type: 'notes', props: { text: note } }],
      }, context);
      expect(editResult.isError, editResult.content).toBeUndefined();
      const reread = await read.execute({ path: artifact, mode: 'get', targets: ['/slide[3]', '/slide[3]/notes'] }, context);
      expect(reread.isError, reread.content).toBeUndefined();
      expect(reread.content).toContain(lastEntry);
      expect(reread.content).not.toContain(exitInstructions);
      expect(reread.content).toContain(note);
      expect(published).toEqual([]);

      const finalBytes = fs.readFileSync(target);
      const receipt = await publish.execute({ paths: [artifact] }, context);
      expect(receipt.isError, receipt.content).toBeUndefined();
      expect(JSON.parse(receipt.content)).toMatchObject({ published: 1, outputs: [{ path: target }] });
      expect(published).toEqual([target]);
      expect(fs.readFileSync(target)).toEqual(finalBytes);
      const delivered = readSlides(published[0]);
      expect(delivered.map(slide => slide.lines)).toEqual(original.map(slide => slide.lines));
      expect(delivered.map(slide => slide.notes)).toEqual([[], [], [note], []]);
      expect([...written]).toEqual([target]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('keeps explicit cells and ranges intact next to XLSX metadata_only sheets', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'office-metadata-'));
    try {
      const tools = createOfficeTools({ userId: 'office-metadata-fixture', extraRoots: [workspace],
        creationStateDir: path.join(workspace, 'creation-state') });
      const context = { workingDir: workspace, state: {} };
      const file = path.join(workspace, 'report.xlsx');
      const created = await tools.find(t => t.name === 'create_xlsx')!.execute({
        path: file, preview: false, sheets: [{ name: 'Q1', rows: [['outside', 'selected'], ['skip', 'second']] }],
      }, context);
      expect(created.isError, created.content).toBeUndefined();
      const before = fs.readFileSync(file);
      const read = tools.find(t => t.name === 'office_read')!;
      const input = { path: file, mode: 'get', targets: ['/Q1/B1', '/Q1', '/Q1/B1:B2'] };
      // Compare the JSON trees a program receives; direct compact output is
      // covered in office-read-edit_e2e_effects.test.ts.
      const programContext = { ...context, state: markProgrammaticToolCallState({}) };
      const full = await read.execute(input, programContext);
      const slim = await read.execute({ ...input, metadata_only: true }, programContext);
      expect(full.content).toContain('outside');
      expect(slim.content).not.toMatch(/outside|skip/);
      expect(slim.content).toContain('selected');
      expect(slim.content).toContain('second');
      const expected = JSON.parse(full.content);
      const sheet = expected.results[1].data.results[0];
      expect(sheet.children.length).toBeGreaterThan(0);
      sheet.children = [];
      expect(JSON.parse(slim.content)).toEqual(expected);
      expect(fs.readFileSync(file)).toEqual(before);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  });

  it.each(['default', 'explicit'])('limits %s text reads to addressed cells across worksheets', async (mode) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'office-text-'));
    try {
      const tools = createOfficeTools({ userId: 'office-text-fixture', extraRoots: [workspace],
        creationStateDir: path.join(workspace, 'creation-state') });
      const context = { workingDir: workspace, state: {} };
      const file = path.join(workspace, 'report.xlsx');
      const created = await tools.find(t => t.name === 'create_xlsx')!.execute({ path: file, preview: false,
        sheets: [{ name: 'Q1', rows: [['outside', 'first'], ['skip', 'second']] },
          { name: 'Sales data', rows: [['third', 'adjacent']] }],
      }, context);
      expect(created.isError, created.content).toBeUndefined();
      const before = fs.readFileSync(file);
      const read = tools.find(t => t.name === 'office_read')!;
      const targets = ['/Sales data/A1', '/Q1/B1:B2'];
      const full = await read.execute({ path: file }, context);
      expect(full.content).toContain('outside');
      expect(full.content).toContain('adjacent');
      const input = mode === 'default' ? { targets } : { mode: 'text', targets };
      const result = await read.execute({ path: file, ...input }, context);
      expect(result.isError, result.content).toBeUndefined();
      expect(result.content).toMatch(/A1=third[\s\S]*B1=first[\s\S]*B2=second/);
      expect(result.content).not.toMatch(/outside|skip|adjacent/);
      expect(fs.readFileSync(file)).toEqual(before);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  });

  it('returns the real workbook identity without implicitly selecting it for publication', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-office-program-'));
    const written: string[] = [];
    const published: string[][] = [];
    try {
      const opts = { userId: 'office-program-fixture', extraRoots: [workspace],
        creationStateDir: path.join(workspace, 'creation-state'),
        onFileWritten: (file: string) => { written.push(file); },
      };
      const create = createOfficeTools(opts).find(tool => tool.name === 'create_xlsx')!;
      const publish = createLocalTools({ ...opts, onOutputsPublished: paths => {
        published.push([...paths]); return paths;
      } }).find(tool => tool.name === 'publish_outputs')!;
      const result = await runProgramWithTools([create, publish], `
        const workbook = await tools.create_xlsx({ path: 'reports/weekly.xlsx', preview: false,
          sheets: [{ name: 'Report', rows: [['Revenue', 42]] }] });
        if (!workbook.ok || workbook.artifacts.length !== 1) throw Error(workbook.content);
        json(workbook.artifacts[0]);
      `, workspace, opts.userId);
      expect(result.isError, result.content).not.toBe(true);
      const final = path.join(workspace, 'reports/weekly.xlsx');
      const bytes = fs.readFileSync(final);
      expect(new AdmZip(bytes).readAsText('xl/worksheets/sheet1.xml')).toContain('42');
      expect(result.content).toContain(JSON.stringify({ path: 'reports/weekly.xlsx', operation: 'create', exists: true,
        bytes: bytes.length, hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex') }));
      expect(written).toEqual([final]);
      expect(published).toEqual([]);
      const selected = await runProgramWithTools([publish], `
        const selected = await tools.publish_outputs({ paths: ['reports/weekly.xlsx'] });
        if (!selected.ok) throw Error(selected.content);
      `, workspace, opts.userId);
      expect(selected.isError, selected.content).not.toBe(true);
      expect(published).toEqual([[final]]);
      expect(fs.readFileSync(final)).toEqual(bytes);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  });
});
