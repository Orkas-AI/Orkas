/**
 * Bounded retrieval for persisted tool results.
 *
 * Persisted outputs are addressed by an opaque ref, never by a model-chosen
 * path. Search locates text, query computes deterministic aggregates over
 * recognized records, read returns an exact cursor range, and materialize
 * creates an isolated working copy for bash/Node processing. Every operation
 * accepts a bounded batch. Model-facing reads use a runner-provided shared inline
 * ledger with duplicate suppression; reads retained inside run_program use
 * that runtime's stricter call/result/wall-clock limits instead.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { Worker } from 'node:worker_threads';
import { parameterErrorContent } from '../../../../bin/tool-parameter-errors.cjs';
import type { AgentTool, ToolContext, ToolResult } from '#core-agent';
import { createLogger } from '../../logger';
import { fileEditLock } from '../../util/locks';
import { sha256OfFileStream } from '../../util/sha256';
import {
  DEFAULT_INLINE_RESULT_TOKENS, TOOL_RESULT_IMAGE_CAPACITY_ERROR,
  withRetrievalBudget, estimateToolResultTokens, readPersistedToolImages, toolResultImagesFit,
} from '../../util/tool-result-cap';
import {
  TOOL_RESULT_QUERY_MAX_INPUT_BYTES,
  TOOL_RESULT_QUERY_TOO_LARGE_MESSAGE,
  aggregateToolResultData,
  type ToolResultAggregateRequest,
  type ToolResultAggregateResult,
  type ToolResultQueryFilter,
} from '../../util/tool-result-data';

// Compatibility exports all use the ordinary per-result ceiling; none adds a step quota.
export const TOOL_RESULT_CHUNK_DEFAULT_TOKENS = DEFAULT_INLINE_RESULT_TOKENS;
export const TOOL_RESULT_CHUNK_MAX_TOKENS = DEFAULT_INLINE_RESULT_TOKENS;
export const TOOL_RESULT_SEARCH_MAX_TOKENS = DEFAULT_INLINE_RESULT_TOKENS;
export const TOOL_RESULT_ROUND_MAX_TOKENS = DEFAULT_INLINE_RESULT_TOKENS;
export const TOOL_RESULT_BATCH_MAX_ITEMS = 8;
export const TOOL_RESULT_REF_SCHEMA_PATTERN = '^[a-zA-Z0-9_-]{1,48}\\.(?:[a-f0-9]{16}|[a-f0-9]{64})$';
const TOOL_RESULT_REF_RE = new RegExp(TOOL_RESULT_REF_SCHEMA_PATTERN);
const TOOL_RESULT_FILE_SCAN_BYTES = 64 * 1024;
const TOOL_RESULT_REF_DESCRIPTION =
  'Literal opaque ref from <persisted-output ref="...">. It has tool.hash form; never use a tool-call ID such as call_...';
const TOOL_RESULT_QUERY_WORKER_SOURCE = String.raw`
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
require(workerData.tsxCjsPath);
const { aggregateToolResultData } = require(workerData.dataModulePath);
parentPort.on('message', (message) => {
  try {
    const bytes = message.bytes;
    const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
    parentPort.postMessage({
      id: message.id,
      result: aggregateToolResultData(content, message.request),
    });
  } catch {
    parentPort.postMessage({ id: message && message.id, failed: true });
  }
});
`;
const log = createLogger('tool-result-query');

export type ToolResultReadLedger = {
  epoch: number;
  remainingTokens: number;
  readKeys: Set<string>;
};

type ToolResultToolsOpts = {
  toolResultsDir: string;
  materializeDir: string;
  queryExecutor?: PersistedToolResultQueryExecutor;
  isProgrammaticToolCallContext: (ctx: ToolContext) => boolean;
};

type PersistedToolResultQueryExecutor = (
  filePath: string,
  request: ToolResultAggregateRequest,
  signal?: AbortSignal,
) => Promise<ToolResultAggregateResult>;

type PendingWorkerQuery = {
  worker: Worker;
  resolve: (result: ToolResultAggregateResult) => void;
  reject: (reason: Error) => void;
  cleanup: () => void;
};

class PersistedToolResultQueryWorker {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingWorkerQuery>();
  private disposed = false;

  async query(
    filePath: string,
    request: ToolResultAggregateRequest,
    signal?: AbortSignal,
  ): Promise<ToolResultAggregateResult> {
    throwIfQueryAborted(signal);
    const stat = await fs.promises.stat(filePath);
    if (stat.size > TOOL_RESULT_QUERY_MAX_INPUT_BYTES) return queryTooLargeResult();
    const bytes = await fs.promises.readFile(filePath, signal ? { signal } : undefined);
    throwIfQueryAborted(signal);
    if (bytes.byteLength > TOOL_RESULT_QUERY_MAX_INPUT_BYTES) return queryTooLargeResult();
    return this.aggregate(bytes, request, signal);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    const error = new Error('Persisted-result query worker disposed.');
    for (const [id, pending] of this.pending) {
      if (pending.worker !== worker) continue;
      this.pending.delete(id);
      pending.cleanup();
      pending.reject(error);
    }
    await worker.terminate();
  }

  private aggregate(
    bytes: Buffer,
    request: ToolResultAggregateRequest,
    signal?: AbortSignal,
  ): Promise<ToolResultAggregateResult> {
    throwIfQueryAborted(signal);
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<ToolResultAggregateResult>((resolve, reject) => {
      const onAbort = () => {
        const reason = queryAbortError(signal);
        this.failWorker(worker, reason);
        void worker.terminate();
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      this.pending.set(id, { worker, resolve, reject, cleanup });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        const transfer = bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [];
        worker.postMessage({ id, bytes, request }, transfer);
      } catch {
        this.pending.delete(id);
        cleanup();
        reject(new Error('Persisted-result query worker could not accept input.'));
      }
    });
  }

  private ensureWorker(): Worker {
    if (this.disposed) throw new Error('Persisted-result query worker is closed.');
    if (this.worker) return this.worker;
    const worker = new Worker(TOOL_RESULT_QUERY_WORKER_SOURCE, {
      eval: true,
      workerData: {
        tsxCjsPath: require.resolve('tsx/cjs'),
        dataModulePath: require.resolve('../../util/tool-result-data.ts'),
      },
    });
    worker.on('message', (message: unknown) => this.onMessage(worker, message));
    worker.once('error', () => {
      this.failWorker(worker, new Error('Persisted-result query worker failed.'));
    });
    worker.once('exit', (code) => {
      if (this.disposed || (this.worker !== worker && !this.hasPendingFor(worker))) return;
      this.failWorker(worker, new Error(`Persisted-result query worker exited with code ${code}.`));
    });
    this.worker = worker;
    return worker;
  }

  private onMessage(worker: Worker, raw: unknown): void {
    if (!raw || typeof raw !== 'object') {
      this.failWorker(worker, new Error('Persisted-result query worker returned an invalid response.'));
      void worker.terminate();
      return;
    }
    const message = raw as { id?: unknown; result?: unknown; failed?: unknown };
    if (!Number.isInteger(message.id)) {
      this.failWorker(worker, new Error('Persisted-result query worker omitted its request id.'));
      void worker.terminate();
      return;
    }
    const id = Number(message.id);
    const pending = this.pending.get(id);
    if (!pending || pending.worker !== worker) return;
    this.pending.delete(id);
    pending.cleanup();
    const result = message.result as ToolResultAggregateResult | undefined;
    if (message.failed === true || !result || typeof result.ok !== 'boolean') {
      pending.reject(new Error('Persisted-result query worker could not process the input.'));
      return;
    }
    pending.resolve(result);
  }

  private failWorker(worker: Worker, reason: Error): void {
    if (this.worker === worker) this.worker = null;
    for (const [id, pending] of this.pending) {
      if (pending.worker !== worker) continue;
      this.pending.delete(id);
      pending.cleanup();
      pending.reject(reason);
    }
  }

  private hasPendingFor(worker: Worker): boolean {
    return [...this.pending.values()].some((pending) => pending.worker === worker);
  }
}

export function createToolResultTools(opts: ToolResultToolsOpts): AgentTool[] {
  const tool = createToolResultTool(opts);
  return [{ ...tool, execute: (input, ctx) => input.action === 'read_image' || opts.isProgrammaticToolCallContext(ctx)
    ? tool.execute(input, ctx)
    : withRetrievalBudget(ctx, (child) => tool.execute(input, child)) }];
}

type ToolResultAction = 'search' | 'query' | 'read' | 'read_image' | 'materialize';

const TOOL_RESULT_ACTION_REQUEST_FIELDS: Readonly<Record<ToolResultAction, ReadonlySet<string>>> = {
  search: new Set(['ref', 'query']),
  query: new Set([
    'ref', 'operation', 'dataset', 'explode', 'field', 'filters', 'group_by',
    'order', 'limit', 'match', 'count_unit',
  ]),
  read: new Set(['ref', 'cursor', 'max_tokens']),
  read_image: new Set(['ref', 'image_index']),
  materialize: new Set(['ref']),
};

function toolResultActionRequestError(
  action: ToolResultAction,
  requests: unknown,
): RetrievalItemResult | null {
  if (!Array.isArray(requests)) return null;
  const allowed = TOOL_RESULT_ACTION_REQUEST_FIELDS[action];
  for (let index = 0; index < requests.length; index++) {
    const item = requests[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const ignored = action === 'read' ? ['query'] : action === 'read_image' ? [] : ['cursor', 'max_tokens'];
    const unexpected = Object.keys(item).filter((key) => !allowed.has(key) && !ignored.includes(key)).sort();
    if (!unexpected.length) continue;
    return { content: parameterErrorContent(
      `tool_result(${action}) request ${index + 1}: unsupported field(s): ${unexpected.join(', ')}. `
      + 'Use only the fields advertised for the selected action.',
      unexpected.map(field => ({ field: `requests[${index}].${field}`, reason: 'unsupported_field',
        expected: `Allowed fields: ${[...allowed].join(', ')}. Unused compatibility fields: ${ignored.join(', ')}.` })),
    ), isError: true };
  }
  return null;
}

function createToolResultTool(opts: ToolResultToolsOpts): AgentTool {
  const search = createSearchTool(opts);
  const read = createReadChunkTool(opts);
  const query = createQueryTool(opts);
  const refProperty = () => ({
    type: 'string',
    pattern: TOOL_RESULT_REF_SCHEMA_PATTERN,
  });
  const structuredQueryProperties = () => ({
    ref: refProperty(),
    dataset: {
      type: 'string',
      description: 'Dataset advertised by the marker. Required only when multiple datasets are advertised.',
    },
    explode: {
      type: 'string',
      description: 'Expand one advertised array by its record-relative path; no dataset prefix or []. With explode, field, filters.field and group_by use $item.<field>, $parent.<field>, or $index; scalar items use $item.',
    },
    field: {
      type: 'string',
      description: 'Dotted numeric field. Required for sum, average, minimum, and maximum; optional for count.',
    },
    filters: {
      type: 'array',
      maxItems: 8,
      description: 'AND-combined predicates for this request only. Repeat shared filters in each applicable request; omit to match all records.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          field: { type: 'string' },
          op: { type: 'string', enum: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists'] },
          value: { type: ['string', 'number', 'boolean', 'null'] },
        },
        required: ['field', 'op'],
      },
    },
    group_by: {
      type: 'array',
      maxItems: 3,
      items: { type: 'string' },
      description: 'Dotted fields that group a structured aggregate.',
    },
    order: { type: 'string', enum: ['asc', 'desc'], description: 'Structured aggregate sort order; default desc.' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum structured result groups; default 20.' },
  });
  // Conditional requirements and incompatible fields are checked by the
  // action executor, independently of provider schema validation.
  const requestSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...structuredQueryProperties(),
      query: {
        type: 'string',
        description: 'Required for search: narrow text expression under 256 estimated tokens.',
      },
      operation: {
        type: 'string',
        enum: ['count', 'sum', 'average', 'minimum', 'maximum'],
        description: 'Required for query. Structured count needs no field; numeric aggregates require field. Unstructured text supports only count with match and count_unit; omit both for structured data.',
      },
      match: {
        type: 'string',
        description: 'Unstructured-text count only: exact case-insensitive text.',
      },
      count_unit: {
        type: 'string',
        enum: ['matching_lines', 'occurrences'],
        description: 'Unstructured-text count only.',
      },
      cursor: { type: 'integer', minimum: 0, description: 'Required for read: exact character cursor. Do not prefetch sequential chunks.' },
      image_index: { type: 'integer', minimum: 1, description: 'Required for read_image: 1-based index in a deferred image result.' },
      max_tokens: {
        type: 'integer',
        minimum: 256,
        maximum: TOOL_RESULT_CHUNK_MAX_TOKENS,
        description: 'Read slice budget including framing; defaults to 10000.',
      },
    },
    required: ['ref'],
    description: 'Use only fields for the selected action. materialize takes ref only.',
  };
  const actionProperty = {
    type: 'string',
    enum: ['search', 'query', 'read', 'materialize', 'read_image'],
    description: 'search: narrow text lookup; query: deterministic aggregates; read: exact source excerpts; read_image: one deferred image by ref and image_index; materialize: session-scoped UTF-8 copies for full-data calculations that query cannot express.',
  };
  return {
    name: 'tool_result',
    description:
      'Inspect oversized tool results retained in the current agent session using the literal opaque tool.hash ref from a prior <persisted-output ref="..."> marker, not read_files; never use a tool-call ID such as call_.... Make at most one tool_result call per model step, batching the currently needed same-action requests. For a deferred-images receipt, use read_image with exactly one ref and image_index.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: actionProperty,
        requests: {
          type: 'array',
          minItems: 1,
          maxItems: TOOL_RESULT_BATCH_MAX_ITEMS,
          description: 'The whole batch shares 10000 tokens and remaining model-step capacity; earlier items use space first.',
          items: requestSchema,
        },
      },
      required: ['action', 'requests'],
    },
    async execute(input, ctx) {
      const action = String(input.action ?? '') as ToolResultAction;
      const requests = Array.isArray(input.requests)
        ? input.requests.map((item) => item && typeof item === 'object' && !Array.isArray(item)
          ? item as Record<string, unknown>
          : {})
        : input.requests;
      if (!Object.hasOwn(TOOL_RESULT_ACTION_REQUEST_FIELDS, action)) {
        return error('E_BAD_INPUT', '`action` must be search, query, read, read_image, or materialize.');
      }
      const shapeError = toolResultActionRequestError(action, requests);
      if (shapeError) return shapeError;
      const ignored = Array.isArray(requests) ? requests.flatMap((item, index) => {
        const fields = Object.keys(item).filter((key) => !TOOL_RESULT_ACTION_REQUEST_FIELDS[action].has(key)).sort();
        return fields.length ? [{ request: index + 1, fields }] : [];
      }) : [];
      const notice = ignored.length ? `ignored_fields: ${JSON.stringify(ignored)}\n` : '';
      const effectiveRequests = Array.isArray(requests)
        ? requests.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => TOOL_RESULT_ACTION_REQUEST_FIELDS[action].has(key))))
        : requests;
      if (action === 'search') return search.execute({ queries: effectiveRequests, notice }, ctx);
      if (action === 'query') return query.execute({ queries: effectiveRequests, notice }, ctx);
      if (action === 'read') {
        const chunks = Array.isArray(effectiveRequests)
          ? effectiveRequests.map((item) => ({ ...item, maxTokens: item.max_tokens }))
          : effectiveRequests;
        return read.execute({ chunks, notice }, ctx);
      }
      if (action === 'read_image') {
        const request = Array.isArray(effectiveRequests) && effectiveRequests.length === 1 ? effectiveRequests[0] : undefined;
        const ref = request?.ref;
        const index = request?.image_index;
        if (typeof ref !== 'string' || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1) {
          return error('E_BAD_INPUT', 'read_image requires exactly one request with ref and a 1-based image_index.');
        }
        const stored = await readPersistedToolImages(opts.toolResultsDir, ref, ctx.signal);
        if (!stored?.images) return error('E_RESULT_REF_MISSING', 'Deferred image result is unavailable in the current session.');
        const image = stored.images[index - 1];
        if (!image) return error('E_BAD_INPUT', `image_index must be between 1 and ${stored.images.length}.`);
        if (!toolResultImagesFit(ctx, [image])) {
          return { content: TOOL_RESULT_IMAGE_CAPACITY_ERROR, isError: true };
        }
        return {
          content: `Image ${index} of ${stored.images.length} from ${ref}.`,
          images: [image],
          ...(stored.imageRetention ? { imageRetention: stored.imageRetention } : {}),
        };
      }
      if (action === 'materialize') {
        const result = await materializeToolResults(opts, effectiveRequests);
        if (!notice) return result;
        try {
          const payload: unknown = JSON.parse(result.content);
          if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            return { ...result, content: JSON.stringify({ ...payload, ignored_fields: ignored }) };
          }
        } catch { /* Preserve non-JSON errors with a text receipt. */ }
        return { ...result, content: `${result.content}\n${notice.trimEnd()}` };
      }
      return error('E_BAD_INPUT', '`action` must be search, query, read, or materialize.');
    },
  };
}

