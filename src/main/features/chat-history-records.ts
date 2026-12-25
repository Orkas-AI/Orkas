import { createHash } from 'node:crypto';
import { projectHistoryMediaText, stringifyHistoryMedia } from '../util/history-media';
/** Canonical history metadata and exact records, without renderer spill writes. */
import { conversationMessageReadFile } from '../util/project-layout';
import { getIndexedJsonl, readIndexedJsonlRecords } from '../util/indexed-jsonl';
import type { MessageRecord } from './chats';
import { historicalTodoCards } from './chat_todo_cards';

export type PredecessorHistoryRecord = {
  messageId: string;
  taskId: string;
  actorId: string;
  /** The receiving turn received a truncated preview of the delivered files. */
  includeProduced?: true;
};

export function predecessorProducedFiles(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && !!entry) : [];
}

export function matchesPredecessorHistoryRecord(
  message: MessageRecord, delivery: PredecessorHistoryRecord,
): boolean {
  return message.id === delivery.messageId && message.from === delivery.actorId
    && message.from !== 'user' && !message.deleted_at && !message.dispatch
    && (!message.task_id || message.task_id === delivery.taskId);
}

function isPublicExecutionEvent(event: any): boolean {
  if (!event || event.stream === 'thinking' || event.stream === 'reasoning') return false;
  const type = String(event.data?.type || '');
  return event.stream === 'tool'
    || (event.stream === 'cli' && type === 'tool-event')
    || ['tool_start', 'tool_end', 'tool_result', 'tool_use', 'tool_progress', 'error', 'done'].includes(type);
}

function metadata(message: MessageRecord & { content?: unknown; role?: string; time?: string }) {
  // Digest only reflection-visible fields as the offset index is built. It
  // detects same-size edits and reorderings without rereading old bodies.
  const evidenceDigest = createHash('sha256').update(JSON.stringify([
    message.id, message.ts, message.from, message.todo_cards,
    message.deleted_at, message.text ?? message.content, message.references, message.attachments, message.produced,
  ])).digest('hex');
  return { evidenceDigest, id: message.id, to: message.to, from: message.from || message.role, ts: message.ts || message.time,
    turn_id: message.turn_id, source_message_id: message.source_message_id, task_id: message.task_id,
    deleted_at: message.deleted_at, dispatch: message.dispatch,
    // A truthy placeholder preserves visibility filtering without caching bodies.
    tool_call_ids: Array.isArray(message.process) ? message.process.flatMap((item: any) => isPublicExecutionEvent(item?.event) && item.event.data?.id ? [String(item.event.data.id)] : []) : [],
    text: message.text || message.content || message.process?.length || (message.from === 'user' && message.todo_cards?.length)
      ? '[Stored record]' : '' } as MessageRecord & { evidenceDigest: string };
}
/** Common row visibility after the caller has authorized a conversation. */
export function isVisibleHistoryRecord(message: MessageRecord): boolean {
  return !message.deleted_at && !message.dispatch;
}

export async function historyMessageIndex(userId: string, cid: string) {
  const file = conversationMessageReadFile(userId, cid);
  return getIndexedJsonl(file, metadata);
}
export async function historyMessages(userId: string, cid: string, indexes: readonly number[], source?: Awaited<ReturnType<typeof historyMessageIndex>>): Promise<MessageRecord[]> {
  const file = conversationMessageReadFile(userId, cid);
  const index = source ?? await historyMessageIndex(userId, cid);
  return readIndexedJsonlRecords<MessageRecord>(file, index, indexes.map((i) => index.entries[i]).filter(Boolean));
}

function isPublicProcessItem(item: any): boolean {
  return (item?.type === 'progress' && typeof item.text === 'string')
    || (item?.type === 'event' && isPublicExecutionEvent(item.event));
}

export function hasHistoryProcess(message: { process?: unknown }): boolean {
  return Array.isArray(message.process) && message.process.some(isPublicProcessItem);
}

const RUN_TIMING_FIELDS = [
  ['duration_ms', 'duration_ms'],
  ['provider_ms', 'model_request_ms'],
  ['tool_ms', 'tool_ms'],
  ['compaction_ms', 'compaction_ms'],
  ['retry_wait_ms', 'retry_wait_ms'],
  ['other_ms', 'other_ms'],
] as const;
type RunTimingSummary = Partial<Record<typeof RUN_TIMING_FIELDS[number][1], number>> & {
  phase_timing_quality: 'complete' | 'partial' | 'unavailable';
};

/** Local, terminal actor-run timing only. Segment durations are not actor-run
 * totals; missing fields and conflicting duplicate receipts are not zero. */
