import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentRunner, createConfig, createToolImageAdmission, ProviderRegistry, Session, toToolDefinition, type AgentTool, type ToolContext } from '#core-agent';
import {
  estimateToolResultTokens,
  capToolResult,
  capToolResultWithRetry,
  persistToolResult,
  toolResultRefForPath,
  wrapToolWithCap,
} from '../../../../src/main/util/tool-result-cap';
import {
  TOOL_RESULT_ROUND_MAX_TOKENS,
  TOOL_RESULT_REF_SCHEMA_PATTERN,
  TOOL_RESULT_SEARCH_MAX_TOKENS,
  createToolResultTools,
  resolveToolResultRef,
} from '../../../../src/main/model/core-agent/tool-result-tools';
import { TOOL_RESULT_QUERY_MAX_INPUT_BYTES } from '../../../../src/main/util/tool-result-data';

function getTool(tools: AgentTool[], name: string): AgentTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

function queryRows(content: string): Array<{ group?: Record<string, unknown>; value: number | null }> {
  const match = /<tool-result-query\b[^>]*>\n([^\n]*)\n<\/tool-result-query>/.exec(content);
  if (!match) throw new Error(`missing query payload: ${content}`);
  return JSON.parse(match[1]);
}

describe('persisted tool-result retrieval', () => {
  let dir: string;
  let materializeDir: string;
  let ref: string;
  let tools: AgentTool[];
  let ctx: ToolContext;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-result-tools-'));
    materializeDir = path.join(dir, 'analysis-inputs');
    const content = [
      'alpha preface',
      'needle first important observation',
      'x'.repeat(12_000),
      'needle second important observation',
      'omega ending',
    ].join('\n');
    ref = toolResultRefForPath(persistToolResult(dir, 'web_fetch', content));
    tools = createToolResultTools({
      toolResultsDir: dir,
      materializeDir,
      isProgrammaticToolCallContext: () => false,
    });
    ctx = {
      state: {
        toolResultReadLedger: {
          epoch: 0,
          remainingTokens: TOOL_RESULT_ROUND_MAX_TOKENS,
          readKeys: new Set<string>(),
        },
      },
    };
    ctx.state.toolResultInlineLedger = ctx.state.toolResultReadLedger;
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('defers an oversized image result on its original call and retrieves one exact image without rerunning the producer', async () => {
    const images = ['0000177000001770', '0000040000000400'].map(dimensions => ({
      data: Buffer.from(`89504e470d0a1a0a0000000d49484452${dimensions}0806000000`, 'hex').toString('base64'),
      mediaType: 'image/png',
    }));
    let executions = 0;
    let requests = 0;
    let deferredRef = '';
    const producer: AgentTool = {
      name: 'make_preview', description: 'Produce two fixture images.', inputSchema: { type: 'object', properties: {} },
      async execute() { executions++; return { content: 'The preview was produced.', images, imageRetention: 'active_turn' }; },
    };
    const budget = { model: 'fixture', key: 'fixture', contextWindow: 32_000, maxOutputTokens: 24_000 };
    const provider = {
      id: 'fixture', name: 'fixture', contextBudget: () => ({ ...budget, imagePolicy: 'openai-auto-original' as const }),
      validateAuth: async () => true,
      complete: async () => { throw new Error('unexpected complete'); },
      async *stream(params: import('#core-agent').CompletionParams) {
        const usage = { inputTokens: 1_200, outputTokens: 10, totalTokens: 1_210 };
        const step = requests++;
        if (step === 0) {
          yield { type: 'message_end', stopReason: 'tool_use', model: 'fixture', usage,
            content: [{ type: 'tool_use', id: 'produce', name: producer.name, input: {} }] } as const;
          return;
        }
        const blocks = params.messages.flatMap(msg => msg.content);
        const receipt = blocks.find(b => b.type === 'tool_result' && b.toolUseId === 'produce');
        if (receipt?.type !== 'tool_result') throw new Error('missing original tool result');
        expect(receipt.content).toContain('The preview was produced.');
        expect(receipt.images ?? []).toEqual([]);
        deferredRef = /ref="(image_result\.[a-f0-9]+)"/.exec(receipt.content)?.[1] ?? '';
        expect(deferredRef).toMatch(/^image_result\.[a-f0-9]{64}$/);
        if (step === 1) {
          yield { type: 'message_end', stopReason: 'tool_use', model: 'fixture', usage,
            content: [{ type: 'tool_use', id: 'retrieve', name: 'tool_result', input: {
              action: 'read_image', requests: [{ ref: deferredRef, image_index: 2 }],
            } }] } as const;
          return;
        }
        const reread = blocks.find(b => b.type === 'tool_result' && b.toolUseId === 'retrieve');
        expect(reread?.type === 'tool_result' && reread.content).toBe(`Image 2 of 2 from ${deferredRef}.`);
        const imageBlocks = blocks.flatMap(b => b.type === 'tool_result' ? b.images ?? [] : b.type === 'image' ? [b] : []);
        expect(imageBlocks).toEqual([{ type: 'image', ...images[1] }]);
        yield { type: 'message_end', stopReason: 'end_turn', model: 'fixture', usage,
          content: [{ type: 'text', text: 'Reviewed the requested frame.' }] } as const;
      },
    };
    const providers = new ProviderRegistry();
    providers.registerFactory('fixture', () => provider as import('#core-agent').LLMProvider);
    const runner = new AgentRunner({ providers, tools: [producer, ...tools], config: createConfig({
      agent: { defaultProvider: 'fixture', defaultModel: 'fixture', systemPrompt: 'Inspect the preview.', maxToolLoops: 4, maxRetries: 0 },
      evolution: { enabled: false },
      models: { catalog: { fixture: { provider: 'fixture', ...budget } } },
    }), transformToolResult: (name, result, toolCtx) => capToolResultWithRetry(name, result, toolCtx, {
      toolResultsDir: dir, maxInlineTokens: 10_000,
    }) });

    const final = await runner.run({ message: 'Review the second frame.' });
    expect(final.meta.error?.message).toBeUndefined();
    expect(final.text).toBe('Reviewed the requested frame.');
    expect(requests).toBe(3);
    expect(executions).toBe(1);
    const foreign = createToolResultTools({ toolResultsDir: path.join(dir, 'foreign'), materializeDir,
      isProgrammaticToolCallContext: () => false })[0];
    const foreignRead = await foreign.execute({ action: 'read_image', requests: [{ ref: deferredRef, image_index: 1 }] }, ctx);
    expect(foreignRead.content).toContain('E_RESULT_REF_MISSING');
    expect(foreignRead.images).toBeUndefined();

    const ledger = { initialTokens: 1228, remainingTokens: 1228,
      toolImageAdmission: createToolImageAdmission([{ remainingTokens: 1228, policy: 'openai-auto-original' }]) };
    const constrained = { state: { toolResultInlineLedger: ledger } };
    const retrieval = { action: 'read_image', requests: [{ ref: deferredRef, image_index: 2 }] };
    const oversizedSingle = { action: 'read_image', requests: [{ ref: deferredRef, image_index: 1 }] };
    const knownOriginal = { state: { toolResultInlineLedger: {
      toolImageAdmission: createToolImageAdmission([{ remainingTokens: 60_000, policy: 'openai-auto-original' }]),
    } } };
    const hardLimit = await getTool(tools, 'tool_result').execute(oversizedSingle, knownOriginal);
    expect(hardLimit.content).toContain('E_RESULT_IMAGE_CAPACITY');
    expect(hardLimit.images).toBeUndefined();
    const refused = await getTool(tools, 'tool_result').execute(retrieval, constrained);
    expect(refused.content).toContain('E_RESULT_IMAGE_CAPACITY');
    expect(refused.images).toBeUndefined();
    const storedFiles = await fs.promises.readdir(dir);
    const completedRead = await getTool(tools, 'tool_result').execute(retrieval, ctx);
    const refusedAtCommit = await capToolResultWithRetry('tool_result', completedRead, constrained, {
      toolResultsDir: dir, maxInlineTokens: 10_000,
    });
    expect(refusedAtCommit.content).toContain('E_RESULT_IMAGE_CAPACITY');
    expect(refusedAtCommit.images).toBeUndefined();
    expect(await fs.promises.readdir(dir)).toEqual(storedFiles);
  });

  it('restores the exact deferred image before issuing its receipt again', async () => {
    const result = { content: '', images: [{ data: 'YQ==', mediaType: 'image/png' }] };
    const limited = { state: { toolResultInlineLedger: { remainingTokens: 0, toolImageAdmission: () => undefined } } };
    const options = { toolResultsDir: dir, maxInlineTokens: 1000 };
    const first = await capToolResultWithRetry('make_preview', result, limited, options);
    const imageRef = first.content.match(/ref="(image_result\.[a-f0-9]{64})"/)?.[1];
    expect(imageRef).toBeTruthy();
    await fs.promises.truncate(path.join(dir, imageRef + '.images.json'), 0);
    const repeated = await capToolResultWithRetry('make_preview', result, limited, options);
    expect(repeated.content).toEqual(first.content);
    const read = await getTool(tools, 'tool_result').execute({
      action: 'read_image', requests: [{ ref: imageRef, image_index: 1 }],
    }, ctx);
    expect(read.images).toEqual(result.images);
  });

  it('reports known unused request fields without echoing their values', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: [{ ref, query: 'needle', cursor: 999_999, max_tokens: 256 }],
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('ignored_fields');
    expect(result.content).toContain('cursor');
    expect(result.content).toContain('max_tokens');
    expect(result.content).not.toContain('999999');
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
  });

  it('reserves retrieval budget for the ignored-field receipt on a large read', async () => {
    const largeRef = toolResultRefForPath(persistToolResult(dir, 'large-receipt', '界'.repeat(15_000)));
    const result = await getTool(tools, 'tool_result').execute({
      action: 'read', requests: [{ ref: largeRef, cursor: 0, query: 'unused-query-value' }],
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('ignored_fields');
    expect(result.content).toContain('query');
    expect(result.content).not.toContain('unused-query-value');
    expect(result.content).toContain('next_cursor');
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
  });

  it('rejects incomplete or incompatible requests after schema flattening without materializing files or marking data as retrieved', async () => {
    const tool = getTool(tools, 'tool_result');
    const before = fs.readdirSync(dir);
    for (const [action, request] of [
      ['search', { ref }], ['search', { ref, query: 'needle', operation: 'count' }],
      ['read', { ref }], ['read', { ref, cursor: 0, operation: 'count' }],
      ['query', { ref }], ['query', { ref, operation: 'count', match: 'needle' }],
      ['materialize', { ref, query: 'needle' }],
    ] as const) {
      const result = await tool.execute({ action, requests: [request] }, ctx);
      expect(result.isError, JSON.stringify({ action, request })).toBe(true);
      expect(fs.readdirSync(dir)).toEqual(before);
      expect(fs.existsSync(materializeDir)).toBe(false);
      // Error receipts may consume inline tokens, but never a successful read key.
      expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(0);
    }
  });

  it('reads beyond the retired 2K limit and finalizes without a second charge or spill', async () => {
    const source = '界'.repeat(15_000);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'fixture', source));
    const before = fs.readdirSync(dir);
    const tool = getTool(tools, 'tool_result');
    const result = await tool.execute({ action: 'read', requests: [{ ref: sourceRef, cursor: 0 }] }, ctx);
    const tokens = estimateToolResultTokens(result.content);
    expect(tokens).toBeGreaterThan(8_000);
    expect(tokens).toBeLessThanOrEqual(10_000);
    const remaining = (ctx.state.toolResultInlineLedger as { remainingTokens: number }).remainingTokens;
    expect(remaining).toBe(10_000 - tokens);
    const final = capToolResult('tool_result', result, ctx, { maxInlineTokens: 10_000, toolResultsDir: dir });
    expect(final).toBe(result);
    expect(final.persistedOutput).toBeUndefined();
    expect((ctx.state.toolResultInlineLedger as { remainingTokens: number }).remainingTokens).toBe(remaining);
    expect(fs.readdirSync(dir)).toEqual(before);
  });

  it('uses actual remaining budget for ordered batch items and preserves the original ref', async () => {
    const smallRef = toolResultRefForPath(persistToolResult(dir, 'small', 'small complete record'));
    const largeRef = toolResultRefForPath(persistToolResult(dir, 'large', '界'.repeat(15_000)));
    const result = await getTool(tools, 'tool_result').execute({ action: 'read', requests: [
      { ref: smallRef, cursor: 0 }, { ref: largeRef, cursor: 0 },
    ] }, ctx);
    expect(result.content).toContain('small complete record');
    expect(result.content).toContain(`ref="${largeRef}"`);
    expect(estimateToolResultTokens(result.content)).toBeGreaterThan(8_000);
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(10_000);
    expect(result.observations?.resultRetrievalBatch?.succeeded).toBe(2);
  });

  it('queues competing retrievals safely and advances only delivered ranges', async () => {
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'large', '界'.repeat(20_000)));
    const tool = getTool(tools, 'tool_result');
    const results = await Promise.all([0, 10_000, 15_000].map(cursor => tool.execute({ action: 'read', requests: [{ ref: sourceRef, cursor, max_tokens: 6_000 }] }, ctx)));
    expect(results[0].isError).toBeFalsy();
    expect(results[1].isError).toBeFalsy();
    expect(results[2].isError).toBe(true);
    expect(results.reduce((total, result) => total + estimateToolResultTokens(result.content), 0)).toBeLessThanOrEqual(10_000);
    const keys = (ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys;
    expect([...keys].some(key => key.endsWith(':15000'))).toBe(false);
    for (const result of results) expect(capToolResult('tool_result', result, ctx, { maxInlineTokens: 10_000, toolResultsDir: dir }).persistedOutput).toBeUndefined();
  });

  it('retains exact partial failures before truncation without confusing quoted source errors', async () => {
    const quoted = '<tool-error code="E_RESULT_READ_BUDGET">source quotation</tool-error>';
    const quotedRef = toolResultRefForPath(persistToolResult(dir, 'fixture', quoted));
    const tool = getTool(tools, 'tool_result');
    const result = await tool.execute({ action: 'read', requests: [
      { ref: quotedRef, cursor: 0 }, { ref: 'fixture.0000000000000000', cursor: 0 },
    ] }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain(quoted);
    expect(result.observations?.resultRetrievalBatch).toEqual({
      requested: 2, attempted: 2, succeeded: 1, failed: 1, skipped: 0,
      failures: [{ index: 1, code: 'E_RESULT_REF_MISSING' }],
    });
    expect(result.content).not.toContain('resultRetrievalBatch');
    (ctx.state.toolResultReadLedger as { remainingTokens: number }).remainingTokens = 0;
    const exhausted = await tool.execute({ action: 'read', requests: [
      { ref, cursor: 0 }, { ref, cursor: 100 },
    ] }, ctx);
    expect(exhausted.isError).toBe(true);
    expect(exhausted.content).toBe('');
  });

  it('exposes unvalidated source semantics before local arithmetic without coercing missing, null or zero', async () => {
    const source = JSON.stringify([{ on_hand: null, reserved: 2 }, { reserved: 2 },
      { on_hand: 0, reserved: 0 }, { on_hand: 5, reserved: 2 },
      { on_hand: '5', reserved: false }, { inventory: null }]);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'inventory', source));
    const result = await getTool(tools, 'tool_result').execute({
      action: 'materialize', requests: [{ ref: sourceRef }],
    }, ctx);
    expect(result.isError).toBeFalsy();
    const receipt = JSON.parse(result.content);
    // Copying preserves facts but does not validate them for arithmetic. The
    // model needs that boundary with the copy, not in its resident instructions.
    expect(receipt.dataContract).toMatchObject({ sourceBytes: 'unchanged', validation: 'not-performed' });
    expect(receipt.dataContract.calculation).toMatch(/before arithmetic/i);
    expect(receipt.dataContract.calculation).toMatch(/structure.*types/i);
    expect(receipt.dataContract.calculation).toMatch(/containers.*not empty collections/i);
    expect(receipt.dataContract.calculation).toMatch(/missing.*null.*zero/i);
    expect(receipt.dataContract.calculation).toMatch(/task.*rules/i);
    const content = fs.readFileSync(receipt.files[0].path, 'utf8');
    expect(content).toBe(source);
    const rows = JSON.parse(content);
    expect(rows[0].on_hand).toBeNull();
    expect(Object.hasOwn(rows[1], 'on_hand')).toBe(false);
    expect(rows[2].on_hand).toBe(0);
    expect(rows[4]).toEqual({ on_hand: '5', reserved: false });
    expect(rows[5].inventory).toBeNull();
    const excerpt = await getTool(tools, 'tool_result').execute({
      action: 'read', requests: [{ ref: sourceRef, cursor: 0 }],
    }, ctx);
    expect(excerpt.content).not.toContain('dataContract');
  });

  it('resolves only valid refs inside the active session', () => {
    expect(ref).toMatch(/^web_fetch\.[a-f0-9]{64}$/);
    expect(resolveToolResultRef(dir, ref)).toMatchObject({ ok: true });
    expect(resolveToolResultRef(dir, '../secret')).toMatchObject({ ok: false, code: 'E_RESULT_REF_INVALID' });
    expect(resolveToolResultRef(dir, 'call_abc123')).toMatchObject({
      ok: false,
      code: 'E_RESULT_REF_NOT_PERSISTED',
    });
    // The refusal carries the retention window and the remedy: a ref can
    // vanish through the 30-day cloud expiry sweep, and the model must know
    // to re-run the tool instead of retrying the ref.
    expect(resolveToolResultRef(dir, 'web_fetch.0000000000000000')).toMatchObject({
      ok: false,
      code: 'E_RESULT_REF_MISSING',
      message: expect.stringMatching(/unavailable[\s\S]*does not rerun the original tool/),
    });
  });

  it('does not resolve another session result even when its genuine ref is known', async () => {
    const otherSession = path.join(dir, 'other-session');
    const source = 'Historical audit: seven passed, two failed.';
    const historicalRef = toolResultRefForPath(persistToolResult(otherSession, 'audit', source));
    expect(resolveToolResultRef(otherSession, historicalRef)).toMatchObject({ ok: true });

    const result = await getTool(tools, 'tool_result').execute({
      action: 'read', requests: [{ ref: historicalRef, cursor: 0 }],
    }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_RESULT_REF_MISSING');
    expect(result.content).not.toContain(source);
    expect(ctx.state.toolResultReadLedger.readKeys.size).toBe(0);
    expect(fs.readFileSync(path.join(otherSession, `${historicalRef}.txt`), 'utf8')).toBe(source);
  });

  it('retrieves persisted connector output whose tool name starts with call_', async () => {
    const connectorContent = 'Figma frame title: Checkout\nReview status: needs spacing fix';
    const connectorRef = toolResultRefForPath(
      persistToolResult(dir, 'call_connector_tool', connectorContent),
    );

    expect(connectorRef).toMatch(/^call_connector_tool\.[a-f0-9]{64}$/);
    expect(resolveToolResultRef(dir, connectorRef)).toMatchObject({ ok: true });

    const search = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: [{ ref: connectorRef, query: 'Checkout spacing' }],
    }, ctx);
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('Checkout');

    ctx.state.toolResultReadLedger = {
      epoch: 1,
      remainingTokens: TOOL_RESULT_ROUND_MAX_TOKENS,
      readKeys: new Set<string>(),
    };
    const read = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: [{ ref: connectorRef, cursor: 0, max_tokens: 256 }],
    }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('Review status: needs spacing fix');
  });

  it('round-trips an oversized structured connector result through persistence and exact query', async () => {
    const campaigns = [
      ...Array.from({ length: 120 }, (_, index) => ({
        id: `invalid-ph-${index}`,
        status: 'invalid',
        region: 'PH',
        spend: 10,
        diagnostic: 'x'.repeat(160),
      })),
      ...Array.from({ length: 80 }, (_, index) => ({
        id: `invalid-sg-${index}`,
        status: 'invalid',
        region: 'SG',
        spend: 20,
        diagnostic: 'y'.repeat(160),
      })),
      ...Array.from({ length: 40 }, (_, index) => ({
        id: `active-ph-${index}`,
        status: 'active',
        region: 'PH',
        spend: 999,
        diagnostic: 'z'.repeat(160),
      })),
    ];
    const connector = wrapToolWithCap({
      name: 'call_connector_tool',
      description: 'Return a structured connector report',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        return { content: JSON.stringify({ campaigns }) };
      },
    }, {
      maxInlineTokens: 100,
      toolResultsDir: dir,
    });

    const capped = await connector.execute({}, ctx);
    expect(capped.persistedOutput?.ref).toMatch(/^call_connector_tool\.[a-f0-9]{64}$/);
    expect(capped.content).toContain('actions="query,search,read,materialize"');
    expect(capped.content).not.toContain('invalid-ph-119');

    const result = await getTool(tools, 'tool_result').execute({
      action: 'query',
      requests: [
        {
          ref: capped.persistedOutput!.ref,
          operation: 'count',
          dataset: 'campaigns',
          filters: [{ field: 'status', op: 'eq', value: 'invalid' }],
        },
        {
          ref: capped.persistedOutput!.ref,
          operation: 'sum',
          dataset: 'campaigns',
          field: 'spend',
          filters: [{ field: 'status', op: 'eq', value: 'invalid' }],
          group_by: ['region'],
        },
      ],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-query /g)).toHaveLength(2);
    expect(result.content).toContain('[{"value":200}]');
    expect(result.content).toContain('{"group":{"region":"SG"},"value":1600}');
    expect(result.content).toContain('{"group":{"region":"PH"},"value":1200}');
    expect(result.content).not.toContain('diagnostic');
  });

  it('round-trips an exploded nested-array query through the canonical tool contract', async () => {
    const structuredRef = toolResultRefForPath(persistToolResult(
      dir,
      'call_connector_tool',
      JSON.stringify({
        campaigns: [
          {
            campaign_id: 'c-1',
            metrics_list: [
              { date: '2026-08-01', expense: 2 },
              { date: '2026-08-02', expense: 3 },
            ],
          },
          {
            campaign_id: 'c-2',
            metrics_list: [{ date: '2026-08-01', expense: 7 }],
          },
        ],
      }),
    ));
    const tool = getTool(tools, 'tool_result');
    const result = await tool.execute({
      action: 'query',
      requests: [{
        ref: structuredRef,
        operation: 'sum',
        dataset: 'campaigns',
        explode: 'metrics_list',
        field: '$item.expense',
        filters: [{ field: '$item.date', op: 'eq', value: '2026-08-01' }],
        group_by: ['$parent.campaign_id'],
      }],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('explode="metrics_list"');
    expect(result.content).toContain('scanned="3"');
    expect(queryRows(result.content)).toEqual([
      { group: { '$parent.campaign_id': 'c-2' }, value: 7 },
      { group: { '$parent.campaign_id': 'c-1' }, value: 2 },
    ]);
  });

  it('explains record-relative explode syntax at the provider boundary', () => {
    const schema = toToolDefinition(getTool(tools, 'tool_result')).inputSchema as any;
    const structured = schema.properties.requests.items;
    const description = structured.properties.explode.description;
    expect(description).toMatch(/record-relative/i);
    expect(description).toMatch(/no dataset prefix or \[\]/i);
    expect(structured.properties.explode.description).toMatch(/With explode, field, filters.field and group_by/);
    expect(structured.properties.explode.description).toMatch(/\$item\.<field>[\s\S]*\$parent\.<field>[\s\S]*\$index/);
    expect(structured.properties.explode.description).toContain('scalar items use $item');
    expect(description).not.toContain('Subsequent paths');
  });

  it.each(['field', 'filter', 'group'])(
    'rejects an unscoped %s after explode instead of guessing between parent and item fields', async (target) => {
      const source = JSON.stringify({ items: [{ amount: 100, region: 'parent', models: [
        { amount: 2, region: 'child' }, { amount: 3, region: 'child' },
      ] }] });
      const resultPath = persistToolResult(dir, 'catalog', source);
      const request = { ref: toolResultRefForPath(resultPath), operation: 'sum', explode: 'models',
        field: target === 'field' ? 'amount' : '$item.amount',
        filters: [{ field: target === 'filter' ? 'region' : '$parent.region', op: 'eq', value: 'parent' }],
        group_by: [target === 'group' ? 'region' : '$item.region'],
      };
      const tool = getTool(tools, 'tool_result');
      const failed = await tool.execute({ action: 'query', requests: [request] }, ctx);
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain('E_RESULT_QUERY_FIELD');
      expect(failed.content).toContain('$parent.region');
      expect(failed.content).toContain('$item.amount');
      const recovered = await tool.execute({ action: 'query', requests: [{ ...request,
        field: '$item.amount', filters: [{ field: '$parent.region', op: 'eq', value: 'parent' }], group_by: ['$item.region'],
      }] }, ctx);
      expect(recovered.isError).toBeFalsy();
      expect(queryRows(recovered.content)).toEqual([{ group: { '$item.region': 'child' }, value: 5 }]);
      expect(fs.readFileSync(resultPath, 'utf8')).toBe(source);
      expect(fs.existsSync(materializeDir)).toBe(false);
    },
  );

  it.each(['items.models[]', 'items.models', 'models[]'])(
    'preserves partial query failures for %s and recovers with the advertised relative path', async (explode) => {
      // Preserve the real incident's four-request batch and explicit recovery.
      // Unequal parent/child counts and a paused parent detect wrong-grain totals.
      const source = JSON.stringify({ items: [
        { listing_status: 'NORMAL', models: [{ enabled: true }, { enabled: false }] },
        { listing_status: 'NORMAL', models: [{ enabled: true }] },
        { listing_status: 'PAUSED', models: [{ enabled: true }] },
      ] });
      const sourcePath = persistToolResult(dir, 'large_sales_export', source);
      const sourceRef = toolResultRefForPath(sourcePath);
      const tool = getTool(tools, 'tool_result');
      const filters = [
        { field: '$parent.listing_status', op: 'eq', value: 'NORMAL' },
        { field: '$item.enabled', op: 'eq', value: true },
      ];
      const request = { ref: sourceRef, dataset: 'items', operation: 'count' };
      const failed = await tool.execute({ action: 'query', requests: [
        request, { ...request, group_by: ['listing_status'] },
        { ...request, explode }, { ...request, explode, filters },
      ] }, ctx);
      expect(failed.isError).toBeFalsy();
      expect(failed.observations?.resultRetrievalBatch).toEqual({
        requested: 4, attempted: 4, succeeded: 2, failed: 2, skipped: 0,
        failures: [2, 3].map((index) => ({ index, code: 'E_RESULT_QUERY_EXPLODE' })),
      });
      expect(queryRows(failed.content)).toEqual([{ value: 3 }]);
      expect(failed.content).toContain('Available array fields: models');
      expect(failed.content.match(/<tool-result-query /g)).toHaveLength(2);

      const recovered = await tool.execute({ action: 'query', requests: [
        { ...request, explode: 'models' },
        { ...request, explode: 'models', filters },
        { ...request, explode: 'models', group_by: ['$item.enabled'] },
      ] }, ctx);
      expect(recovered.isError).toBeFalsy();
      expect(recovered.observations?.resultRetrievalBatch).toEqual({
        requested: 3, attempted: 3, succeeded: 3, failed: 0, skipped: 0, failures: [],
      });
      const payloads = [...recovered.content.matchAll(/<tool-result-query\b[^>]*>\n([^\n]*)\n<\/tool-result-query>/g)]
        .map((match) => JSON.parse(match[1]));
      expect(payloads).toEqual([
        [{ value: 4 }], [{ value: 2 }],
        [{ group: { '$item.enabled': true }, value: 3 }, { group: { '$item.enabled': false }, value: 1 }],
      ]);
      expect(fs.readFileSync(sourcePath, 'utf8')).toBe(source);
      expect(fs.existsSync(materializeDir)).toBe(false);
    },
  );

  it('treats different explode paths as distinct deterministic queries', async () => {
    const structuredRef = toolResultRefForPath(persistToolResult(
      dir,
      'call_connector_tool',
      JSON.stringify([{ primary: [1, 2], secondary: [10, 20] }]),
    ));
    const result = await getTool(tools, 'tool_result').execute({
      action: 'query',
      requests: [
        {
          ref: structuredRef,
          operation: 'sum',
          explode: 'primary',
          field: '$item',
        },
        {
          ref: structuredRef,
          operation: 'sum',
          explode: 'secondary',
          field: '$item',
        },
      ],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-query /g)).toHaveLength(2);
    expect(result.content).toContain('explode="primary"');
    expect(result.content).toContain('[{"value":3}]');
    expect(result.content).toContain('explode="secondary"');
    expect(result.content).toContain('[{"value":30}]');
    expect(result.content).not.toContain('E_RESULT_CHUNK_ALREADY_READ');
  });

  it('keeps retrieval guidance in the tool definition while spilled results survive compaction and reload', async () => {
    const session = new Session();
    session.beginUserTurn([{ type: 'text', text: 'Compare two source results' }]);
    const sources = ['first source', 'second source'].map((text) => `${text}\n${'detail\n'.repeat(500)}`);
    const refs: string[] = [];
    for (const [i, source] of sources.entries()) {
      const id = `spill-${i}`;
      const producer = wrapToolWithCap({
        name: 'fixture', description: 'Produce a source result', inputSchema: { type: 'object' },
        async execute() { return { content: source }; },
      }, { toolResultsDir: dir, maxInlineTokens: 50 });
      const result = await producer.execute({}, ctx);
      refs.push(result.persistedOutput!.ref);
      session.addAssistantMessage([{ type: 'tool_use', id, name: 'fixture', input: { i } }]);
      session.addToolResult(id, result.content);
      session.recordCompletedWork({
        toolCallId: id, tool: 'fixture', inputDigest: id, inputSummary: id,
        status: 'succeeded', resultRef: result.persistedOutput!.ref,
      });
    }
    const checkRequest = (current: Session) => {
      const request = JSON.stringify({ tools: tools.map(toToolDefinition), messages: current.getMessagesForModel() });
      expect(request.match(/Make at most one tool_result call/g)).toHaveLength(1);
      expect(request.match(/read_files/g)).toHaveLength(1);
      for (const resultRef of refs) expect(request).toContain(resultRef);
      expect(request).not.toContain(dir);
    };
    checkRequest(session);
    session.applyActiveCheckpointSummary('Both sources are available for comparison.', session.length - 1);
    checkRequest(session);
    const restored = new Session();
    for (const message of session.getMessages()) restored.addMessage(message.role, message.content, message.turnId);
    // A valid sidecar restores without rebuilding its turn indexes.
    expect(restored.restoreContextState(session.getSerializedContextState())).toBe(false);
    checkRequest(restored);
    const result = await getTool(tools, 'tool_result').execute({
      action: 'read', requests: refs.map((ref) => ({ ref, cursor: 0, max_tokens: 2_000 })),
    }, ctx);
    expect(result.isError).toBeFalsy();
    for (const source of sources) expect(result.content).toContain(source);
  });

  it('grounds all ref shapes with one shared provider-visible instruction after compaction', () => {
    type Schema = {
      description?: string;
      pattern?: string;
      properties?: Record<string, Schema>;
      items?: Schema;
    };
    const definitions = tools.map(toToolDefinition);
    const refs: Schema[] = [];
    const visit = (schema: Schema | undefined) => {
      if (!schema) return;
      if (schema.properties?.ref) refs.push(schema.properties.ref);
      for (const property of Object.values(schema.properties ?? {})) visit(property);
      visit(schema.items);
    };
    for (const tool of definitions) visit(tool.inputSchema as Schema);

    // All five request forms share the same ref property.
    expect(refs).toHaveLength(1);
    for (const schema of refs) {
      expect(schema.pattern).toBe(TOOL_RESULT_REF_SCHEMA_PATTERN);
      expect(schema.description).toBeUndefined();
      expect(new RegExp(schema.pattern!).test('call_246')).toBe(false);
      expect(new RegExp(schema.pattern!).test('grep_files.0123456789abcdef')).toBe(true);
      expect(new RegExp(schema.pattern!).test('call_connector_tool.0123456789abcdef')).toBe(true);
    }
    for (const tool of definitions) {
      expect(tool.description).toMatch(/literal opaque tool\.hash ref/);
      expect(tool.description).toContain('<persisted-output ref="...">');
      expect(tool.description).toMatch(/call_\.\.\..*never|never.*call_\.\.\./i);
      // All request variants receive the common guidance, including after
      // history compaction, without paying for a copy on every ref leaf.
      expect(JSON.stringify(tool).match(/persisted-output/g)).toHaveLength(1);
    }
  });

  it('advertises a portable root with canonical nested batch shapes', async () => {
    expect(tools.map((tool) => tool.name)).toEqual(['tool_result']);
    const schema = getTool(tools, 'tool_result').inputSchema as any;

    expect(schema.oneOf).toBeUndefined();
    expect(schema.required).toEqual(['action', 'requests']);
    expect(schema.properties.action.enum).toEqual(['search', 'query', 'read', 'materialize', 'read_image']);
    const request = schema.properties.requests.items;
    expect(request).not.toHaveProperty('anyOf');
    expect(request).toMatchObject({ type: 'object', additionalProperties: false, required: ['ref'] });
    expect(Object.keys(request.properties).sort()).toEqual([
      'ref', 'query', 'operation', 'dataset', 'explode', 'field', 'filters',
      'group_by', 'order', 'limit', 'match', 'count_unit', 'cursor', 'max_tokens', 'image_index',
    ].sort());
    expect(request.properties.operation.enum).toEqual(['count', 'sum', 'average', 'minimum', 'maximum']);
    expect(request.properties.operation.description).toContain('Required for query');
    expect(request.properties.query.description).toContain('Required for search');
    expect(request.properties.cursor.description).toContain('Required for read');
    expect(request.properties.explode.description).toMatch(/\$item[\s\S]*\$parent[\s\S]*\$index/);
    expect(getTool(tools, 'tool_result').description).toMatch(/at most one tool_result call per model step/i);

    const invalid = await getTool(tools, 'tool_result').execute({
      action: 'unknown',
      requests: [{ ref }],
    }, ctx);
    expect(invalid.isError).toBe(true);
    expect(invalid.content).toContain('E_BAD_INPUT');
  });

  it('reports actual action-specific fields while preserving ignored compatibility fields', async () => {
    const tool = getTool(tools, 'tool_result');
    const bad = await tool.execute({ action: 'search', requests: [{ ref, query: 'fixture', operation: 'count', limit: 5 }] }, ctx);
    expect(bad.isError).toBe(true);
    expect(JSON.parse(bad.content)).toMatchObject({ code: 'E_BAD_INPUT', issues: [
      { field: 'requests[0].limit', reason: 'unsupported_field', expected: expect.stringContaining('ref, query') },
      { field: 'requests[0].operation', reason: 'unsupported_field', expected: expect.any(String) },
    ] });
    const compatible = await tool.execute({ action: 'search', requests: [{ ref, query: 'fixture', cursor: 'unused', max_tokens: false }] }, ctx);
    expect(compatible.isError).not.toBe(true);
  });

  it('materializes exact session-scoped copies and charges only the delivered receipt', async () => {
    const originalPath = resolveToolResultRef(dir, ref);
    if (!originalPath.ok) throw new Error(originalPath.message);
    const original = fs.readFileSync(originalPath.path, 'utf8');
    const ledger = ctx.state.toolResultReadLedger as {
      remainingTokens: number;
      readKeys: Set<string>;
    };

    const result = await getTool(tools, 'tool_result').execute({
      action: 'materialize',
      requests: [{ ref }],
    }, ctx);

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content) as {
      files: Array<{ ref: string; path: string; bytes: number; encoding: string }>;
    };
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0]).toMatchObject({
      ref,
      bytes: Buffer.byteLength(original, 'utf8'),
      encoding: 'utf8',
    });
    expect(path.dirname(payload.files[0].path)).toBe(fs.realpathSync(materializeDir));
    expect(fs.readFileSync(payload.files[0].path, 'utf8')).toBe(original);
    expect(ledger.remainingTokens).toBe(TOOL_RESULT_ROUND_MAX_TOKENS - estimateToolResultTokens(result.content));
    expect(ledger.readKeys.size).toBe(0);
  });

  it('reuses the working copy when the same ref is materialized again', async () => {
    // Persisted results are write-once, so a repeat materialize in a long
    // session used to stack identical copies until the conversation was
    // deleted; the copy is keyed by ref and reused, while a different ref and a
    // damaged copy still get their own fresh file.
    const tool = getTool(tools, 'tool_result');
    const first = JSON.parse((await tool.execute({ action: 'materialize', requests: [{ ref }] }, ctx)).content);
    const second = JSON.parse((await tool.execute({ action: 'materialize', requests: [{ ref }] }, ctx)).content);
    expect(second.files[0].path).toBe(first.files[0].path);
    expect(fs.readdirSync(materializeDir)).toHaveLength(1);

    const otherRef = toolResultRefForPath(persistToolResult(dir, 'web_search', 'other result body'));
    const other = JSON.parse((await tool.execute({ action: 'materialize', requests: [{ ref: otherRef }] }, ctx)).content);
    expect(other.files[0].path).not.toBe(first.files[0].path);
    expect(fs.readdirSync(materializeDir)).toHaveLength(2);

    // A changed copy may contain analysis, so return a separate exact copy.
    const original = fs.readFileSync(first.files[0].path, 'utf8');
    const analysis = original.slice(0, 10);
    fs.writeFileSync(first.files[0].path, analysis);
    const fresh = JSON.parse((await tool.execute({ action: 'materialize', requests: [{ ref }] }, ctx)).content);
    expect(fresh.files[0].path).not.toBe(first.files[0].path);
    expect(fs.readFileSync(fresh.files[0].path, 'utf8')).toBe(original);
    expect(fs.readFileSync(first.files[0].path, 'utf8')).toBe(analysis);
    expect(fs.readdirSync(materializeDir)).toHaveLength(3);

    // Reuse depends on the saved bytes, even after the first path is removed
    // and a new tool instance opens the same session directory.
    fs.unlinkSync(first.files[0].path);
    const reopened = getTool(createToolResultTools({
      toolResultsDir: dir, materializeDir, isProgrammaticToolCallContext: () => false,
    }), 'tool_result');
    const reused = await reopened.execute({ action: 'materialize', requests: [{ ref }] }, { state: {} });
    expect(JSON.parse(reused.content).files[0].path).toBe(fresh.files[0].path);
    expect(fs.readdirSync(materializeDir)).toHaveLength(2);
  });

  it('leaves existing copies intact when a later copy in the same batch fails', async () => {
    const tool = getTool(tools, 'tool_result');
    const secondSource = persistToolResult(dir, 'web_search', 'second retained result');
    const secondRef = toolResultRefForPath(secondSource);
    const materialize = (...refs: string[]) => tool.execute({
      action: 'materialize', requests: refs.map(ref => ({ ref })),
    }, ctx);
    const initial = JSON.parse((await materialize(ref)).content);
    const prior = initial.files[0].path;
    const analysis = 'local analysis notes';
    fs.writeFileSync(prior, analysis);
    const before = fs.readdirSync(materializeDir);
    const nativeCopy = fs.promises.copyFile.bind(fs.promises);
    const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (source, destination, flags) => {
      if (path.basename(String(source)) === path.basename(secondSource)) {
        throw Object.assign(new Error('synthetic copy failure'), { code: 'EIO' });
      }
      await nativeCopy(source, destination, flags);
    });
    try {
      const failed = await materialize(ref, secondRef);
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain('E_RESULT_MATERIALIZE_WRITE');
      expect(copy).toHaveBeenCalledTimes(2);
      expect(fs.readdirSync(materializeDir)).toEqual(before);
      expect(fs.readFileSync(prior, 'utf8')).toBe(analysis);
    } finally {
      copy.mockRestore();
    }
    const retry = await materialize(ref, secondRef);
    expect(retry.isError).toBeFalsy();
    expect(JSON.parse(retry.content).files).toHaveLength(2);
    expect(fs.readFileSync(prior, 'utf8')).toBe(analysis);
  });

  it('validates every materialize ref before writing any file', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'materialize',
      requests: [
        { ref },
        { ref: 'web_fetch.0000000000000000' },
      ],
    }, ctx);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_RESULT_REF_MISSING');
    expect(fs.existsSync(materializeDir)).toBe(false);

    const escaped = await getTool(tools, 'tool_result').execute({
      action: 'materialize',
      requests: [{ ref: '../secret' }],
    }, ctx);
    expect(escaped).toMatchObject({ isError: true });
    expect(escaped.content).toContain('E_RESULT_REF_INVALID');
    expect(fs.existsSync(materializeDir)).toBe(false);
  });

  it.each(['edited', 'symlink', 'hardlink'] as const)('preserves a materialized %s and returns an independent exact copy', async (kind) => {
    const tool = getTool(tools, 'tool_result');
    const originalPath = resolveToolResultRef(dir, ref);
    if (!originalPath.ok) throw new Error(originalPath.message);
    const original = fs.readFileSync(originalPath.path);
    const first = JSON.parse((await tool.execute({ action: 'materialize', requests: [{ ref }] }, ctx)).content);
    const destination: string = first.files[0].path;
    const foreign = path.join(dir, 'foreign.txt');
    const changed = kind === 'hardlink' ? original : Buffer.alloc(original.length, 'z');
    fs.writeFileSync(foreign, changed);
    if (kind === 'edited') fs.writeFileSync(destination, changed);
    else {
      fs.unlinkSync(destination);
      if (kind === 'symlink') fs.symlinkSync(foreign, destination);
      else fs.linkSync(foreign, destination);
    }
    const result = await tool.execute({ action: 'materialize', requests: [{ ref }] }, ctx);
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content);
    const exact = payload.files[0].path;
    expect(exact).not.toBe(destination);
    expect(fs.lstatSync(exact).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(exact).nlink).toBe(1);
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(kind === 'symlink');
    if (kind === 'hardlink') expect(fs.lstatSync(destination).nlink).toBe(2);
    expect(fs.readFileSync(destination)).toEqual(changed);
    expect(fs.readFileSync(exact)).toEqual(original);
    expect(fs.readFileSync(foreign)).toEqual(changed);
    expect(fs.readFileSync(originalPath.path)).toEqual(original);
  });

  it.each([false, true])('publishes one intact copy for concurrent requests, with prior edits %s', async (edited) => {
    const tool = getTool(tools, 'tool_result');
    let prior: string | undefined;
    if (edited) {
      const initial = await tool.execute({ action: 'materialize', requests: [{ ref }] }, ctx);
      prior = JSON.parse(initial.content).files[0].path;
      fs.writeFileSync(prior!, 'analysis notes');
    }
    const results = await Promise.all(Array.from({ length: 4 }, () => (
      tool.execute({ action: 'materialize', requests: [{ ref }] }, ctx)
    )));
    for (const result of results) expect(result.isError).toBeFalsy();
    const paths = results.map((result) => JSON.parse(result.content).files[0].path as string);
    expect(new Set(paths).size).toBe(1);
    const original = resolveToolResultRef(dir, ref);
    if (!original.ok) throw new Error(original.message);
    expect(fs.readFileSync(paths[0])).toEqual(fs.readFileSync(original.path));
    expect(fs.readdirSync(materializeDir)).toHaveLength(edited ? 2 : 1);
    if (prior) {
      expect(paths[0]).not.toBe(prior);
      expect(fs.readFileSync(prior, 'utf8')).toBe('analysis notes');
    }
  });

  it('returns a sanitized error when the materialize root cannot be created', async () => {
    fs.writeFileSync(materializeDir, 'blocked');
    const result = await getTool(tools, 'tool_result').execute({
      action: 'materialize',
      requests: [{ ref }],
    }, ctx);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_RESULT_MATERIALIZE_WRITE');
    expect(result.content).not.toContain(materializeDir);
  });

  it('rejects action-specific request shapes without consuming the retrieval ledger', async () => {
    const tool = getTool(tools, 'tool_result');
    const invalidSearch = await tool.execute({
      action: 'search',
      requests: [{ ref }],
    }, ctx);
    const invalidRead = await tool.execute({
      action: 'read',
      requests: [{ ref }],
    }, ctx);
    const invalidQuery = await tool.execute({
      action: 'query',
      requests: [{ ref }],
    }, ctx);

    expect(invalidSearch).toMatchObject({ isError: true });
    expect(invalidSearch.content).toContain('`ref` and `query` are required');
    expect(invalidRead).toMatchObject({ isError: true });
    expect(invalidRead.content).toContain('non-negative integer `cursor`');
    expect(invalidQuery).toMatchObject({ isError: true });
    expect(invalidQuery.content).toContain('`ref` and `operation` are required');
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(0);
  });

  it('ignores irrelevant paging and search fields without changing selected operations', async () => {
    const tool = getTool(tools, 'tool_result');
    const invalidSearch = await tool.execute({
      action: 'search',
      requests: [{ ref, query: 'needle', cursor: 0 }],
    }, ctx);
    const invalidRead = await tool.execute({
      action: 'read',
      requests: [{ ref, cursor: 0, query: 'needle' }],
    }, ctx);
    const invalidMaterialize = await tool.execute({
      action: 'materialize',
      requests: [{ ref, max_tokens: 500 }],
    }, ctx);

    for (const result of [invalidSearch, invalidRead, invalidMaterialize]) {
      expect(result.isError).toBeFalsy();
    }
    expect(invalidSearch.content).toContain('needle');
    expect(invalidRead.content).toContain('tool-result-chunk');
    expect(JSON.parse(invalidMaterialize.content).files).toHaveLength(1);
  });

  it('rejects an oversized batch before reading or partially disclosing any result', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: Array.from({ length: 9 }, (_, index) => ({ ref, query: `needle ${index}` })),
    }, ctx);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('1-8 requests');
    expect(result.content).not.toContain('important observation');
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(0);
  });

  it('keeps legacy 16-hex refs readable while new writes use full SHA-256 refs', () => {
    const legacyRef = 'bash.1111111111111111';
    fs.writeFileSync(path.join(dir, `${legacyRef}.txt`), 'legacy result');
    expect(resolveToolResultRef(dir, legacyRef)).toMatchObject({ ok: true });
    expect(TOOL_RESULT_SEARCH_MAX_TOKENS).toBe(10_000);
  });

  it('searches for narrow excerpts without returning the whole result', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: [{ ref, query: 'needle important' }],
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<tool-result-search');
    expect(result.content).toContain('needle first important observation');
    expect(result.content).toContain('</tool-result-search>');
    expect(result.content.length).toBeLessThan(12_000);
  });

  it('keeps the complete source hit and counts only returned matches with 230 tokens left', async () => {
    const marker = 'needle target';
    const source = '界'.repeat(800) + marker + '界'.repeat(2_200) + 'needle later' + '界'.repeat(1_000);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'bash', source));
    const ledger = ctx.state.toolResultReadLedger as { remainingTokens: number; readKeys: Set<string> };
    ledger.remainingTokens = 230;
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search', requests: [{ ref: sourceRef, query: 'needle' }],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('matches="1"');
    const matches = [...result.content.matchAll(/<match covered="(\d+)-(\d+)">\n([\s\S]*?)\n<\/match>/g)];
    expect(matches).toHaveLength(1);
    const [, start, end, excerpt] = matches[0];
    expect(excerpt).toContain(marker);
    expect(excerpt).toBe(source.slice(Number(start), Number(end)));
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(230);
    expect(ledger.readKeys.size).toBe(1);
  });

  it('allows the identical search in the same epoch after a complete hit did not fit', async () => {
    const marker = '界'.repeat(75);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'bash', 'a'.repeat(800) + marker + 'x'.repeat(800)));
    const tool = getTool(tools, 'tool_result');
    const ledger = ctx.state.toolResultReadLedger as { remainingTokens: number; readKeys: Set<string> };
    ledger.remainingTokens = 230;
    const request = { action: 'search', requests: [{ ref: sourceRef, query: marker }] };
    const blocked = await tool.execute(request, ctx);

    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain('E_RESULT_READ_BUDGET');
    expect(blocked.content).toContain('Retry the same query');
    expect(blocked.content).not.toContain('<match covered=');
    expect(blocked.observations?.resultRetrievalBatch).toMatchObject({
      succeeded: 0, failures: [{ index: 0, code: 'E_RESULT_READ_BUDGET' }],
    });
    expect(ledger.readKeys.size).toBe(0);

    ledger.remainingTokens = TOOL_RESULT_ROUND_MAX_TOKENS;
    const retried = await tool.execute(request, ctx);
    expect(retried.isError).toBeFalsy();
    expect(retried.content).toContain('matches="1"');
    expect(/<match covered="[^"]+">\n([\s\S]*?)\n<\/match>/.exec(retried.content)?.[1]).toContain(marker);
    expect(ledger.readKeys.size).toBe(1);
    const duplicate = await tool.execute(request, ctx);
    expect(duplicate.content).toContain('E_RESULT_CHUNK_ALREADY_READ');
  });

  it('returns a smaller complete hit if the higher ranked hit cannot fit', async () => {
    const longer = '界'.repeat(75);
    const source = longer + 'x'.repeat(2_000) + 'needle';
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'bash', source));
    const ledger = ctx.state.toolResultReadLedger as { remainingTokens: number };
    ledger.remainingTokens = 230;
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search', requests: [{ ref: sourceRef, query: longer + ' needle' }],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('matches="1"');
    const excerpt = /<match covered="[^"]+">\n([\s\S]*?)\n<\/match>/.exec(result.content)?.[1];
    expect(excerpt).toContain('needle');
    expect(excerpt).not.toContain(longer);
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(230);
  });

  it('reports a genuine no-match search separately from a budget failure', async () => {
    const ledger = ctx.state.toolResultReadLedger as { remainingTokens: number; readKeys: Set<string> };
    ledger.remainingTokens = 230;
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search', requests: [{ ref, query: 'absentword' }],
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('matches="0"');
    expect(result.content).toContain('No matching text found');
    expect(ledger.readKeys.size).toBe(1);
  });

  it('searches multiple narrow queries in one tool round under the shared budget', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: [
        { ref, query: 'alpha preface' },
        { ref, query: 'omega ending' },
      ],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-search /g)).toHaveLength(2);
    expect(result.content).toContain('alpha preface');
    expect(result.content).toContain('omega ending');
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(2);
  });

  it('canonicalizes reordered search terms and reports a duplicate inside a batch', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: [
        { ref, query: 'needle alpha' },
        { ref, query: ' ALPHA   needle ' },
      ],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-search /g)).toHaveLength(1);
    expect(result.content).toContain('E_RESULT_CHUNK_ALREADY_READ');
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(1);
  });

  it('computes exact filtered and grouped aggregates without returning the source records', async () => {
    const structured = JSON.stringify({
      campaigns: [
        { status: 'invalid', region: 'PH', spend: 10, metrics: { clicks: 2 } },
        { status: 'active', region: 'PH', spend: 20, metrics: { clicks: 4 } },
        { status: 'invalid', region: 'SG', spend: 5, metrics: { clicks: 1 } },
        { status: 'invalid', region: 'PH', spend: 25, metrics: { clicks: 5 } },
        { status: 'invalid', region: 'SG', spend: null, metrics: { clicks: 0 } },
      ],
      archived: [{ status: 'invalid', region: 'PH', spend: 999 }],
      padding: 'private-source-padding-'.repeat(4_000),
    });
    const structuredRef = toolResultRefForPath(persistToolResult(dir, 'connector', structured));
    const tool = getTool(tools, 'tool_result');

    const missingDataset = await tool.execute({
      action: 'query',
      requests: [{ ref: structuredRef, operation: 'count' }],
    }, ctx);
    expect(missingDataset).toMatchObject({ isError: true });
    expect(missingDataset.content).toContain('E_RESULT_QUERY_DATASET');
    expect(missingDataset.content).toContain('campaigns');
    expect(missingDataset.content).toContain('archived');

    const count = await tool.execute({
      action: 'query',
      requests: [{
        ref: structuredRef,
        operation: 'count',
        dataset: 'campaigns',
        filters: [{ field: 'status', op: 'eq', value: 'invalid' }],
      }],
    }, ctx);
    expect(count.isError).toBeFalsy();
    expect(count.content).toContain('unit="records"');
    expect(count.content).toContain('scanned="5"');
    expect(count.content).toContain('matched="4"');
    expect(queryRows(count.content)).toEqual([{ value: 4 }]);
    expect(count.content).not.toContain('private-source-padding');

    const grouped = await tool.execute({
      action: 'query',
      requests: [{
        ref: structuredRef,
        operation: 'sum',
        dataset: 'campaigns',
        field: 'spend',
        filters: [{ field: 'status', op: 'eq', value: 'invalid' }],
        group_by: ['region'],
      }],
    }, ctx);
    expect(grouped.isError).toBeFalsy();
    expect(queryRows(grouped.content)).toEqual([
      { group: { region: 'PH' }, value: 35 },
      { group: { region: 'SG' }, value: 5 },
    ]);
  });

  it('returns exact, explicitly labelled text counts and refuses unsupported calculations', async () => {
    const textRef = toolResultRefForPath(persistToolResult(
      dir,
      'bash',
      'error on first line\nclean line\nERROR twice: error\n',
    ));
    const tool = getTool(tools, 'tool_result');
    const matchingLines = await tool.execute({
      action: 'query',
      requests: [{
        ref: textRef,
        operation: 'count',
        match: 'error',
        count_unit: 'matching_lines',
      }],
    }, ctx);
    expect(matchingLines.isError).toBeFalsy();
    expect(matchingLines.content).toContain('unit="matching_lines"');
    expect(queryRows(matchingLines.content)).toEqual([{ value: 2 }]);

    const occurrences = await tool.execute({
      action: 'query',
      requests: [{
        ref: textRef,
        operation: 'count',
        match: 'error',
        count_unit: 'occurrences',
      }],
    }, ctx);
    expect(occurrences.isError).toBeFalsy();
    expect(occurrences.content).toContain('unit="occurrences"');
    expect(queryRows(occurrences.content)).toEqual([{ value: 3 }]);

    const ambiguousCount = await tool.execute({
      action: 'query',
      requests: [{ ref: textRef, operation: 'count' }],
    }, ctx);
    expect(ambiguousCount).toMatchObject({ isError: true });
    expect(ambiguousCount.content).toContain('E_RESULT_COUNT_UNIT_REQUIRED');
    expect(ambiguousCount.content).not.toContain('<tool-result-query');

    const unsupported = await tool.execute({
      action: 'query',
      requests: [{ ref: textRef, operation: 'sum', field: 'amount' }],
    }, ctx);
    expect(unsupported).toMatchObject({ isError: true });
    expect(unsupported.content).toContain('E_RESULT_NOT_QUERYABLE');
    expect(unsupported.content).not.toContain('<tool-result-query');
  });

  it('batches independent deterministic queries in one tool round', async () => {
    const batchRef = toolResultRefForPath(persistToolResult(
      dir,
      'connector',
      JSON.stringify([
        { state: 'active', amount: 4 },
        { state: 'paused', amount: 9 },
        { state: 'active', amount: 7 },
      ]),
    ));
    const result = await getTool(tools, 'tool_result').execute({
      action: 'query',
      requests: [
        {
          ref: batchRef,
          operation: 'count',
          filters: [{ field: 'state', op: 'eq', value: 'active' }],
        },
        { ref: batchRef, operation: 'sum', field: 'amount' },
      ],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-query /g)).toHaveLength(2);
    expect(result.content).toContain('[{"value":2}]');
    expect(result.content).toContain('[{"value":20}]');
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(2);
  });

  it('returns zero for an exact structured count with no matching records', async () => {
    const emptyMatchRef = toolResultRefForPath(persistToolResult(
      dir,
      'connector',
      JSON.stringify([{ status: 'active' }, { status: 'paused' }]),
    ));
    const result = await getTool(tools, 'tool_result').execute({
      action: 'query',
      requests: [{
        ref: emptyMatchRef,
        operation: 'count',
        filters: [{ field: 'status', op: 'eq', value: 'missing' }],
      }],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('matched="0"');
    expect(queryRows(result.content)).toEqual([{ value: 0 }]);
  });

  it('rejects deterministic aggregation above the input cap before parsing the file', async () => {
    const oversizedRef = `bash.${'a'.repeat(64)}`;
    const oversizedPath = path.join(dir, `${oversizedRef}.txt`);
    fs.closeSync(fs.openSync(oversizedPath, 'w'));
    fs.truncateSync(oversizedPath, TOOL_RESULT_QUERY_MAX_INPUT_BYTES + 1);

    const result = await getTool(tools, 'tool_result').execute({
      action: 'query',
      requests: [{ ref: oversizedRef, operation: 'count', match: 'error', count_unit: 'occurrences' }],
    }, ctx);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_RESULT_QUERY_TOO_LARGE');
    expect(result.content).toContain('materialize');
    expect(result.content).toContain('search or paged read');
    const recovered = await getTool(tools, 'tool_result').execute({
      action: 'materialize', requests: [{ ref: oversizedRef }],
    }, ctx);
    expect(recovered.isError).toBeFalsy();
    const copy = JSON.parse(recovered.content).files[0].path;
    expect(fs.statSync(copy).size).toBe(TOOL_RESULT_QUERY_MAX_INPUT_BYTES + 1);
    expect(fs.readFileSync(copy).equals(fs.readFileSync(oversizedPath))).toBe(true);
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(0);
  });

  it('keeps the main event loop responsive while querying the maximum record count', async () => {
    const records = Array.from({ length: 250_000 }, () => ({ amount: 1 }));
    const maximumRecordsRef = toolResultRefForPath(persistToolResult(
      dir,
      'connector',
      JSON.stringify(records),
    ));
    const mainLoopHeartbeat = new Promise<void>((resolve) => setImmediate(resolve));
    let settled = false;
    const pending = getTool(tools, 'tool_result').execute({
      action: 'query',
      requests: [{ ref: maximumRecordsRef, operation: 'sum', field: 'amount' }],
    }, ctx).finally(() => { settled = true; });

    await mainLoopHeartbeat;
    expect(settled).toBe(false);

    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('scanned="250000"');
    expect(queryRows(result.content)).toEqual([{ value: 250_000 }]);
  });

  it('terminates an in-flight query worker when the tool context is aborted', async () => {
    const records = Array.from({ length: 250_000 }, (_, index) => ({
      amount: index % 17,
      region: index % 2 ? 'PH' : 'SG',
    }));
    const cancellableRef = toolResultRefForPath(persistToolResult(
      dir,
      'connector',
      JSON.stringify(records),
    ));
    const controller = new AbortController();
    const cancellableCtx: ToolContext = { ...ctx, signal: controller.signal };
    const pending = getTool(tools, 'tool_result').execute({
      action: 'query',
      requests: [{
        ref: cancellableRef,
        operation: 'sum',
        field: 'amount',
        group_by: ['region'],
      }],
    }, cancellableCtx);

    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(0);
  });

  it('returns a bounded recovery error when the off-thread query boundary fails', async () => {
    const failedTools = createToolResultTools({
      toolResultsDir: dir,
      materializeDir,
      isProgrammaticToolCallContext: () => false,
      async queryExecutor() {
        throw new Error('private worker detail');
      },
    });
    const result = await getTool(failedTools, 'tool_result').execute({
      action: 'query',
      requests: [{ ref, operation: 'count', match: 'needle', count_unit: 'occurrences' }],
    }, ctx);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_RESULT_QUERY_READ');
    expect(result.content).toMatch(/does not rerun the original tool/);
    expect(result.content).not.toContain('private worker detail');
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(0);
  });

  it('reads an exact bounded chunk and returns a continuation cursor', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: [{ ref, cursor: 0, max_tokens: 1_000 }],
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('covered="0-');
    expect(result.content).toMatch(/next_cursor="\d+"/);
    expect(result.content).toContain('</tool-result-chunk>');
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(2_000);
  });

  it('reads multiple exact chunks in one tool round under the shared budget', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: [
        { ref, cursor: 0, max_tokens: 2_000 },
        { ref, cursor: 10_000, max_tokens: 2_000 },
      ],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-chunk /g)).toHaveLength(2);
    expect(result.content).toContain('covered="0-');
    expect(result.content).toContain('covered="10000-');
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(2);
  });

  it('shares the aggregate budget across every requested chunk instead of dropping the batch tail', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: [0, 3_000, 6_000, 9_000].map((cursor) => ({ ref, cursor, max_tokens: 2_000 })),
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-chunk /g)).toHaveLength(4);
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
    expect((ctx.state.toolResultReadLedger as { readKeys: Set<string> }).readKeys.size).toBe(4);
  });

  it('keeps successful batch items when another persisted-result request is invalid', async () => {
    const result = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: [
        { ref: '../invalid', query: 'needle' },
        { ref, query: 'omega ending' },
      ],
    }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('E_RESULT_REF_INVALID');
    expect(result.content).toContain('omega ending');
  });

  it('searches and reads correctly across a 64KB UTF-8 scan boundary', async () => {
    const content = `${'a'.repeat(65_535)}界needle-after-boundary\nomega`;
    const boundaryRef = toolResultRefForPath(persistToolResult(dir, 'bash', content));
    const search = await getTool(tools, 'tool_result').execute({
      action: 'search',
      requests: [{ ref: boundaryRef, query: '界needle' }],
    }, ctx);
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('界needle-after-boundary');
    expect(search.content).toContain(`total_chars="${content.length}"`);

    const chunk = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: [{ ref: boundaryRef, cursor: 65_534, max_tokens: 256 }],
    }, ctx);
    expect(chunk.isError).toBeFalsy();
    expect(chunk.content).toContain('a界needle-after-boundary');
    expect(chunk.content).toContain(`total_chars="${content.length}"`);
  });

  it.each([
    ['unchanged casing length', () => '😀' + 'A'.repeat(800)],
    ['expanded casing length', () => '😀' + 'İ'.repeat(800)],
    ['context-sensitive casing', () => 'I\u0301 I\u0307 '.repeat(800)],
    ['a match split across chunks', () => 'İ'.repeat(800) + 'x'.repeat(65_536 - 1_600 - 3)],
  ])('returns an exact source excerpt and readable cursor with %s', async (_label, makePrefix) => {
    const marker = 'needle target';
    const content = makePrefix() + marker + 'x'.repeat(2_000);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'bash', content));
    const tool = getTool(tools, 'tool_result');
    const search = await tool.execute({
      action: 'search', requests: [{ ref: sourceRef, query: 'NEEDLE' }],
    }, ctx);
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('matches="1"');
    const match = /<match covered="(\d+)-(\d+)">\n([\s\S]+?)\n<\/match>/.exec(search.content);
    expect(match).toBeTruthy();
    const start = Number(match![1]);
    const end = Number(match![2]);
    expect(start).toBe(content.indexOf(marker) - 500);
    expect(match![3]).toContain(marker);
    expect(match![3]).toBe(content.slice(start, end));

    const read = await tool.execute({
      action: 'read', requests: [{ ref: sourceRef, cursor: start, max_tokens: 2_000 }],
    }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain(match![3]);
  });

  it('keeps the full source overlap when casing contracts at the chunk boundary', async () => {
    const marker = 'I\u0307needle';
    const prefix = 'x'.repeat(65_536 - Buffer.byteLength(marker) + 1);
    const content = prefix + marker + ' target';
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'bash', content));
    const tool = getTool(tools, 'tool_result');
    const search = await tool.execute({
      action: 'search', requests: [{ ref: sourceRef, query: marker }],
    }, ctx);
    const firstMatch = marker.toLocaleLowerCase().includes('\u0307') ? prefix.length + 2 : prefix.length;
    const start = firstMatch - 500;
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('matches="1"');
    expect(search.content).toContain(`<match covered="${start}-${content.length}">\n${content.slice(start)}\n</match>`);

    const read = await tool.execute({ action: 'read', requests: [{ ref: sourceRef, cursor: start }] }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain(content.slice(start));
  });

  it('suppresses duplicate reads in the same compaction epoch', async () => {
    const tool = getTool(tools, 'tool_result');
    await tool.execute({ action: 'read', requests: [{ ref, cursor: 0, max_tokens: 300 }] }, ctx);
    const duplicate = await tool.execute({ action: 'read', requests: [{ ref, cursor: 0, max_tokens: 300 }] }, ctx);
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toContain('E_RESULT_CHUNK_ALREADY_READ');
  });

  it('bounds an overscheduled model step without marking refused ranges as read', async () => {
    // Reproduce the observed call shape, not the unavailable private arguments.
    const source = Array.from({ length: 8 }, (_, index) => (
      `section-${index}: confirmed-${index}\n${'x'.repeat(31_960)}\n`
    )).join('');
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'export', source));
    const tool = getTool(tools, 'tool_result');
    const requests = Array.from({ length: 8 }, (_, index) => ({
      ref: sourceRef, cursor: source.indexOf(`section-${index}:`), max_tokens: 2_000,
    }));
    const results = [];
    for (const request of requests) {
      results.push(await tool.execute({ action: 'read', requests: [request] }, ctx));
    }
    const successful = results.filter((result) => !result.isError);
    expect(successful.length).toBeGreaterThan(2);
    expect(successful.length).toBeLessThan(8);
    expect(successful.reduce((tokens, result) => tokens + estimateToolResultTokens(result.content), 0))
      .toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
    for (const result of results.filter((result) => result.isError)) {
      expect(result.isError).toBe(true);
      expect(result.content === '' || result.content.includes('E_RESULT_READ_BUDGET')).toBe(true);
      expect(result.content).not.toContain('confirmed-');
    }
    const ledger = ctx.state.toolResultReadLedger as {
      epoch: number; remainingTokens: number; readKeys: Set<string>;
    };
    expect(ledger.readKeys.size).toBe(successful.length);

    // A fresh model step restores observation capacity, not read history.
    ctx.state.toolResultReadLedger = { ...ledger, remainingTokens: TOOL_RESULT_ROUND_MAX_TOKENS };
      ctx.state.toolResultInlineLedger = ctx.state.toolResultReadLedger;
    const recovered = await tool.execute({ action: 'read', requests: [requests[successful.length]] }, ctx);
    expect(recovered.isError).toBeFalsy();
    expect(recovered.content).toContain(`section-${successful.length}: confirmed-${successful.length}`);
    const duplicate = await tool.execute({ action: 'read', requests: [requests[0]] }, ctx);
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toContain('E_RESULT_CHUNK_ALREADY_READ');
  });

  it('returns all eight independently located facts in one bounded batch', async () => {
    const source = Array.from({ length: 8 }, (_, index) => (
      `section-${index}: confirmed-${index}\n${'x'.repeat(31_960)}\n`
    )).join('');
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'export', source));
    const result = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: Array.from({ length: 8 }, (_, index) => ({
        ref: sourceRef, cursor: source.indexOf(`section-${index}:`), max_tokens: 1_000,
      })),
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content.match(/<tool-result-chunk /g)).toHaveLength(8);
    expect(result.content.match(/<\/tool-result-chunk>/g)).toHaveLength(8);
    for (let index = 0; index < 8; index++) {
      expect(result.content).toContain(`section-${index}: confirmed-${index}`);
    }
    expect(estimateToolResultTokens(result.content)).toBeLessThanOrEqual(TOOL_RESULT_ROUND_MAX_TOKENS);
  });

  it('follows returned cursors without gaps across steps and permits rereading after compaction', async () => {
    const source = '确认订单🧾已发货\n'.repeat(2_000);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'export', source));
    const tool = getTool(tools, 'tool_result');
    const ledger = ctx.state.toolResultReadLedger as {
      epoch: number; remainingTokens: number; readKeys: Set<string>;
    };
    let cursor = 0;
    let recovered = '';
    for (let step = 0; step < 100; step++) {
      ctx.state.toolResultReadLedger = { ...ledger, remainingTokens: TOOL_RESULT_ROUND_MAX_TOKENS };
      ctx.state.toolResultInlineLedger = ctx.state.toolResultReadLedger;
      const result = await tool.execute({
        action: 'read', requests: [{ ref: sourceRef, cursor, max_tokens: 2_000 }],
      }, ctx);
      expect(result.isError).toBeFalsy();
      const match = /covered="(\d+)-(\d+)" next_cursor="(\d+|done)">\n([\s\S]*)\n<\/tool-result-chunk>/.exec(result.content);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBe(cursor);
      recovered += match![4];
      expect(Number(match![2])).toBe(recovered.length);
      if (match![3] === 'done') break;
      expect(Number(match![3])).toBeGreaterThan(cursor);
      cursor = Number(match![3]);
    }
    expect(recovered).toBe(source);
    ctx.state.toolResultReadLedger = { ...ledger, epoch: 1, remainingTokens: TOOL_RESULT_ROUND_MAX_TOKENS };
    ctx.state.toolResultInlineLedger = ctx.state.toolResultReadLedger;
    const afterCompaction = await tool.execute({
      action: 'read', requests: [{ ref: sourceRef, cursor: 0, max_tokens: 2_000 }],
    }, ctx);
    expect(afterCompaction.isError).toBeFalsy();
    expect(afterCompaction.content).toContain('确认订单🧾已发货');
  });

  it('enforces the aggregate per-round read budget', async () => {
    const ledger = ctx.state.toolResultReadLedger as { remainingTokens: number };
    ledger.remainingTokens = 100;
    const result = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: [{ ref, cursor: 0, max_tokens: 300 }],
    }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_RESULT_READ_BUDGET');
  });

  it('provides an executable full-data recovery after the shared observation budget is exhausted', async () => {
    const source = JSON.stringify([{ amount: 7, memo: 'x'.repeat(20_000) }, { amount: 11 }]);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'sales', source));
    const ledger = ctx.state.toolResultReadLedger as { remainingTokens: number; readKeys: Set<string> };
    ledger.remainingTokens = 100;
    const tool = getTool(tools, 'tool_result');
    const blocked = await tool.execute({ action: 'query', requests: [{ ref: sourceRef, operation: 'sum', field: 'amount' }] }, ctx);
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain('E_RESULT_READ_BUDGET');
    expect(blocked.content).toContain('No source data');
    (ctx.state.toolResultInlineLedger as { remainingTokens: number }).remainingTokens = 10_000;
    const recovered = await tool.execute({ action: 'materialize', requests: [{ ref: sourceRef }] }, ctx);
    expect(recovered.isError).toBeFalsy();
    const copied = JSON.parse(recovered.content).files[0];
    const content = fs.readFileSync(copied.path, 'utf8');
    expect(content).toBe(source);
    expect(JSON.parse(content).reduce((sum: number, row: { amount: number }) => sum + row.amount, 0)).toBe(18);
    expect(ledger.remainingTokens).toBe(10_000 - estimateToolResultTokens(recovered.content));
    expect(ledger.readKeys.size).toBe(0);
  });

  it('queries real business columns omitted from a persisted result marker', async () => {
    const noise = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`extra_${index}`, index]));
    const source = JSON.stringify([{ ...noise, amount: 7 }, { ...noise, amount: 11 }]);
    const sourceRef = toolResultRefForPath(persistToolResult(dir, 'sales', source));
    const result = await getTool(tools, 'tool_result').execute({
      action: 'query', requests: [{ ref: sourceRef, operation: 'sum', field: 'amount' }],
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(queryRows(result.content)).toEqual([{ value: 18 }]);
    expect(result.content).toContain('scanned="2"');
  });

  it('does not let a model-facing string flag forge the programmatic read boundary', async () => {
    const ledger = ctx.state.toolResultReadLedger as { remainingTokens: number };
    ledger.remainingTokens = 100;
    ctx.state.programmaticToolCall = true;
    ctx.state['orkas.programmatic-tool-call'] = true;

    const result = await getTool(tools, 'tool_result').execute({
      action: 'read',
      requests: [{ ref, cursor: 0, max_tokens: 300 }],
    }, ctx);

    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_RESULT_READ_BUDGET');
    expect(ledger.remainingTokens).toBe(100 - estimateToolResultTokens(result.content));
  });
});