type MaterializedResultSource = { ref: string; path: string; bytes: number };

async function selectMaterializedCopy(
  root: string,
  source: MaterializedResultSource,
  listNames: () => Promise<Set<string>>,
): Promise<{ destination: string; reusable: boolean }> {
  const stem = `result-${createHash('sha256').update(source.ref).digest('hex')}`;
  const baseName = `${stem}.txt`;
  let sourceHash: string | undefined;
  async function fileState(destination: string): Promise<'missing' | 'occupied' | 'exact'> {
    let existing: fs.Stats;
    try {
      existing = await fs.promises.lstat(destination);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw err;
    }
    if (!existing.isFile() || existing.nlink !== 1 || existing.size !== source.bytes) return 'occupied';
    sourceHash ??= await sha256OfFileStream(source.path);
    return sourceHash === await sha256OfFileStream(destination) ? 'exact' : 'occupied';
  }

  const base = path.join(root, baseName);
  const baseState = await fileState(base);
  if (baseState === 'exact') return { destination: base, reusable: true };

  // An intact alternate is reusable even if earlier working copies were deleted.
  const names = await listNames();
  const prefix = `${stem}-`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^[1-9][0-9]*\.txt$/.test(name.slice(prefix.length))) continue;
    const destination = path.join(root, name);
    if (await fileState(destination) === 'exact') return { destination, reusable: true };
  }

  if (baseState === 'missing') return { destination: base, reusable: false };
  let index = 2;
  while (names.has(`${prefix}${index}.txt`)) index++;
  return { destination: path.join(root, `${prefix}${index}.txt`), reusable: false };
}

