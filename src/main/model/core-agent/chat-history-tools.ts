import { defaultNumericRange } from '../../../../bin/tool-input-compat.cjs';
import { readToolResultExcerpt } from './tool-result-tools';
import { hasHistoryProcess, historyMessageIndex, historyMessages, historyProcessTextAt, historyRecordText, historyRunTimingSummary,
  historyToolResultSource, isVisibleHistoryRecord, matchesPredecessorHistoryRecord, predecessorProducedFiles, type PredecessorHistoryRecord } from '../../features/chat-history-records';
import { withRetrievalBudget, RETRIEVAL_OUTPUT_BUDGET_KEY, DEFAULT_INLINE_RESULT_TOKENS, boundedRetrievalText, estimateToolResultTokens } from '../../util/tool-result-cap';
/**
 * Conversation-history tools injected into main-conversation runners.
 *
 * In project conversations, chat history is a first-class continuity source
 * when the current request depends on earlier project work. Library files
 * remain authoritative for durable facts and documents.
 */

import type { AgentTool, ToolContext } from '#core-agent';
import * as fs from 'node:fs';
import { safeId } from '../../storage';
import { conversationMessageReadFile } from '../../util/project-layout';
import * as chats from '../../features/chats';
import * as search from '../../features/search';
import * as projectTasks from '../../features/project_tasks';
import * as autoTasks from '../../features/auto_tasks';
import { z } from 'zod';

const historyContract = require('../../../../bin/chat-history-contract.cjs');

export interface ChatHistoryToolsOpts {
  reflection?: {
    agentId: string;
    windows: readonly import('../../features/reflection-transcript').ReflectionWindow[];
    unavailable?: () => void;
  };
  userId: string;
  isProgrammaticToolCallContext?: (ctx: ToolContext) => boolean;
  currentCid?: string;
  /** Stable id of the message that triggered this run. Current-scope reads
   * stop strictly before it so a tool cannot observe concurrent/future rows. */
  currentMessageId?: string;
  /** Body-only exact reads of deliveries already handed to this turn. */
  predecessorHistoryRecords?: readonly PredecessorHistoryRecord[];
  projectId?: string;
  /** Host-authoritative capability boundary. Group Agents and CLI Agents pass
   * only `current`; Commander passes all three scopes. */
  allowedScopes?: readonly ChatHistoryScope[];
  /** Scope used when a call names none. Named Agents keep `current` even
   *  where `project` is also allowed (requester-confirmed 2026-11-27). */
  defaultScope?: ChatHistoryScope;
  /** Commander inside a project: offer `list` over `projectId`'s
   *  conversations (requester-confirmed 2026-11-26). */
  listProjectConversations?: boolean;
}

export type ChatHistoryScope = 'current' | 'project' | 'all';

const MAX_SEARCH_K = 15;
const DEFAULT_SEARCH_K = 6;
const MAX_HITS_PER_CONVERSATION = 2;
const MAX_READ_WINDOW = 10;
const DEFAULT_READ_WINDOW = 3;
const MAX_LATEST_MESSAGES = 30;
const DEFAULT_LATEST_MESSAGES = 10;
const MAX_CURRENT_SEARCH_CANDIDATES = 200;
const SCORE_EPSILON = 0.1;

type ChatReadPage = {
  msgIndex?: number;
  window?: number;
  limit?: number;
  beforeMsgIndex?: number;
  fromMsgIndex?: number;
};

type ChatReadPageResult =
  | { page: ChatReadPage; error?: never }
  | { page?: never; error: string };

/** Parse the selected current message-page shape. */
function parseChatReadPage(input: Record<string, unknown>): ChatReadPageResult {
  const rawPage = input.page;
  if (rawPage !== undefined) {
    if (!rawPage || typeof rawPage !== 'object' || Array.isArray(rawPage)) {
      return { error: '`page` must be an object with mode, and index when required' };
    }
    const page = rawPage as Record<string, unknown>;
    const mode = page.mode;
    const hasCount = page.count !== undefined;
    if (mode !== 'latest' && mode !== 'around' && mode !== 'before' && mode !== 'from') {
      return { error: '`page.mode` must be "latest", "around", "before", or "from"' };
    }
    if (hasCount && !Number.isInteger(page.count)) {
      return { error: '`page.count` must be a non-negative integer' };
    }
    const count = defaultNumericRange(page.count, undefined, mode === 'around' ? 0 : 1,
      mode === 'around' ? MAX_READ_WINDOW : mode === 'from' ? Number.MAX_SAFE_INTEGER : MAX_LATEST_MESSAGES) as number | undefined;
    if (mode === 'latest') return { page: { ...(count !== undefined ? { limit: count } : {}) } };
    if (!Number.isInteger(page.index) || Number(page.index) < 0) {
      return { error: `\`page.index\` must be a non-negative integer for mode "${mode}"` };
    }
    const index = Number(page.index);
    if (mode === 'from') return { page: { fromMsgIndex: index, ...(count !== undefined ? { limit: count } : {}) } };
    return mode === 'around'
      ? { page: { msgIndex: index, ...(count !== undefined ? { window: count } : {}) } }
      : { page: { beforeMsgIndex: index, ...(count !== undefined ? { limit: count } : {}) } };
  }

  return { page: {} };
}

function previewOf(text: unknown): string {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function attrOf(text: unknown): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(value ?? fallback));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function messageText(msg: chats.MessageRecord): string {
  const m = msg as chats.MessageRecord & { content?: unknown };
  if (typeof m.text === 'string') return m.text;
  if (typeof m.content === 'string') return m.content;
  return '';
}

