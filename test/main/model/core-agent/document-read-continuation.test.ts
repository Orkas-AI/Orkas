import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CompletionParams, Message, ToolContext } from '../../../../src/core-agent/src/index';
import { makeMinimalDocx } from '../../../fixtures/make-minimal-docx';
import { makeMinimalXlsx, makeMinimalPptx } from '../../../fixtures/make-minimal-office';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

function requestText(messages: Message[]): string {
  return messages.flatMap(message => typeof message.content === 'string' ? [message.content]
    : message.content.flatMap(block => block.type === 'text' ? [block.text]
      : block.type === 'tool_result' ? [block.content] : [])).join('\n');
}

const endMarker = 'LAST SECTION ORANGE ZEBRA';
const firstEnd = 3_200;
const modes = ['ordinary', 'checkpoint_without_range', 'checkpoint_with_range'] as const;
const formats = ['pdf', 'docx', 'xlsx', 'pptx', 'txt'] as const;

it.each(formats.flatMap(format => modes.map(mode => ({ format, mode }))))(
  'resumes a paginated document from the exact previously returned boundary for $format with $mode',
  async ({ format, mode }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-document-continuation-'));
    const priorRoot = process.env.ORKAS_WORKSPACE_ROOT;
    process.env.ORKAS_WORKSPACE_ROOT = root;
    vi.resetModules();
    try {
      const uid = 'document-continuation-fixture';
      const { activateUser } = await import('../../../../src/main/features/users');
      const { setWorkspacePath } = await import('../../../../src/main/features/user_workspace');
      const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
      const { AgentRunner, ProviderRegistry, createConfig, defineTool } = await import('../../../../src/core-agent/src/index');
      const { CONTEXT_COMPACTION_SYSTEM_PROMPT } = await import('../../../../src/core-agent/src/agent/runner');
      const { capToolResult } = await import('../../../../src/main/util/tool-result-cap');
      const workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      activateUser(uid);
      expect(setWorkspacePath(uid, workspace).ok).toBe(true);
      const filename = `source.${format}`;
      const source = path.join(workspace, filename);
      const paragraphs = Array.from({ length: 80 }, (_, i) =>
        `Section ${i + 1}. The indexed sample content describes an observation for the verification fixture.`);
      paragraphs.push(endMarker);
      if (format === 'pdf') {
        const { PDFDocument } = await import('pdf-lib');
        const pdf = await PDFDocument.create();
        for (let i = 0; i < paragraphs.length; i += 8) {
          pdf.addPage().drawText(paragraphs.slice(i, i + 8).join('\n'), { x: 30, y: 760, size: 9, lineHeight: 16 });
        }
        fs.writeFileSync(source, await pdf.save());
      } else if (format === 'docx') {
        fs.writeFileSync(source, makeMinimalDocx({ paragraphs }));
      } else if (format === 'xlsx') {
        fs.writeFileSync(source, makeMinimalXlsx({ rows: paragraphs.map(text => [text]) }));
      } else if (format === 'pptx') {
        fs.writeFileSync(source, makeMinimalPptx({ slides: paragraphs.map(text => [text]) }));
      } else {
        fs.writeFileSync(source, paragraphs.join('\n'));
      }
      const bytes = fs.readFileSync(source);
      const tool = createFileTools({ userId: uid }).find(tool => tool.name === 'read_files')!;
      type Read = Awaited<ReturnType<typeof tool.execute>>;
      const reads: Read[] = [];
      const requests: Message[][] = [];
      let summaryInput = '';
      let chosenStart: number | undefined;
      let summaries = 0;
      const provider: any = {
        id: 'fixture', name: 'Fixture', validateAuth: async () => true,
        complete: async () => { throw new Error('Unexpected non-stream call'); },
        async *stream(params: CompletionParams) {
          if (params.systemPrompt === CONTEXT_COMPACTION_SYSTEM_PROMPT) {
            summaries++;
            summaryInput = requestText(params.messages);
            const cursor = /next_range="char:(\d+)-(\d+)"/.exec(summaryInput)?.[0];
            const summary = 'The source review is in progress. More of the source remains to be read.'
              + (mode === 'checkpoint_with_range' && cursor ? ` Continue ${filename} using ${cursor}.` : '');
            yield { type: 'message_end', stopReason: 'end_turn', model: 'fixture',
              content: [{ type: 'text', text: summary }],
              usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } };
            return;
          }
          requests.push(structuredClone(params.messages));
          const round = requests.length;
          if (round === 4) {
            yield { type: 'message_end', stopReason: 'end_turn', model: 'fixture',
              content: [{ type: 'text', text: 'Fixture finished.' }],
              usage: { inputTokens: 500, outputTokens: 10, totalTokens: 510 } };
            return;
          }
          let name = 'read_files';
          let input: object = { paths: [{ path: filename, range: { unit: 'char', start: 0, end: firstEnd } }] };
          if (round === 2) {
            name = 'fixture_marker';
            input = {};
          }
          if (round === 3) {
            // The reader can continue only from a range actually present in this request.
            const currentContext = requestText(params.messages);
            const cursor = /"next_range":"char:(\d+)-(\d+)"/.exec(currentContext)
              ?? /next_range="char:(\d+)-(\d+)"/.exec(currentContext);
            chosenStart = cursor ? Number(cursor[1]) : 0;
            if (cursor) input = { paths: [{ path: filename,
              range: { unit: 'char', start: chosenStart, end: Number(cursor[2]) } }] };
          }
          const inputTokens = round === 2 && mode !== 'ordinary' ? 22_500 : 500;
          yield { type: 'message_end', stopReason: 'tool_use', model: 'fixture',
            content: [{ type: 'tool_use', id: `fixture-${round}`, name, input }],
            usage: { inputTokens, outputTokens: 40, totalTokens: inputTokens + 40 } };
        },
      };
      const providers = new ProviderRegistry();
      providers.registerFactory('fixture', () => provider);
      const runner = new AgentRunner({ providers, config: createConfig({
        agent: { defaultProvider: 'fixture', defaultModel: 'fixture', maxToolLoops: 8 },
        evolution: { enabled: false },
        models: { catalog: { fixture: {
          provider: 'fixture', model: 'fixture', contextWindow: 32_000, maxOutputTokens: 4_096,
        } } },
      }), tools: [
        { ...tool, async execute(input: any, ctx: ToolContext) {
          const result = await tool.execute(input, ctx);
          reads.push(result);
          return result;
        } },
        defineTool({ name: 'fixture_marker', description: 'Return a fixture marker.',
          inputSchema: { type: 'object', properties: {} },
          async execute() { return { content: 'Checkpoint pressure control.' }; } }),
      ], transformToolResult: (name, result, ctx) => capToolResult(name, result, ctx, {
        maxInlineTokens: 10_000, toolResultsDir: path.join(root, 'results'),
      }) });
      const phases: string[] = [];
      for await (const event of runner.runStream({
        message: `Read ${filename} in sections and summarize the full document.`, workingDir: workspace,
      })) {
        if (event.type === 'context_status') phases.push(event.phase);
      }
      expect(reads).toHaveLength(2);
      expect(reads.every(read => !read.isError)).toBe(true);
      const first = reads[0].observations?.fileReads?.[0];
      const second = reads[1].observations?.fileReads?.[0];
      const expectedCursor = new RegExp(`next_range="char:${firstEnd}-\\d+"`);
      expect(first?.charRange).toEqual([0, firstEnd]);
      expect(reads[0].content).toMatch(expectedCursor);
      expect(reads[0].content).not.toContain(endMarker);
      expect(requests).toHaveLength(4);
      expect(summaries).toBe(mode === 'ordinary' ? 0 : 1);
      if (mode !== 'ordinary') {
        expect(phases).toContain('active_process_compaction_done');
        expect(summaryInput).toMatch(expectedCursor);
        expect(requests[2].flatMap(message => typeof message.content === 'string' ? [] : message.content)
          .some(block => block.type === 'tool_result' && block.toolUseId === 'fixture-1')).toBe(false);
      }
      const projected = requestText(requests[2]);
      const hostProgress = /"next_range":"char:3200-(\d+)"/.exec(projected);
      if (mode === 'ordinary') expect(hostProgress).toBeNull();
      else expect(hostProgress, 'An archived partial read must retain its exact cursor outside the summary').not.toBeNull();
      expect(chosenStart).toBe(firstEnd);
      expect(second?.charRange?.[0]).toBe(firstEnd);
      expect(second?.charRange?.[1]).toBeGreaterThan(firstEnd);
      expect(reads[1].content).toContain(endMarker);
      expect(requestText(requests[3])).not.toContain('"next_range":"char:3200-');
      expect(fs.readFileSync(source)).toEqual(bytes);
    } finally {
      if (priorRoot === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
      else process.env.ORKAS_WORKSPACE_ROOT = priorRoot;
      // File readers and the Windows indexer can release handles after the read resolves.
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  },
);