async function materializeToolResults(
  opts: ToolResultToolsOpts,
  requests: unknown,
): Promise<RetrievalItemResult> {
  const batch = batchItems({ requests }, 'requests');
  if (batch.error) return batch.error;

  const sources: MaterializedResultSource[] = [];
  for (const item of batch.items) {
    const ref = String(item.ref || '').trim();
    if (!ref) return error('E_BAD_INPUT', '`ref` is required.');
    const resolved = resolveToolResultRef(opts.toolResultsDir, ref);
    if (resolved.ok === false) return error(resolved.code, resolved.message);
    try {
      const stat = await fs.promises.stat(resolved.path);
      if (!stat.isFile()) return error('E_RESULT_REF_NOT_FILE', 'Tool-result ref is not a regular file.');
      sources.push({ ref, path: resolved.path, bytes: stat.size });
    } catch {
      log.warn('persisted-result materialization failed', { phase: 'read' });
      return error(
        'E_RESULT_MATERIALIZE_READ',
        'The persisted result could not be read. Re-run the original tool to regenerate the data.',
      );
    }
  }

  const created: string[] = [];
  let release: (() => void) | undefined;
  try {
    await fs.promises.mkdir(opts.materializeDir, { recursive: true });
    const root = await fs.promises.realpath(path.resolve(opts.materializeDir));
    // Select and publish copies under one session-root lock. Rollback also
    // holds the lock so another batch cannot reuse files about to be removed.
    release = await fileEditLock(root).acquire();
    let existingNames: Set<string> | undefined;
    const listNames = async (): Promise<Set<string>> => (
      existingNames ??= new Set(await fs.promises.readdir(root))
    );
    const files: Array<{ ref: string; path: string; bytes: number; encoding: 'utf8' }> = [];
    for (const source of sources) {
      const { destination, reusable } = await selectMaterializedCopy(root, source, listNames);
      if (!isInside(root, destination)) {
        throw new Error('materialized result path escaped its session root');
      }
      if (!reusable) {
        await fs.promises.copyFile(source.path, destination, fs.constants.COPYFILE_EXCL);
        created.push(destination);
        existingNames?.add(path.basename(destination));
      }
      files.push({ ref: source.ref, path: destination, bytes: source.bytes, encoding: 'utf8' });
    }
    return { content: JSON.stringify({ files, dataContract: {
      sourceBytes: 'unchanged',
      validation: 'not-performed',
      calculation: 'Validate required container structure and operand types before arithmetic; field presence alone is insufficient. '
        + 'Missing/null containers are not empty collections, and missing/null operands are not zero. '
        + 'Use only defaults explicitly defined by the task\'s rules.',
    } }) };
  } catch {
    log.warn('persisted-result materialization failed', { phase: 'write' });
    for (const file of created) {
      try { await fs.promises.unlink(file); } catch { /* best-effort rollback */ }
    }
    return error(
      'E_RESULT_MATERIALIZE_WRITE',
      'The persisted result could not be materialized. Retry once or use search/read instead.',
    );
  } finally {
    release?.();
  }
}