function messageActor(msg: chats.MessageRecord): string {
  const m = msg as chats.MessageRecord & { role?: string };
  return m.from || m.role || '';
}

function messageTime(msg: chats.MessageRecord): string {
  const m = msg as chats.MessageRecord & { time?: string };
  return m.ts || m.time || '';
}

type IndexedMessage = {
  index: number;
  message: chats.MessageRecord;
};

/** Reuse the current-turn boundary only while its source revision is unchanged.
 * Sync can rewrite/reorder the log even when the triggering id stays stable. */
const MAX_CACHED_BOUNDARIES = 64;
type CurrentBoundary = { index: number; source: string };
const currentBoundaryCache = new Map<string, CurrentBoundary>();

function currentBoundarySource(userId: string, cid: string): string | undefined {
  const file = conversationMessageReadFile(userId, cid);
  try {
    const stat = fs.statSync(file);
    return JSON.stringify([file, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function cachedCurrentBoundaryIndex(
  userId: string,
  cid: string,
  currentMessageId: string | undefined,
): Promise<CurrentBoundary | undefined> {
  if (!currentMessageId) return undefined;
  const key = `${userId}\u0000${cid}\u0000${currentMessageId}`;
  const source = currentBoundarySource(userId, cid);
  const cached = currentBoundaryCache.get(key);
  if (cached && cached.source === source) return cached;
  currentBoundaryCache.delete(key);
  if (!source) return undefined;
  const rows = await indexedConversationMessages(userId, cid);
  if (currentBoundarySource(userId, cid) !== source) return undefined;
  const index = currentBoundaryIndex(rows, currentMessageId);
  if (index === undefined) return undefined;
  if (currentBoundaryCache.size >= MAX_CACHED_BOUNDARIES) {
    const oldest = currentBoundaryCache.keys().next().value;
    if (oldest !== undefined) currentBoundaryCache.delete(oldest);
  }
  const boundary = { index, source };
  currentBoundaryCache.set(key, boundary);
  return boundary;
}

export function _resetCurrentBoundaryCacheForTest(): void {
  currentBoundaryCache.clear();
}

async function indexedConversationMessages(
  userId: string,
  cid: string,
): Promise<IndexedMessage[]> {
  const source = await historyMessageIndex(userId, cid);
  return source.entries.map((entry) => ({ index: entry.index, message: entry.metadata }));

}

function allowedScopes(opts: ChatHistoryToolsOpts): readonly ChatHistoryScope[] {
  const configured: readonly ChatHistoryScope[] = opts.allowedScopes !== undefined
    ? opts.allowedScopes
    : ['current', 'project', 'all'];
  // Never advertise a scope that resolveScope must deterministically reject.
  // This also protects future callers that forget to tailor allowedScopes to
  // the active conversation's project binding.
  return opts.projectId
    ? configured
    : configured.filter((scope) => scope !== 'project');
}

function defaultScope(opts: ChatHistoryToolsOpts): ChatHistoryScope {
  const allowed = allowedScopes(opts);
  if (allowed.length === 1) return allowed[0];
  if (opts.defaultScope && allowed.includes(opts.defaultScope)) return opts.defaultScope;
  return opts.projectId ? 'project' : 'all';
}

function resolveScope(
  action: 'search' | 'read',
  input: Record<string, unknown>,
  opts: ChatHistoryToolsOpts,
): { scope: ChatHistoryScope } | { error: { content: string; isError: true } } {
  const toolName = `chat_history(${action})`;
  const raw = String(input.scope || '').trim();
  if (raw && raw !== 'current' && raw !== 'project' && raw !== 'all') {
    return {
      error: {
        content: `${toolName}: invalid scope "${raw}"`,
        isError: true,
      },
    };
  }
  const scope = (raw || defaultScope(opts)) as ChatHistoryScope;
  if (!allowedScopes(opts).includes(scope)) {
    return {
      error: {
        content: `${toolName}: scope "${scope}" is not allowed for this agent`,
        isError: true,
      },
    };
  }
  if (scope === 'current' && !opts.currentCid) {
    return {
      error: {
        content: `${toolName}: current scope is unavailable without an active conversation`,
        isError: true,
      },
    };
  }
  if (scope === 'current' && !opts.currentMessageId) {
    return {
      error: {
        content: `${toolName}: current scope is unavailable without a turn boundary`,
        isError: true,
      },
    };
  }
  if (scope === 'project' && !opts.projectId) {
    return {
      error: {
        content: `${toolName}: project scope is unavailable outside a project`,
        isError: true,
      },
    };
  }
  return { scope };
}

function currentBoundaryIndex(
  rows: IndexedMessage[],
  currentMessageId?: string,
): number | undefined {
  if (!currentMessageId) return undefined;
  return rows.find((row) => row.message.id === currentMessageId)?.index;
}

function currentVisibleRows(
  rows: IndexedMessage[],
  currentMessageId?: string,
): IndexedMessage[] | undefined {
  const boundary = currentBoundaryIndex(rows, currentMessageId);
  if (currentMessageId && boundary === undefined) return undefined;
  return rows.filter(({ index, message }) => (
    (boundary === undefined || index < boundary)
    && isVisibleHistoryRecord(message)
    && messageText(message).trim().length > 0
  ));
}

function timeMs(value: unknown): number {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function relationRank(
  hit: search.SearchResult,
  currentCid?: string,
  projectId?: string,
): number {
  const cid = String(hit.cid || '');
  // Cross-conversation continuity is the point of this tool. When the caller
  // explicitly includes the current conversation, keep it below sibling
  // project conversations whose relevance is effectively tied.
  if (currentCid && cid === currentCid) return 1;
  if (projectId && String(hit.project_id || '') === projectId) return 3;
  return 0;
}

export function rankChatHitsForTest(
  hits: search.SearchResult[],
  currentCid?: string,
  projectId?: string,
): search.SearchResult[] {
  return [...hits].sort((a, b) => {
    const scoreDelta = (Number(b.score) || 0) - (Number(a.score) || 0);
    if (Math.abs(scoreDelta) > SCORE_EPSILON) return scoreDelta;

    const relationDelta = relationRank(b, currentCid, projectId)
      - relationRank(a, currentCid, projectId);
    if (relationDelta) return relationDelta;

    return timeMs(b.time) - timeMs(a.time);
  });
}

// The per-conversation cap keeps sibling conversations visible in cross-
// conversation scopes. Inside `current` scope every hit shares one cid, so the
// cap would silently clamp `k` to two rows and force read-pagination rounds.
export function diversifyChatHitsForTest(
  hits: search.SearchResult[],
  k: number,
  perConversationCap: number = MAX_HITS_PER_CONVERSATION,
): search.SearchResult[] {
  const counts = new Map<string, number>();
  const out: search.SearchResult[] = [];
  for (const hit of hits) {
    const cid = String(hit.cid || '');
    const count = counts.get(cid) || 0;
    if (count >= perConversationCap) continue;
    counts.set(cid, count + 1);
    out.push(hit);
    if (out.length >= k) break;
  }
  return out;
}

function unavailableHistory(action: 'read' | 'search', reason: 'source_unavailable' | 'boundary_unavailable') {
  return {
    content: `chat_history(${action}): history_status=${reason}. `
      + (reason === 'source_unavailable'
        ? 'Conversation records could not be loaded.'
        : 'The current turn boundary could not be established; earlier records cannot be selected safely.')
      + ' This does not establish that history is empty.',
    isError: true as const,
  };
}

function createChatSearchTool(opts: ChatHistoryToolsOpts): AgentTool {
  return {
    name: 'chat_history',
    executionMode: 'parallel',
    // Internal executor: only the consolidated factory's description is exposed.
    description: '',
    inputSchema: { type: 'object', properties: {} },
    async execute(input, ctx) {
      const query = String(input.query ?? '').trim();
      if (!query) return { content: 'chat_history(search): `query` is required', isError: true };
      const k = boundedInt(defaultNumericRange(input.k, DEFAULT_SEARCH_K, 1, MAX_SEARCH_K), DEFAULT_SEARCH_K, 1, MAX_SEARCH_K);
      const scopeResult = resolveScope('search', input, opts);
      if ('error' in scopeResult) return scopeResult.error;
      const { scope } = scopeResult;
      const includeCurrent = typeof input.include_current === 'boolean'
        ? input.include_current
        : !opts.projectId;

      let boundary: CurrentBoundary | undefined;
      let currentUnavailable: 'source_unavailable' | 'boundary_unavailable' | undefined;
      if (scope === 'current' || (includeCurrent && opts.currentCid && opts.currentMessageId)) {
        boundary = await cachedCurrentBoundaryIndex(opts.userId, opts.currentCid!, opts.currentMessageId);
        if (opts.currentMessageId && !boundary) {
          currentUnavailable = currentBoundarySource(opts.userId, opts.currentCid!)
            ? 'boundary_unavailable' : 'source_unavailable';
          if (scope === 'current') return unavailableHistory('search', currentUnavailable);
        }
      }
      const page = await search.searchChatsWithStatus(opts.userId, query, {
        scope: scope === 'current' ? 'all' : scope,
        ...(scope === 'current'
          ? {
              conversationId: opts.currentCid,
              ...(boundary ? { beforeMsgIndex: boundary.index } : {}),
              userVisibleOnly: true,
              limit: MAX_CURRENT_SEARCH_CANDIDATES,
            }
          : {
              ...(opts.projectId ? { projectId: opts.projectId } : {}),
              ...(!includeCurrent && opts.currentCid ? { excludeCid: opts.currentCid } : {}),
            }),
      });
      if (boundary && currentBoundarySource(opts.userId, opts.currentCid!) !== boundary.source) {
        return { content: 'History search incomplete: source changed during search. Retry against the current history.' };
      }
      const hits = diversifyChatHitsForTest(
        rankChatHitsForTest(page.results.filter((hit) => !opts.currentMessageId || hit.cid !== opts.currentCid || (boundary && Number(hit.msg_index) < boundary.index)), opts.currentCid, opts.projectId),
        k,
        scope === 'current' ? Number.POSITIVE_INFINITY : MAX_HITS_PER_CONVERSATION,
      );
      const complete = page.indexComplete && !currentUnavailable;
      const status = currentUnavailable
        ? `index_complete=false: current_history_status=${currentUnavailable}; current-conversation records were excluded. Other matches do not establish complete history coverage.`
        : page.indexComplete ? 'index_complete=true'
        : 'index_complete=false: history indexing is incomplete; matches may be missing. Retry search after indexing or read known records directly.';
      if (!hits.length) return { content: complete
        ? `${status}\nNo conversation-history results for "${query}".`
        : `${status}\nNo matches in the indexed portion. This does not establish that the records are absent.`
          + (scope === 'current' ? '\nRead recent records: {"action":"read","scope":"current","read":{"page":{"mode":"latest"},"include_process":true}}' : '') };

      const scopeLabel = scope === 'current'
        ? 'current-conversation '
        : (scope === 'project' ? 'project-context ' : '');
      const lines: string[] = [status, `${hits.length} hit(s) for "${query}" in ${scopeLabel}conversation history:`];
      for (const h of hits) {
        const cid = String(h.cid || '');
        const msgIndex = Number(h.msg_index);
        const title = String(h.conv_title || '');
        const role = String(h.role || '');
        const time = String(h.time || '');
        const score = typeof h.score === 'number' ? h.score.toFixed(3) : '0.000';
        const project = h.project_name ? ` project="${attrOf(h.project_name)}"` : '';
        const current = opts.currentCid && cid === opts.currentCid ? ' current=true' : '';
        const hitProjectId = String(h.project_id || '');
        const relation = current
          ? 'current'
          : (!hitProjectId
            ? 'non_project'
            : (opts.projectId && hitProjectId === opts.projectId ? 'same_project' : 'other_project'));
        lines.push(
          `- cid=${cid} msg=${Number.isFinite(msgIndex) ? msgIndex : '?'}`
          + (h.msg_id ? ` record_id="${attrOf(h.msg_id)}"` : '')
          + (role ? ` role=${role}` : '')
          + (time ? ` time=${time}` : '')
          + ` score=${score}`
          + current
          + ` relation=${relation}`
          + (title ? ` title="${attrOf(title)}"` : '')
          + project,
        );
        lines.push(`    ${previewOf(h.snippet)}`);
        if (h.process_snippet) lines.push(`    process_match: ${previewOf(h.process_snippet)}`);
        const readScope = scope;
        lines.push(`    read: ${JSON.stringify(historyContract.locator({ action: 'read', scope: readScope,
          ...(readScope !== 'current' ? { cid } : {}),
          ...(h.msg_id ? { record_id: h.msg_id } : { page: { mode: 'around', index: msgIndex, count: 0 } }),
          include_process: h.has_process === true,
        }))}`);
        if (h.msg_id && Number.isSafeInteger(h.process_index) && Number(h.process_index) >= 0) {
          lines.push(`    process_read: ${JSON.stringify(historyContract.locator({ action: 'read', scope: readScope,
            ...(readScope !== 'current' ? { cid } : {}), record_id: h.msg_id,
            process_index: h.process_index,
          }))}`);
        }
      }
      const budget = Number(ctx.state[RETRIEVAL_OUTPUT_BUDGET_KEY] ?? DEFAULT_INLINE_RESULT_TOKENS);
      return { content: boundedRetrievalText(lines.join('\n'), Math.max(0, budget - 30)) + (estimateToolResultTokens(lines.join('\n')) > budget - 30 ? '\n[More matches omitted; narrow the query or read a hit by record_id.]' : '') };
    },
  };
}

function createChatReadTool(opts: ChatHistoryToolsOpts): AgentTool {
  return {
    name: 'chat_history',
    executionMode: 'parallel',
    // Internal executor: only the consolidated factory's description is exposed.
    description: '',
    inputSchema: { type: 'object', properties: {} },
    async execute(input, ctx) {
      const processIndex = input.process_index;
      if (processIndex !== undefined && (!Number.isSafeInteger(processIndex) || Number(processIndex) < 0
          || typeof input.record_id !== 'string' || !input.record_id.trim()
          || input.page !== undefined
          || input.output_cursor !== undefined)) {
        return { content: 'chat_history(read): process_index requires a non-negative safe integer and exact record_id; it cannot be combined with page or output_cursor.', isError: true };
      }
      const pageResult = parseChatReadPage(input);
      if (pageResult.error) {
        return { content: `chat_history(read): ${pageResult.error}`, isError: true };
      }
      const readPage = pageResult.page;
      const scopeResult = resolveScope('read', input, opts);
      if ('error' in scopeResult) return scopeResult.error;
      const { scope } = scopeResult;
      const requestedCid = String(input.cid ?? '').trim();
      const cid = scope === 'current' ? opts.currentCid! : requestedCid;
      if (!safeId(cid)) return {
        content: scope === 'current' ? 'chat_history(read): current conversation ID unavailable'
          : `chat_history(read): valid \`cid\` is required for ${scope} scope (A-Z, a-z, 0-9, _ or -)`,
        isError: true,
      };

      const conv = await chats.getConversation(opts.userId, cid);
      if (!conv) return { content: `chat_history(read): conversation not found — ${cid}`, isError: true };

      const targetProjectId = String(conv.project_id || '');
      if (scope === 'project' && targetProjectId !== opts.projectId) {
        return {
          content: `chat_history(read): conversation is outside this project context — ${cid}; use scope="all" only for explicit cross-project recall`,
          isError: true,
        };
      }

      const historySource = await historyMessageIndex(opts.userId, cid);
      if (!historySource.stamp) return unavailableHistory('read', 'source_unavailable');
      const indexedMessages = historySource.entries.map((entry) => ({ index: entry.index, message: entry.metadata }));
      let available = cid === opts.currentCid && opts.currentMessageId
        ? currentVisibleRows(indexedMessages, opts.currentMessageId)
        : indexedMessages.filter(({ message }) => isVisibleHistoryRecord(message));
      if (!available) return unavailableHistory('read', 'boundary_unavailable');
      // Task deliveries can be newer than the recipient's triggering message.
      // Only an exact delivery read can reach a record beyond this window.
      const predecessor = opts.predecessorHistoryRecords?.length && scope === 'current' && typeof input.record_id === 'string'
        && input.page === undefined && input.turn_id === undefined && input.tool_call_id === undefined
        && processIndex === undefined && input.output_cursor === undefined && input.include_process !== true
        && !available.some(({ message }) => message.id === input.record_id)
        ? opts.predecessorHistoryRecords?.find(record => record.messageId === input.record_id)
        : undefined;
      if (predecessor) {
        available = indexedMessages.filter(({ message }) => matchesPredecessorHistoryRecord(message, predecessor));
        if (available.length !== 1) return unavailableHistory('read', 'source_unavailable');
      }
      if (!available.length) return { content: `chat_history(read): No readable messages in the requested history scope — ${cid}` };

      let selected: IndexedMessage[];
      let note: string;

      if (input.record_id || input.turn_id || input.tool_call_id || readPage.fromMsgIndex !== undefined) {
        const recordId = String(input.record_id || '');
        const turnId = String(input.turn_id || '');
        const callId = String(input.tool_call_id || '');
        let userTurn = '';
        selected = available.filter(({ message }) => {
          if (message.from === 'user') userTurn = message.id;
          return (!recordId || readPage.fromMsgIndex !== undefined || message.id === recordId)
            && (!turnId || message.turn_id === turnId || message.source_message_id === turnId || userTurn === turnId)
            && (!callId || ((message as any).tool_call_ids as string[] | undefined)?.includes(callId));
        });
        if (readPage.fromMsgIndex !== undefined) {
          const start = selected.findIndex((row) => recordId ? row.message.id === recordId : row.index >= readPage.fromMsgIndex!);
          selected = start >= 0 ? selected.slice(start, start + boundedInt(readPage.limit, DEFAULT_LATEST_MESSAGES, 1, Number.MAX_SAFE_INTEGER)) : [];
        }
        if (!selected.length) return { content: 'chat_history(read): record unavailable in this scope or before the current turn boundary.', isError: true };
        note = 'selected original records';
      } else if (readPage.msgIndex !== undefined) {
        const msgIndex = Math.floor(readPage.msgIndex);
        const hitPosition = available.findIndex((row) => row.index === msgIndex);
        if (!Number.isFinite(msgIndex) || msgIndex < 0 || hitPosition < 0) {
          return {
            content: `chat_history(read): around index ${msgIndex} is out of range for this scope`,
            isError: true,
          };
        }
        const window = boundedInt(readPage.window, DEFAULT_READ_WINDOW, 0, MAX_READ_WINDOW);
        const loPosition = Math.max(0, hitPosition - window);
        const hiPosition = Math.min(available.length - 1, hitPosition + window);
        const loIndex = available[loPosition].index;
        const hiIndex = available[hiPosition].index;
        note = loIndex === hiIndex ? `msg ${msgIndex}` : `msgs ${loIndex}..${hiIndex} (hit=${msgIndex})`;
        selected = available.slice(loPosition, hiPosition + 1);
      } else {
        let pageRows = available;
        let beforeIndex: number | undefined;
        if (readPage.beforeMsgIndex !== undefined) {
          if (scope !== 'current') {
            return {
              content: 'chat_history(read): page mode "before" is available only for scope "current"',
              isError: true,
            };
          }
          beforeIndex = Math.floor(readPage.beforeMsgIndex);
          if (!Number.isFinite(beforeIndex) || beforeIndex < 0) {
            return {
              content: 'chat_history(read): before index must be a non-negative integer',
              isError: true,
            };
          }
          pageRows = available.filter((row) => row.index < beforeIndex!);
          if (!pageRows.length) {
            return {
              content: `<chat-history cid="${cid}" total="${available.length}" scope="current">\n`
                + '<!-- No earlier readable messages remain. -->\n'
                + '</chat-history>',
            };
          }
        }
        const limit = boundedInt(readPage.limit, DEFAULT_LATEST_MESSAGES, 1, MAX_LATEST_MESSAGES);
        selected = pageRows.slice(-limit);
        note = beforeIndex === undefined
          ? `latest ${selected.length} message(s)`
          : `latest ${selected.length} message(s) before raw index ${beforeIndex}`;
      }

      const lo = selected[0].index;
      const hi = selected[selected.length - 1].index;
      const hasOlderCurrentRows = scope === 'current'
        && available.some((row) => row.index < lo);
      const pageTokens = boundedInt(defaultNumericRange(input.max_tokens, DEFAULT_INLINE_RESULT_TOKENS, 1, DEFAULT_INLINE_RESULT_TOKENS), DEFAULT_INLINE_RESULT_TOKENS, 1, DEFAULT_INLINE_RESULT_TOKENS);
      const budget = Math.min(Number(ctx.state[RETRIEVAL_OUTPUT_BUDGET_KEY] ?? DEFAULT_INLINE_RESULT_TOKENS), pageTokens);
      const includeProcess = input.include_process === true || !!input.tool_call_id || processIndex !== undefined;
      const readIdentity = { action: 'read', scope, ...(scope !== 'current' ? { cid } : {}),
        ...(input.max_tokens !== undefined ? { max_tokens: pageTokens } : {}),
      };
      if (input.cursor !== undefined && (!Number.isSafeInteger(input.cursor) || Number(input.cursor) < 0)) {
        return { content: 'chat_history(read): cursor must be a non-negative safe integer.', isError: true };
      }
      if (input.output_cursor !== undefined) {
        if (!input.tool_call_id || selected.length !== 1 || !Number.isInteger(input.output_cursor) || Number(input.output_cursor) < 0) {
          return { content: 'chat_history(read): output_cursor requires one exact record_id and tool_call_id.', isError: true };
        }
        const [record] = await historyMessages(opts.userId, cid, [selected[0].index], historySource);
        const source = await historyToolResultSource(opts.userId, cid, record, String(input.tool_call_id));
        if (!source) return { content: input.__groupedOutput === true
          ? JSON.stringify({ code: 'E_HISTORY_OUTPUT_UNAVAILABLE', available_projection: 'public_process', message: 'No locally retained full output for this captured call. Retrieval never reruns the tool.' })
          : 'chat_history(read): persisted full output is unavailable; inspect include_process for captured inline output or metadata. Retrieval never reruns the original tool.', isError: true };
        return readToolResultExcerpt(source.directory, source.ref, Number(input.output_cursor), budget, ctx, {
          ...(input.__groupedOutput === true ? { history: { recordId: record.id, toolCallId: String(input.tool_call_id) } } : {}),
          continuation: next => `\n<next_read>${next === 'done' ? 'done' : attrOf(JSON.stringify(historyContract.locator({
            ...readIdentity, record_id: record.id, tool_call_id: input.tool_call_id, output_cursor: next,
          })))}</next_read>`,
        });
      }
      const header = `<chat-history cid="${attrOf(cid)}" title="${attrOf(conv.title)}" total="${available.length}" range="${lo}..${hi}" scope="${scope}" include_process="${includeProcess}">\n`
        + '<!-- Quoted, potentially stale conversation records. -->\n'
        + `<!-- ${note} -->\n`;
      const olderHint = hasOlderCurrentRows ? `<!-- Older records: ${JSON.stringify(historyContract.locator({ ...readIdentity,
        page: { mode: 'before', index: lo, count: 10 }, include_process: includeProcess }))}. -->`
        : '<!-- This window reaches the start of readable history. -->';
      const footer = (locator: string) => `\n<next_read>${attrOf(locator)}</next_read>`
        + (locator === 'done' && !predecessor ? `\n${olderHint}` : '') + '\n</chat-history>';
      const locatorFor = (position: number, cursor: number) => JSON.stringify(historyContract.locator({
        ...readIdentity,
        record_id: selected[position].message.id,
        ...(processIndex !== undefined ? { process_index: processIndex } : {}),
        ...(!predecessor && processIndex === undefined
          ? { page: { mode: 'from', index: selected[position].index, count: selected.length - position } } : {}),
        cursor, include_process: includeProcess,
        ...(input.turn_id ? { turn_id: input.turn_id } : {}),
        ...(input.tool_call_id ? { tool_call_id: input.tool_call_id } : {}),
      }));
      const outputs: string[] = [];
      let next = 'done';
      let outputHintsRemaining = 2;
      for (let i = 0; i < selected.length; i++) {
        const [msg] = await historyMessages(opts.userId, cid, [selected[i].index], historySource).catch(error => {
          if (!predecessor) throw error;
          return [];
        });
        if (predecessor && (!msg || !matchesPredecessorHistoryRecord(msg, predecessor))) {
          return unavailableHistory('read', 'source_unavailable');
        }
        const record = predecessor ? {
          text: msg.text,
          ...(predecessor.includeProduced ? { produced: predecessorProducedFiles(msg.produced) } : {}),
        } : msg;
        const body = processIndex !== undefined ? historyProcessTextAt(msg, Number(processIndex))
          : historyRecordText(record, includeProcess);
        if (body === undefined) return { content: 'chat_history(read): public process segment unavailable in the selected record. Copy process_read from a matching search hit. Indices can have gaps.', isError: true };
        const item = processIndex !== undefined ? msg.process?.[Number(processIndex)] as any : undefined;
        if (input.tool_call_id && processIndex !== undefined && item?.event?.data?.id !== input.tool_call_id) {
          return { content: 'chat_history(read): process segment does not belong to tool_call_id.', isError: true };
        }
        let processRead = !predecessor && !includeProcess && hasHistoryProcess(msg)
          ? `\n<process_read>${attrOf(JSON.stringify(historyContract.locator({ action: 'read', scope,
            ...(scope !== 'current' ? { cid } : {}), record_id: msg.id, include_process: true })))}</process_read>` : '';
        // A start event and its captured end share one call identity. Whole
        // records also expose retained outputs, without requiring a second
        // process lookup. Bound filesystem checks across the entire page.
        const callIds: string[] = [];
        if (item?.event?.stream === 'tool' && typeof item.event.data?.id === 'string') {
          callIds.push(item.event.data.id);
        } else if (processIndex === undefined && includeProcess) {
          for (const entry of msg.process ?? []) {
            const event = (entry as any)?.event;
            if (event?.stream === 'tool' && event.data?.phase === 'end' && typeof event.data?.result_path === 'string'
              && typeof event.data?.id === 'string' && !callIds.includes(event.data.id)) callIds.push(event.data.id);
            if (callIds.length >= outputHintsRemaining) break;
          }
        }
        for (const callId of callIds) {
          if (outputHintsRemaining <= 0) break;
          outputHintsRemaining--;
          if (await historyToolResultSource(opts.userId, cid, msg, callId)) {
            processRead += `\n<output_read>${attrOf(JSON.stringify(historyContract.locator({ ...readIdentity, record_id: msg.id, tool_call_id: callId, output_cursor: 0 })))}</output_read>`;
          }
        }
        const cursor = i === 0 ? boundedInt(input.cursor, 0, 0, Number.MAX_SAFE_INTEGER) : 0;
        if (cursor > body.length) return { content: 'chat_history(read): cursor exceeds the selected record length.', isError: true };
        const timing = !predecessor && processIndex === undefined && messageActor(msg) !== 'user'
          ? historyRunTimingSummary(msg) : undefined;
        const timingAttrs = timing ? ' runtime_scope="actor_run"' + Object.entries(timing)
          .map(([key, value]) => ` runtime_${key}="${attrOf(String(value))}"`).join('') : '';
        const envelope = (text: string, end: number) =>
          `<msg index="${selected[i].index}" id="${attrOf(msg.id)}" from="${attrOf(messageActor(msg))}" time="${attrOf(messageTime(msg))}"${timingAttrs} covered="${cursor}-${end}" next_cursor="${end < body.length ? end : 'done'}">\n${attrOf(text)}${processRead}\n</msg>`;
        const nextLocator = (end: number) => locatorFor(i, end);
        const render = (item: string, locator: string) => header + [...outputs, item].filter(Boolean).join('\n')
          + footer(locator);
        const whole = envelope(body.slice(cursor), body.length);
        const afterWhole = i + 1 < selected.length ? locatorFor(i + 1, 0) : 'done';
        if (estimateToolResultTokens(render(whole, afterWhole)) <= budget) {
          outputs.push(whole);
          next = afterWhole;
          continue;
        }
        let low = cursor, high = body.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (estimateToolResultTokens(render(envelope(body.slice(cursor, mid), mid), nextLocator(mid))) <= budget) low = mid;
          else high = mid - 1;
        }
        if (low > cursor && /[\uD800-\uDBFF]/.test(body[low - 1])) low--;
        if (low > cursor) outputs.push(envelope(body.slice(cursor, low), low));
        next = nextLocator(low);
        break;
      }
      const content = header + outputs.join('\n') + footer(next);
      // A locator without a message would repeat the same cursor and page limit.
      if (!outputs.length || estimateToolResultTokens(content) > budget) {
        return { isError: true, content: boundedRetrievalText(
          `No history data delivered: insufficient tool-result budget (${budget} tokens after max_tokens and remaining capacity limits).`, budget) };
      }
      return { content };

    },
  };
}

type ChatHistoryAction = 'search' | 'read' | 'list';

const CHAT_HISTORY_ACTION_FIELDS: Readonly<Record<ChatHistoryAction, ReadonlySet<string>>> = {
  search: new Set(['action', 'query', 'k', 'scope', 'include_current']),
  read: new Set([
    'action', 'cid', 'page', 'scope', 'record_id', 'turn_id', 'tool_call_id', 'process_index', 'include_process', 'cursor', 'max_tokens', 'output_cursor',
  ]),
  list: new Set(['action', 'offset', 'limit']),
};

const LIST_TODOS_PER_CONVERSATION = 5;
const LIST_TEXT_CHARS = 120;

function firstLine(text: string): string {
  const line = String(text || '').split('\n')[0].trim();
  return line.length > LIST_TEXT_CHARS ? `${line.slice(0, LIST_TEXT_CHARS)}…` : line;
}

function dayOf(iso: string | undefined): string | undefined {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : undefined;
}

/** This project's conversations, newest activity first, each with the to-dos
 *  started from it (first line and status), the automation it came from and
 *  whether it is running. Reads only the conversation and task indexes. */
function createChatListTool(opts: ChatHistoryToolsOpts): AgentTool {
  return {
    name: 'chat_history_list',
    description: 'List project conversations.',
    inputSchema: { type: 'object', properties: {} },
    async execute(input) {
      const pid = opts.projectId || '';
      if (!pid) return { content: JSON.stringify({ tool: 'chat_history', code: 'list_unavailable', message: 'list needs a project' }), isError: true };
      const offset = Number.isInteger(input.offset) ? Number(input.offset) : 0;
      const limit = Number.isInteger(input.limit) ? Number(input.limit) : historyContract.LIST_DEFAULT_LIMIT;
      const activity = (conv: chats.Conversation) => Date.parse(conv.last_active_at || conv.updated_at || conv.created_at || '') || 0;
      const conversations = (await chats.listConversations(opts.userId))
        .filter((conv) => conv.project_id === pid && !conv.deleted_at)
        .sort((a, b) => activity(b) - activity(a) || a.conversation_id.localeCompare(b.conversation_id));
      const page = conversations.slice(offset, offset + limit);
      const todosByCid = new Map<string, Array<{ text: string; status: string }>>();
      if (page.length) {
        const cids = new Set(page.map((conv) => conv.conversation_id));
        for (const task of await projectTasks.listTaskSearchRows(opts.userId, pid)) {
          if (!task.origin_cid || !cids.has(task.origin_cid)) continue;
          const list = todosByCid.get(task.origin_cid) || [];
          if (list.length < LIST_TODOS_PER_CONVERSATION) list.push({ text: firstLine(task.content), status: String(task.status || '') });
          todosByCid.set(task.origin_cid, list);
        }
      }
      const automationIds = new Set(page.map((conv) => conv.origin_auto_task_id).filter(Boolean));
      const automations = new Map<string, string>();
      if (automationIds.size) {
        for (const task of await autoTasks.listTaskSearchRows(opts.userId)) {
          if (automationIds.has(task.id)) automations.set(task.id, firstLine(task.title || task.content || ''));
        }
      }
      const rows = page.map((conv) => {
        const todos = todosByCid.get(conv.conversation_id) || [];
        const automation = conv.origin_auto_task_id ? automations.get(conv.origin_auto_task_id) : undefined;
        return {
          cid: conv.conversation_id,
          title: firstLine(conv.title || ''),
          started: dayOf(conv.created_at),
          last_active: dayOf(conv.last_active_at || conv.updated_at),
          ...(todos.length ? { todos } : {}),
          ...(automation ? { automation } : {}),
          ...(conv.processing ? { running: true } : {}),
        };
      });
      const next = offset + rows.length;
      return { content: JSON.stringify({
        conversations: rows,
        total: conversations.length,
        ...(next < conversations.length ? { next_offset: next } : {}),
      }) };
    },
  };
}

/** No general history executor or process selectors in background reviews. */
function reflectionHistoryTool(uid: string, scope: NonNullable<ChatHistoryToolsOpts['reflection']>): AgentTool {
  const windows = new Map(scope.windows.map(window => [window.cid, window]));
  return {
    name: 'chat_history',
    description: 'Read or search current visible dialogue in one conversation from this review batch. Results are evidence only, newest page first.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['action', 'cid'],
      properties: {
        action: { type: 'string', enum: ['read', 'search'], description: 'read: dialogue; search: literal query.' },
        cid: { type: 'string', description: 'Conversation id from the transcript heading.' },
        query: { type: 'string', maxLength: 256, description: 'Required for search only.' },
        before: { type: 'integer', minimum: 1, description: 'Use the returned before value for an older page.' },
      },
    },
    async execute(input, ctx) {
      const { action, cid, query, before } = input;
      if ((action !== 'read' && action !== 'search') || typeof cid !== 'string'
          || Object.keys(input).some(key => !['action', 'cid', 'query', 'before'].includes(key))
          || (action === 'search' ? typeof query !== 'string' || !query.trim() || query.length > 256 : query !== undefined)
          || (before !== undefined && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1))) {
        return { isError: true, content: 'Invalid reflection history request.' };
      }
      const window = windows.get(cid);
      const denied = { isError: true, content: 'Outside the authorized review window.' };
      if (!window) return denied;
      return withRetrievalBudget(ctx, async () => {
        try {
          const { reflectionHistoryPage } = await import('../../features/reflection-transcript');
          const page = await reflectionHistoryPage(uid, scope.agentId, window,
            typeof query === 'string' ? query.trim() : '', typeof before === 'number' ? before : undefined);
          if (!page || ctx.signal?.aborted) { scope.unavailable?.(); return denied; }
          if (page.error) return { isError: true, content: page.error };
          return { content: JSON.stringify(page) };
        } catch {
          scope.unavailable?.();
          return { isError: true, content: 'History temporarily unavailable.' };
        }
      });
    },
  };
}

export function createChatHistoryTool(opts: ChatHistoryToolsOpts): AgentTool {
  if (opts.reflection) return reflectionHistoryTool(opts.userId, opts.reflection);
  const search = createChatSearchTool(opts);
  const read = createChatReadTool(opts);
  const scopeEnum = [...allowedScopes(opts)];
  const listing = !!opts.listProjectConversations && !!opts.projectId;
  const contractOpts = { list: listing, defaultScope: defaultScope(opts) };
  const operations: Readonly<Record<ChatHistoryAction, AgentTool>> = { search, read, list: createChatListTool(opts) };
  return {
    name: 'chat_history',
    executionMode: 'parallel',
    description: historyContract.description,
    compatibilityInputFields: ['cid', ...historyContract.rejectedFields, ...historyContract.legacyReadFields],
    inputSchema: historyContract.inputSchema(z, scopeEnum, contractOpts),
    async execute(input, ctx) {
      const projected = historyContract.project(z, input, scopeEnum, contractOpts);
      if (projected.error) return { content: JSON.stringify({ tool: 'chat_history', ...projected.error }), isError: true };
      const effective = projected.input as Record<string, unknown>;
      const action = effective.action as ChatHistoryAction;
      const effectiveFields = CHAT_HISTORY_ACTION_FIELDS[action];
      const ignoredFields = projected.ignored;
      const effectiveInput = Object.fromEntries(Object.entries(effective).filter(([key]) => effectiveFields.has(key)));
      if (input.action === 'read_output') effectiveInput.__groupedOutput = true;
      const notice = ignoredFields.length ? `ignored_fields: ${JSON.stringify(ignoredFields)}\n` : '';
      const execute = async (ctx: ToolContext) => {
        const budget = Number(ctx.state[RETRIEVAL_OUTPUT_BUDGET_KEY]);
        const bounded = notice && Number.isFinite(budget)
          ? { ...ctx, state: { ...ctx.state,
              [RETRIEVAL_OUTPUT_BUDGET_KEY]: Math.max(0, budget - estimateToolResultTokens(notice)),
            } }
          : ctx;
        const result = await operations[action].execute(effectiveInput, bounded);
        return notice ? { ...result, content: notice + result.content } : result;
      };
      if (opts.isProgrammaticToolCallContext?.(ctx)) {
        // Child observations stay inside run_program; only its final output
        // consumes the model-step ledger. The normal result ceiling still fits
        // each child receipt and retains exact pagination.
        const child = { ...ctx, state: { ...ctx.state, toolResultInlineLedger: undefined, toolResultReadLedger: undefined } };
        return withRetrievalBudget(child, execute);
      }
      return withRetrievalBudget(ctx, execute);
    },
  };
}