export function historyRunTimingSummary(message: { process?: unknown }): RunTimingSummary | undefined {
  if (!Array.isArray(message.process)) return undefined;
  let summary: RunTimingSummary | undefined;
  for (const item of message.process) {
    if (item?.type !== 'event' || item.event?.stream !== 'runtime' || item.event.data?.phase !== 'end') continue;
    const candidate: RunTimingSummary = { phase_timing_quality: 'unavailable' };
    let phaseCount = 0;
    for (const [source, target] of RUN_TIMING_FIELDS) {
      const value = item.event.data[source];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value))) continue;
      candidate[target] = Math.round(value);
      if (source !== 'duration_ms') phaseCount++;
    }
    candidate.phase_timing_quality = phaseCount === RUN_TIMING_FIELDS.length - 1
      ? 'complete' : phaseCount > 0 ? 'partial' : 'unavailable';
    if (summary && JSON.stringify(summary) !== JSON.stringify(candidate)) return { phase_timing_quality: 'unavailable' };
    summary = candidate;
  }
  return summary;
}

/** Exact source-array position, not the ordinal among public entries. Direct
 * reads reuse the same privacy/media projection without expanding other items. */
export function historyProcessTextAt(message: { process?: unknown }, index: number, contentOnly = false): string | undefined {
  const item = Array.isArray(message.process) ? message.process[index] : undefined;
  if (!isPublicProcessItem(item)) return undefined;
  const data = item.event?.data;
  const value = item.type === 'progress' ? item.text
    : contentOnly ? data?.output ?? data?.input ?? data?.arguments ?? item.event : item.event;
  return `[process ${index}] ${typeof value === 'string' ? projectHistoryMediaText(value) : stringifyHistoryMedia(value)}`;
}

export function* historyProcessEntries(message: { process?: unknown }, contentOnly = false): Generator<{ index: number; text: string }> {
  if (!Array.isArray(message.process)) return;
  for (let index = 0; index < message.process.length; index++) {
    const text = historyProcessTextAt(message, index, contentOnly);
    if (text !== undefined) yield { index, text };
  }
}

export function* historyProcessTexts(message: { process?: unknown }, contentOnly = false): Generator<string> {
  for (const entry of historyProcessEntries(message, contentOnly)) yield entry.text;
}

/** Explicit process events are archived evidence, never inferred intent. Public
 * tool calls/results and progress only; private model reasoning is excluded. */
export function* historyRecordTextParts(message: {
  text?: unknown; content?: unknown; process?: unknown; attachments?: unknown; references?: unknown; produced?: unknown;
  from?: unknown; deleted_at?: unknown; todo_cards?: MessageRecord['todo_cards'];
}, includeProcess = false): Generator<string> {
  yield projectHistoryMediaText(typeof message.text === 'string' ? message.text : typeof message.content === 'string' ? message.content : '');
  for (const field of ['attachments', 'references', 'produced'] as const) {
    if (Array.isArray(message[field]) && message[field].length) yield `${field}: ${stringifyHistoryMedia(message[field])}`;
  }
  if (message.todo_cards?.length) {
    const cards = historicalTodoCards(message, 'record');
    if (cards) yield projectHistoryMediaText(cards);
  }
  if (includeProcess) yield* historyProcessTexts(message);
}

export function historyRecordText(message: Parameters<typeof historyRecordTextParts>[0], includeProcess = false): string {
  return [...historyRecordTextParts(message, includeProcess)].filter(Boolean).join('\n');
}

export async function historyMessagesAtFile(file: string, indexes: ReadonlySet<number>): Promise<Map<number, MessageRecord>> {
  const source = await getIndexedJsonl(file, metadata);
  const entries = [...indexes].map((i) => source.entries[i]).filter(Boolean);
  const records = await readIndexedJsonlRecords<MessageRecord>(file, source, entries);
  return new Map(records.map((record, i) => [entries[i].index, record]));
}

/** Resolve a stored spill through the owning account/conversation/actor. Never
 * accept a caller-selected filesystem path, including paths forged in old logs. */
export async function historyToolResultSource(userId: string, cid: string, message: MessageRecord, callId: string): Promise<{ directory: string; ref: string } | undefined> {
  const path = await import('node:path');
  const fs = await import('node:fs/promises');
  const { cloudSessionToolResultsDirFor } = await import('../util/project-layout');
  const { buildGconvSessionId, buildGmemberSessionId } = await import('./group_chat/state');
  const { safeId } = await import('../storage');
  if (!safeId(cid) || !safeId(message.from)) return undefined;
  const entry = message.process?.find((item: any) => item?.event?.stream === 'tool'
    && item.event.data?.id === callId && item.event.data?.phase === 'end') as any;
  const storedPath = entry?.event?.data?.result_path;
  if (typeof storedPath !== 'string') return undefined;
  const name = path.win32.basename(path.posix.basename(storedPath));
  if (!/^[a-zA-Z0-9_-]{1,48}\.(?:[a-f0-9]{16}|[a-f0-9]{64})\.txt$/.test(name)) return undefined;
  const sid = message.from === 'commander' ? buildGconvSessionId(cid) : buildGmemberSessionId(cid, message.from);
  const directory = cloudSessionToolResultsDirFor(userId, sid);
  // Sync may move the original absolute path between devices. Resolve only
  // its opaque basename under the authoritative local conversation directory.
  try {
    const root = await fs.realpath(directory);
    const file = await fs.realpath(path.join(root, name));
    if (path.dirname(file) !== root || !(await fs.stat(file)).isFile()) return undefined;
    return { directory: root, ref: name.slice(0, -4) };
  } catch { return undefined; }
}