function createQueryTool(opts: ToolResultToolsOpts): AgentTool {
  return {
    // Internal executor used only by the canonical tool_result action.
    name: 'tool_result_query',
    description: 'Compute a bounded deterministic aggregate over a persisted tool result.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        queries: { type: 'array', minItems: 1, maxItems: TOOL_RESULT_BATCH_MAX_ITEMS },
      },
      required: ['queries'],
    },
    async execute(input, ctx) {
      const ledger = readLedger(ctx, opts);
      const batch = batchItems(input, 'queries');
      if (batch.error) return batch.error;
      const worker = opts.queryExecutor ? null : new PersistedToolResultQueryWorker();
      const queryExecutor = opts.queryExecutor ?? worker!.query.bind(worker);
      try {
        return await executeBatch(batch.items, ledger, (item, maxOutputTokens) =>
          executeQueryItem(opts, item, ledger, maxOutputTokens, queryExecutor, ctx.signal), String(input.notice ?? ''));
      } finally {
        try {
          await worker?.dispose();
        } catch {
          log.warn('persisted-result query worker cleanup failed', { phase: 'terminate' });
        }
      }
    },
  };
}

function createSearchTool(opts: ToolResultToolsOpts): AgentTool {
  return {
    name: 'tool_result_search',
    description: 'Search an oversized tool result referenced by a prior <persisted-output ref="..."> marker. Never use a tool-call ID such as call_... as a result ref.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        queries: {
          type: 'array',
          minItems: 1,
          maxItems: TOOL_RESULT_BATCH_MAX_ITEMS,
          description: 'One to eight searches sharing a 4K-token round budget. Each item contains an opaque ref and a narrow query.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ref: {
                type: 'string',
                pattern: TOOL_RESULT_REF_SCHEMA_PATTERN,
                description: TOOL_RESULT_REF_DESCRIPTION,
              },
              query: { type: 'string' },
            },
            required: ['ref', 'query'],
          },
        },
      },
      required: ['queries'],
    },
    async execute(input, ctx) {
      const ledger = readLedger(ctx, opts);
      const batch = batchItems(input, 'queries');
      if (batch.error) return batch.error;
      return executeBatch(batch.items, ledger, (item, maxOutputTokens) =>
        executeSearchItem(opts, item, ledger, maxOutputTokens), String(input.notice ?? ''), 'query');
    },
  };
}

function createReadChunkTool(opts: ToolResultToolsOpts): AgentTool {
  return {
    name: 'tool_result_read_chunk',
    description: 'Read exact chunks from an oversized tool result referenced by a prior <persisted-output ref="..."> marker. Never use a tool-call ID such as call_... as a result ref.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chunks: {
          type: 'array',
          minItems: 1,
          maxItems: TOOL_RESULT_BATCH_MAX_ITEMS,
          description: 'One to eight exact reads sharing the ordinary result and model-step budgets. Each item contains ref, cursor, and optional maxTokens.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ref: {
                type: 'string',
                pattern: TOOL_RESULT_REF_SCHEMA_PATTERN,
                description: TOOL_RESULT_REF_DESCRIPTION,
              },
              cursor: { type: 'number' },
              maxTokens: { type: 'number' },
            },
            required: ['ref', 'cursor'],
          },
        },
      },
      required: ['chunks'],
    },
    async execute(input, ctx) {
      const ledger = readLedger(ctx, opts);
      const batch = batchItems(input, 'chunks');
      if (batch.error) return batch.error;
      return executeBatch(batch.items, ledger, (item, maxOutputTokens) =>
        executeReadChunkItem(opts, item, ledger, maxOutputTokens), String(input.notice ?? ''));
    },
  };
}

type RetrievalItemResult = Pick<ToolResult, 'content' | 'isError' | 'observations'>;

function batchItems(
  input: Record<string, unknown>,
  batchKey: 'queries' | 'chunks' | 'requests',
): { items: Record<string, unknown>[]; error?: never } | { items?: never; error: RetrievalItemResult } {
  const rawBatch = input[batchKey];
  if (!Array.isArray(rawBatch) || rawBatch.length < 1 || rawBatch.length > TOOL_RESULT_BATCH_MAX_ITEMS) {
    return { error: error('E_BAD_INPUT', `\`${batchKey}\` must contain 1-${TOOL_RESULT_BATCH_MAX_ITEMS} requests.`) };
  }
  return { items: rawBatch.map((item) => item && typeof item === 'object' && !Array.isArray(item)
    ? item as Record<string, unknown> : {}) };
}

async function executeBatch(
  items: Record<string, unknown>[],
  ledger: ToolResultReadLedger | null,
  executeItem: (
    item: Record<string, unknown>,
    maxOutputTokens: number,
  ) => RetrievalItemResult | Promise<RetrievalItemResult>,
  notice = '',
  budgetRetry: 'source cursor' | 'query' = 'source cursor',
): Promise<RetrievalItemResult> {
  const outputs: string[] = [];
  let successes = 0;
  const failures: Array<{ index: number; code: string }> = [];
  let remainingOutputTokens = Math.min(
    TOOL_RESULT_ROUND_MAX_TOKENS,
    ledger?.remainingTokens ?? TOOL_RESULT_ROUND_MAX_TOKENS,
  );
  const noticeTokens = estimateToolResultTokens(notice);
  remainingOutputTokens = Math.max(0, remainingOutputTokens - estimateToolResultTokens(`\n<retrieval-batch next_request="done"/>`) - noticeTokens);
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const separatorTokens = outputs.length ? estimateToolResultTokens('\n') : 0;
    const itemBudget = Math.max(0, remainingOutputTokens - separatorTokens);
    if (itemBudget < 128) break;
    const result = await executeItem(item, itemBudget);
    // Inspect the owning item's status before rendering/truncation. Source
    // excerpts may themselves quote tool-error text; those are not failures.
    if (result.isError) failures.push({ index,
      code: /^<tool-error code="([A-Z][A-Z0-9_]{0,63})">/.exec(result.content)?.[1]
        ?? 'E_RESULT_ITEM_FAILED' });
    const content = prefixWithinTokenBudget(result.content, itemBudget);
    outputs.push(content);
    remainingOutputTokens = Math.max(
      0,
      remainingOutputTokens - separatorTokens - estimateToolResultTokens(content),
    );
    if (!result.isError) successes++;
  }
  const observations = { resultRetrievalBatch: {
    requested: items.length, attempted: outputs.length, succeeded: successes,
    failed: failures.length, skipped: items.length - outputs.length, failures,
  } };
  if (notice && ledger) ledger.remainingTokens = Math.max(0, ledger.remainingTokens - noticeTokens);
  if (!outputs.length) {
    const result = budgetError(budgetRetry);
    return { ...result, content: notice ? `${result.content}\n${notice.trimEnd()}` : result.content, observations };
  }
  return {
    content: outputs.join('\n') + '\n' + notice + `<retrieval-batch next_request="${outputs.length < items.length ? outputs.length : 'done'}"/>`,
    observations,
    ...(successes === 0 ? { isError: true as const } : {}),
  };
}

async function executeQueryItem(
  opts: ToolResultToolsOpts,
  input: Record<string, unknown>,
  ledger: ToolResultReadLedger | null,
  maxOutputTokens: number,
  queryExecutor: PersistedToolResultQueryExecutor,
  signal?: AbortSignal,
): Promise<RetrievalItemResult> {
  const ref = String(input.ref || '').trim();
  const operation = String(input.operation || '').trim() as ToolResultAggregateRequest['operation'];
  if (!ref || !operation) return error('E_BAD_INPUT', '`ref` and `operation` are required.');
  const resolved = resolveToolResultRef(opts.toolResultsDir, ref);
  if (resolved.ok === false) return error(resolved.code, resolved.message);
  const request: ToolResultAggregateRequest = {
    operation,
    ...(typeof input.dataset === 'string' ? { dataset: input.dataset } : {}),
    ...(typeof input.explode === 'string' ? { explode: input.explode } : {}),
    ...(typeof input.field === 'string' ? { field: input.field } : {}),
    ...(Array.isArray(input.filters) ? {
      filters: input.filters.map((filter) => (
        filter && typeof filter === 'object' && !Array.isArray(filter)
          ? filter as ToolResultQueryFilter
          : { field: '', op: 'eq' }
      )),
    } : {}),
    ...(Array.isArray(input.group_by) ? { groupBy: input.group_by.map(String) } : {}),
    ...(input.order === 'asc' || input.order === 'desc' ? { order: input.order } : {}),
    ...(input.limit !== undefined ? { limit: Number(input.limit) } : {}),
    ...(typeof input.match === 'string' ? { match: input.match } : {}),
    ...(input.count_unit === 'matching_lines' || input.count_unit === 'occurrences'
      ? { countUnit: input.count_unit }
      : {}),
  };
  const key = `${ledger?.epoch ?? 0}:query:${ref}:${canonicalAggregateRequest(request)}`;
  const duplicate = rejectDuplicate(ledger, key);
  if (duplicate) return duplicate;
  const budget = availableBudget(ledger, Math.min(TOOL_RESULT_SEARCH_MAX_TOKENS, maxOutputTokens));
  if (budget < 128) return budgetError();

  let content: string;
  try {
    const result = await queryExecutor(resolved.path, request, signal);
    if (result.ok === false) return error(result.code, result.message);
    content = renderAggregateResult(ref, request, result, budget);
  } catch (queryError) {
    if (signal?.aborted || isQueryAbortError(queryError)) throw queryError;
    log.warn('persisted-result query failed', { phase: 'read_or_worker' });
    return error(
      'E_RESULT_QUERY_READ',
      'The persisted result could not be read for querying. Use a different retained result ref; retrieval does not rerun the original tool.',
    );
  }
  commitRead(ledger, key, estimateToolResultTokens(content));
  return { content };
}

function queryTooLargeResult(): Extract<ToolResultAggregateResult, { ok: false }> {
  return {
    ok: false,
    code: 'E_RESULT_QUERY_TOO_LARGE',
    message: TOOL_RESULT_QUERY_TOO_LARGE_MESSAGE,
  };
}

function queryAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Persisted-result query aborted.'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
}

function throwIfQueryAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw queryAbortError(signal);
}

function isQueryAbortError(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const errorValue = value as { name?: unknown; code?: unknown };
  return errorValue.name === 'AbortError' || errorValue.code === 'ABORT_ERR';
}

function renderAggregateResult(
  ref: string,
  request: ToolResultAggregateRequest,
  result: Extract<ReturnType<typeof aggregateToolResultData>, { ok: true }>,
  budget: number,
): string {
  const render = (rows: typeof result.rows, truncated: boolean): string => (
    `<tool-result-query ref="${escapeAttr(ref)}" operation="${escapeAttr(request.operation)}" dataset="${escapeAttr(result.dataset)}" `
    + `${request.explode ? `explode="${escapeAttr(request.explode)}" ` : ''}`
    + `source_type="${escapeAttr(result.kind)}" unit="${escapeAttr(result.unit)}" scanned="${result.scanned}" matched="${result.matched}" groups="${result.groups}" truncated="${truncated ? 'true' : 'false'}">\n`
    + `${JSON.stringify(rows)}\n`
    + '</tool-result-query>'
  );
  let rows = result.rows;
  let output = render(rows, result.truncated);
  while (rows.length > 1 && estimateToolResultTokens(output) > budget) {
    rows = rows.slice(0, Math.ceil(rows.length / 2));
    output = render(rows, true);
  }
  if (estimateToolResultTokens(output) > budget) output = render([], true);
  return prefixWithinTokenBudget(output, budget);
}

function canonicalAggregateRequest(request: ToolResultAggregateRequest): string {
  return JSON.stringify({
    operation: request.operation,
    dataset: request.dataset || '',
    explode: request.explode || '',
    field: request.field || '',
    filters: request.filters || [],
    groupBy: request.groupBy || [],
    order: request.order || 'desc',
    limit: request.limit || 20,
    match: request.match || '',
    countUnit: request.countUnit || '',
  });
}

function executeSearchItem(
  opts: ToolResultToolsOpts,
  input: Record<string, unknown>,
  ledger: ToolResultReadLedger | null,
  maxOutputTokens: number,
): RetrievalItemResult {
  const ref = String(input.ref || '').trim();
  const query = String(input.query || '').trim();
  if (!ref || !query) return error('E_BAD_INPUT', '`ref` and `query` are required.');
  if (estimateToolResultTokens(query) > 256) {
    return error('E_BAD_INPUT', '`query` must be a narrow search expression under 256 estimated tokens.');
  }
  const resolved = resolveToolResultRef(opts.toolResultsDir, ref);
  if (resolved.ok === false) return error(resolved.code, resolved.message);

  const key = `${ledger?.epoch ?? 0}:search:${ref}:${canonicalSearchQuery(query)}`;
  const duplicate = rejectDuplicate(ledger, key);
  if (duplicate) return duplicate;
  const budget = availableBudget(ledger, Math.min(TOOL_RESULT_SEARCH_MAX_TOKENS, maxOutputTokens));
  if (budget < 128) return budgetError('query');

  const output = searchResultFile(resolved.path, ref, query, budget);
  if (output === null) return budgetError('query');
  commitRead(ledger, key, estimateToolResultTokens(output));
  return { content: output };
}

/** Shared exact reader for authorized historical execution records. The
 * caller owns admission; this returns a source range, never another spill. */
type ReadChunkPresentation = {
  continuation?: (cursor: number | 'done') => string;
  history?: { recordId: string; toolCallId: string };
};

export function readToolResultExcerpt(toolResultsDir: string, ref: string, cursor: number, budget: number, ctx: ToolContext, presentation?: ReadChunkPresentation): ToolResult {
  const opts = { toolResultsDir, materializeDir: toolResultsDir, isProgrammaticToolCallContext: () => false };
  return executeReadChunkItem(opts, { ref, cursor, maxTokens: budget }, readLedger(ctx, opts), budget, presentation);
}

function executeReadChunkItem(
  opts: ToolResultToolsOpts,
  input: Record<string, unknown>,
  ledger: ToolResultReadLedger | null,
  maxOutputTokens: number,
  presentation?: ReadChunkPresentation,
): RetrievalItemResult {
  const ref = String(input.ref || '').trim();
  const cursor = Number(input.cursor);
  if (!ref || !Number.isInteger(cursor) || cursor < 0) {
    return error('E_BAD_INPUT', '`ref` and a non-negative integer `cursor` are required.');
  }
  const resolved = resolveToolResultRef(opts.toolResultsDir, ref);
  if (resolved.ok === false) return error(resolved.code, resolved.message);

  const key = `${ledger?.epoch ?? 0}:chunk:${ref}:${cursor}`;
  const duplicate = rejectDuplicate(ledger, key);
  if (duplicate) return duplicate;
  const requested = Number.isFinite(Number(input.maxTokens))
    ? Math.trunc(Number(input.maxTokens))
    : TOOL_RESULT_CHUNK_DEFAULT_TOKENS;
  const perCall = clamp(requested, 256, TOOL_RESULT_CHUNK_MAX_TOKENS);
  const budget = availableBudget(ledger, Math.min(perCall, maxOutputTokens));
  if (budget < 128) return budgetError();

  const source = resultCharacterIndex(resolved.path);
  const totalChars = source.totalChars;
  const candidate = readIndexedCharacterRange(resolved.path, source, cursor, cursor + budget * 4);
  if (cursor > totalChars) {
    return error('E_RESULT_CURSOR_RANGE', `cursor ${cursor} exceeds total_chars ${totalChars}.`);
  }
  const { continuation, history } = presentation ?? {};
  const tag = history ? 'history-tool-output' : 'tool-result-chunk';
  const identity = history
    ? `record_id="${escapeAttr(history.recordId)}" tool_call_id="${escapeAttr(history.toolCallId)}"`
    : `ref="${escapeAttr(ref)}"`;
  const emptyEnvelope =
    `<${tag} ${identity} total_chars="${totalChars}" covered="${cursor}-${cursor}" next_cursor="done">\n\n` +
    `</${tag}>` + (continuation?.('done') ?? '');
  const payloadBudget = budget - estimateToolResultTokens(emptyEnvelope);
  if (payloadBudget < 64) return budgetError();
  // The cursor/end attributes grow with the selected payload, so reserving
  // an envelope built with `covered="cursor-cursor"` can be one or two
  // tokens short once real offsets are inserted. Bound the FINAL envelope,
  // not only its text payload, so the ordinary per-result ceiling is a
  // strict invariant rather than an approximate one.
  const payloadCandidate = prefixWithinTokenBudget(candidate, payloadBudget);
  const render = (text: string): string => {
    const end = cursor + text.length;
    const next = end < totalChars ? String(end) : 'done';
    return (
      `<${tag} ${identity} total_chars="${totalChars}" covered="${cursor}-${end}" next_cursor="${next}">\n` +
      `${text}\n` +
      `</${tag}>` + (continuation?.(end < totalChars ? end : 'done') ?? '')
    );
  };
  let lo = 0;
  let hi = payloadCandidate.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateToolResultTokens(render(payloadCandidate.slice(0, mid))) <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && /[\uD800-\uDBFF]/.test(payloadCandidate[lo - 1])) lo--;
  const output = render(payloadCandidate.slice(0, lo));
  commitRead(ledger, key, estimateToolResultTokens(output));
  return { content: output };
}

export function resolveToolResultRef(
  toolResultsDir: string,
  ref: string,
): { ok: true; path: string } | { ok: false; code: string; message: string } {
  // Accept legacy 64-bit refs plus the current full SHA-256 refs. New writes
  // always use 64 hex chars; compatibility here keeps existing conversations
  // and persisted markers readable after upgrade. Validate that persisted
  // shape before diagnosing bare `call_...` IDs: connector results are
  // legitimately named `call_connector_tool.<hash>`.
  if (!TOOL_RESULT_REF_RE.test(ref)) {
    if (/^call[_-]/i.test(ref)) {
      return {
        ok: false,
        code: 'E_RESULT_REF_NOT_PERSISTED',
        message:
          'A tool-call ID is not a persisted-output ref. Use only the opaque ref from '
          + '<persisted-output ref="...">; otherwise read the task file/ledger directly.',
      };
    }
    return { ok: false, code: 'E_RESULT_REF_INVALID', message: 'Invalid tool-result ref.' };
  }
  const root = path.resolve(toolResultsDir);
  const candidate = path.resolve(root, `${ref}.txt`);
  if (!isInside(root, candidate)) {
    return { ok: false, code: 'E_RESULT_REF_SCOPE', message: 'Tool-result ref resolves outside the active session.' };
  }
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(candidate);
    if (!isInside(realRoot, real)) {
      return { ok: false, code: 'E_RESULT_REF_SCOPE', message: 'Tool-result ref resolves outside the active session.' };
    }
    if (!fs.statSync(real).isFile()) {
      return { ok: false, code: 'E_RESULT_REF_NOT_FILE', message: 'Tool-result ref is not a regular file.' };
    }
    return { ok: true, path: real };
  } catch {
    return {
      ok: false,
      code: 'E_RESULT_REF_MISSING',
      message: 'The retained result is unavailable (missing, expired under an older retention policy, or never captured). Retrieval does not rerun the original tool.',
    };
  }
}

const searchLocale = new Intl.Locale(new Intl.DateTimeFormat().resolvedOptions().locale);
const searchCaseSegmenter = ['az', 'lt', 'tr'].includes(searchLocale.language)
  ? new Intl.Segmenter(searchLocale, { granularity: 'grapheme' })
  : undefined;

function lowercaseSourceOffsets(source: string, lowercaseLength: number): { starts: Uint32Array; ends: Uint32Array } {
  const starts = new Uint32Array(lowercaseLength);
  const ends = new Uint32Array(lowercaseLength);
  // Tailored casing can add or consume a combining mark next to a letter.
  // Default Unicode casing only needs code points to recover the lengths.
  const segments = searchCaseSegmenter?.segment(source) ?? source;
  let sourceOffset = 0;
  let lowerOffset = 0;
  for (const part of segments) {
    const segment = typeof part === 'string' ? part : part.segment;
    const length = (searchCaseSegmenter ? segment.toLocaleLowerCase(searchLocale) : segment.toLowerCase()).length;
    const sourceEnd = sourceOffset + segment.length;
    for (let i = 0; i < length; i++) {
      starts[lowerOffset + i] = length === segment.length ? sourceOffset + i : sourceOffset;
      ends[lowerOffset + i] = length === segment.length ? sourceOffset + i + 1 : sourceEnd;
    }
    sourceOffset = sourceEnd;
    lowerOffset += length;
  }
  return { starts, ends };
}

function searchResultFile(filePath: string, ref: string, query: string, budget: number): string | null {
  const terms = Array.from(new Set(
    normalizeQuery(query).match(/[\p{L}\p{N}_-]{2,}/gu) || [normalizeQuery(query)],
  )).filter(Boolean).slice(0, 12);
  const ranges: Array<{ start: number; end: number; score: number; matchStart: number; matchText: string }> = [];
  const foundByTerm = new Map(terms.map((term) => [term, 0]));
  const overlapChars = Math.max(0, ...terms.map((term) => term.length - 1));
  let carry = '';
  const totalChars = scanUtf8File(filePath, (text, chunkStart) => {
    const window = carry + text;
    const windowStart = chunkStart - carry.length;
    const lower = window.toLocaleLowerCase();
    let originalOffsets: ReturnType<typeof lowercaseSourceOffsets> | undefined;
    for (const term of terms) {
      let found = foundByTerm.get(term) ?? 0;
      if (found >= 20) continue;
      let from = 0;
      while (from < lower.length && found < 20) {
        const index = lower.indexOf(term, from);
        if (index < 0) break;
        if (lower.length !== window.length) {
          originalOffsets ??= lowercaseSourceOffsets(window, lower.length);
        }
        const lastIndex = index + term.length - 1;
        const matchStart = windowStart + (originalOffsets?.starts[index] ?? index);
        const matchEnd = windowStart + (originalOffsets?.ends[lastIndex] ?? lastIndex + 1);
        // Matches wholly inside carry were emitted with the prior chunk.
        if (matchEnd > chunkStart) {
          ranges.push({
            start: Math.max(0, matchStart - 500),
            end: matchEnd + 1_000,
            score: term.length,
            matchStart,
            matchText: window.slice(matchStart - windowStart, matchEnd - windowStart),
          });
          found++;
        }
        from = index + Math.max(1, term.length);
      }
      foundByTerm.set(term, found);
    }
    if (overlapChars > 0 && lower.length < window.length) {
      // A contracted suffix can contain more source units than the overlap.
      originalOffsets ??= lowercaseSourceOffsets(window, lower.length);
      const carryStart = originalOffsets.starts[Math.max(0, lower.length - overlapChars)] ?? 0;
      carry = window.slice(Math.min(carryStart, Math.max(0, window.length - overlapChars)));
    } else {
      carry = overlapChars ? window.slice(-overlapChars) : '';
    }
  });
  for (const range of ranges) range.end = Math.min(totalChars, range.end);
  ranges.sort((a, b) => b.score - a.score || a.start - b.start);
  const header = `<tool-result-search ref="${escapeAttr(ref)}" query="${escapeAttr(query)}" total_chars="${totalChars}"`;
  const closing = '</tool-result-search>';
  if (!ranges.length) {
    const output = `${header} matches="0">\nNo matching text found. Refine the query; do not scan the whole result.\n${closing}`;
    return estimateToolResultTokens(output) <= budget ? output : null;
  }

  const selected: Array<{ start: number; end: number }> = [];
  const pieces: string[] = [];
  const renderResult = (matches: string[]) =>
    [`${header} matches="${matches.length}">`, ...matches, closing].join('\n');
  const renderMatch = (start: number, text: string) =>
    `<match covered="${start}-${start + text.length}">\n${text}\n</match>`;
  const fits = (piece: string) => estimateToolResultTokens(renderResult([...pieces, piece])) <= budget;
  let fileIndex: ResultCharacterIndex | undefined;
  for (const range of ranges) {
    if (selected.some((s) => range.start < s.end && range.end > s.start)) continue;
    const match = renderMatch(range.matchStart, range.matchText);
    if (!fits(match)) continue;

    fileIndex ??= resultCharacterIndex(filePath);
    const excerpt = readIndexedCharacterRange(filePath, fileIndex, range.start, range.end);
    const full = renderMatch(range.start, excerpt);
    let piece = full;
    if (!fits(full)) {
      // Keep the complete hit and spend the remaining budget on nearby context.
      const from = range.matchStart - range.start;
      const to = from + range.matchText.length;
      let low = 0;
      let high = Math.max(from, excerpt.length - to);
      piece = match;
      while (low < high) {
        const context = Math.ceil((low + high) / 2);
        const start = Math.max(0, from - context);
        const candidate = renderMatch(range.start + start, excerpt.slice(start, to + context));
        if (fits(candidate)) {
          low = context;
          piece = candidate;
        } else {
          high = context - 1;
        }
      }
    }
    pieces.push(piece);
    selected.push(range);
    if (pieces.length === 3) break;
  }
  return pieces.length ? renderResult(pieces) : null;
}

/** Decode a Result Store file incrementally. `chunkStart` and the returned
 * total use JavaScript UTF-16 character cursors, matching String#slice and the
 * public cursor contract, while resident memory stays bounded by one 64KB
 * byte buffer plus whatever the callback deliberately retains. */
type ResultCharacterIndex = { stamp: string; totalChars: number; points: Array<{ char: number; byte: number }> };
const resultCharacterIndexes = new Map<string, ResultCharacterIndex>();
function resultStamp(file: string): string {
  const stat = fs.statSync(file);
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}
function resultCharacterIndex(file: string): ResultCharacterIndex {
  const existing = resultCharacterIndexes.get(file);
  if (existing?.stamp === resultStamp(file)) return existing;
  scanUtf8File(file, () => {});
  return resultCharacterIndexes.get(file)!;
}
function readIndexedCharacterRange(file: string, index: ResultCharacterIndex, start: number, end: number): string {
  if (start >= index.totalChars) return '';
  let low = 0, high = index.points.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (index.points[mid].char <= start) low = mid; else high = mid - 1;
  }
  const point = index.points[low];
  const fd = fs.openSync(file, 'r');
  const decoder = new StringDecoder('utf8');
  const bytes = Buffer.allocUnsafe(TOOL_RESULT_FILE_SCAN_BYTES);
  let byte = point.byte, char = point.char;
  const pieces: string[] = [];
  try {
    while (char < end) {
      const count = fs.readSync(fd, bytes, 0, bytes.length, byte);
      if (!count) break;
      byte += count;
      const text = decoder.write(bytes.subarray(0, count));
      if (char + text.length > start) pieces.push(text.slice(Math.max(0, start - char), Math.max(0, end - char)));
      char += text.length;
    }
    if (resultStamp(file) !== index.stamp) throw new Error('Stored result changed during retrieval; retry the original ref.');
    return pieces.join('');
  } finally { fs.closeSync(fd); }
}

function scanUtf8File(
  filePath: string,
  onText: (text: string, chunkStart: number) => void,
): number {
  const fd = fs.openSync(filePath, 'r');
  const decoder = new StringDecoder('utf8');
  const bytes = Buffer.allocUnsafe(TOOL_RESULT_FILE_SCAN_BYTES);
  let chars = 0;
  let byte = 0;
  const stamp = resultStamp(filePath);
  const points: ResultCharacterIndex['points'] = [];
  const emit = (text: string) => {
    if (!text) return;
    const start = chars;
    points.push({ char: start, byte });
    byte += Buffer.byteLength(text);
    chars += text.length;
    onText(text, start);
  };
  try {
    while (true) {
      const read = fs.readSync(fd, bytes, 0, bytes.length, null);
      if (!read) break;
      emit(decoder.write(bytes.subarray(0, read)));
    }
    emit(decoder.end());
  } finally {
    fs.closeSync(fd);
  }
  if (resultStamp(filePath) !== stamp) throw new Error('Stored result changed during retrieval; retry the original ref.');
  if (resultCharacterIndexes.size >= 32) resultCharacterIndexes.delete(resultCharacterIndexes.keys().next().value!);
  resultCharacterIndexes.set(filePath, { stamp, totalChars: chars, points: points.length ? points : [{ char: 0, byte: 0 }] });
  return chars;
}

function readLedger(ctx: ToolContext, opts: ToolResultToolsOpts): ToolResultReadLedger | null {
  // Program child results stay inside the isolated runtime and are governed
  // by run_program's call/result/wall-clock limits. Do not charge those bytes
  // to the model-facing shared inline ledger; only run_program's final compact
  // output crosses into conversation context.
  if (opts.isProgrammaticToolCallContext(ctx)) return null;
  const value = ctx.state.toolResultReadLedger;
  if (!value || typeof value !== 'object') return null;
  const record = value as Partial<ToolResultReadLedger>;
  if (!(record.readKeys instanceof Set) || !Number.isFinite(record.remainingTokens)) return null;
  return record as ToolResultReadLedger;
}

function rejectDuplicate(ledger: ToolResultReadLedger | null, key: string): ReturnType<typeof error> | null {
  if (!ledger?.readKeys.has(key)) return null;
  return error(
    'E_RESULT_CHUNK_ALREADY_READ',
    'This result range/query was already read in the current compaction epoch. Reuse the prior observation or request a different narrow range/query.',
  );
}

function availableBudget(ledger: ToolResultReadLedger | null, requested: number): number {
  return Math.max(0, Math.min(requested, ledger?.remainingTokens ?? TOOL_RESULT_ROUND_MAX_TOKENS));
}

function commitRead(ledger: ToolResultReadLedger | null, key: string, usedTokens: number): void {
  if (!ledger) return;
  ledger.readKeys.add(key);
  ledger.remainingTokens = Math.max(0, ledger.remainingTokens - usedTokens);
}

function budgetError(retry: 'source cursor' | 'query' = 'source cursor'): ReturnType<typeof error> {
  return error(
    'E_RESULT_READ_BUDGET',
    retry === 'query'
      ? 'The available tool-result budget cannot fit a complete search result. Retry the same query when budget is available.'
      : 'The available tool-result budget is exhausted. No source data was read. Retry the same source cursor when budget is available.',
  );
}

function error(code: string, message: string): { content: string; isError: true } {
  if (code === 'E_BAD_INPUT') return { content: parameterErrorContent(message), isError: true };
  return { content: `<tool-error code="${code}">${message}</tool-error>`, isError: true };
}

function prefixWithinTokenBudget(text: string, maxTokens: number): string {
  if (estimateToolResultTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateToolResultTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

function normalizeQuery(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

/** Search matching already treats whitespace-separated terms as an unordered
 * OR-set, so the duplicate key should do the same. This prevents a model from
 * spending another round merely by changing term order/case/spacing. */
function canonicalSearchQuery(value: string): string {
  const normalized = normalizeQuery(value);
  const terms = normalized.match(/[\p{L}\p{N}_-]{2,}/gu);
  return terms?.length
    ? Array.from(new Set(terms)).sort().join(' ')
    : normalized;
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
