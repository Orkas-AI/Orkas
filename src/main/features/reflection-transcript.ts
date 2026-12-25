/** Reflection evidence from complete task conversations, bounded across the batch.
 * Canonical conversation records own dialogue; old session-only histories remain
 * readable. Cropping affects this projection only, never persisted messages.
 */

import { createHash } from 'node:crypto';
import { getActiveUserId } from './users';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { userSessionsDir, projectSessionsDir } from '../paths';
import { cloudSessionFileFor, conversationMessageReadFile, listProjectIds } from '../util/project-layout';
import { indexedJsonlStamp, indexedJsonlStampFromStat } from '../util/indexed-jsonl';
import { createLogger } from '../logger';
import { logErrorSummary } from '../util/log-redact';
import { estimateBudgetTokens, estimateBudgetTokenQuarters } from '../util/token-estimate';
import { historyMessageIndex, historyMessages, historyRecordText, isVisibleHistoryRecord } from './chat-history-records';
import { MAX_SEEN_PER_CHAT, REFLECTION_LOOKBACK_MS, type MessageProgress } from './reflection-progress';
import { getBoundTaskConversation, listConversations, type Conversation, type MessageRecord } from './chats';
import { querySignalsForUser, type Signal, type SignalType } from './expert_signals';

const log = createLogger('reflection-transcript');

// ── Evidence caps ────────────────────────────────────────────────

/** Upper bound on conversations in one batch; the budget usually binds first. */
export const MAX_CONVS = 20;
const OMISSION_MARKER = '[Earlier messages omitted to fit the reflection input budget.]\n\n';
export const MAX_TOKENS = 150_000;
// Admission is per actor across all eligible conversations, before batching.
const MIN_REQUESTS = 3;
const MIN_CONTENT_TOKENS = 2_000;
const MAX_PENDING_MS = 12 * 60 * 60 * 1000;
const SYSTEM_EVENT_TYPES: SignalType[] = ['form_left_blank', 'silence'];
export const estimateTokens = estimateBudgetTokens;

// ── Filesystem-based agent participation discovery ──────────────────────

/** Find all `gmember-<cid>-<agentId>.jsonl` files on disk and return
 *  `(cid, filepath)` for each. Bypasses `conv.agent_id` (the UI hint
 *  "starting agent") to catch convs the agent was dispatched into via
 *  `plan_set` — a real blind spot of the previous reflection design.
 *
 *  Returns empty when the sessions directory doesn't exist (fresh install
 *  / freshly-switched uid). Used both for transcript building and for the
 *  orchestrator's dirty-gate mtime probe.
 *
 *  Filename parsing uses `startsWith` + `endsWith` (not split-on-'-')
 *  because cids may contain dashes (UUID-shaped). `agentId` is a
 *  server-issued / `safeId`-validated identifier — no regex escape needed. */
export function listAgentGmemberFiles(
  uid: string,
  agentId: string,
): Array<{ cid: string; file: string }> {
  if (!agentId) return [];
  const prefix = 'gmember-';
  const suffix = `-${agentId}.jsonl`;
  const out: Array<{ cid: string; file: string }> = [];
  const dirs = [userSessionsDir(uid), ...listProjectIds(uid, true).map((pid) => projectSessionsDir(uid, pid))];
  for (const dir of dirs) {
    let names: string[];
    try { names = fs.readdirSync(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      const cid = name.slice(prefix.length, -suffix.length);
      if (!cid) continue;
      out.push({ cid, file: path.join(dir, name) });
    }
  }
  return out;
}

// ── Internal types ──────────────────────────────────────────────────────

interface TranscriptEntry {
  ts: number;
  kind: 'user' | 'agent' | 'system';
  actor?: string;
  to?: string[];
  text: string;
}

interface ConvSection {
  conv: Conversation;
  entries: TranscriptEntry[];
  /** Project id shown on the heading, when the caller labels projects. */
  project?: string;
}

// ── Message parsing ─────────────────────────────────────────────────────

/** Parse `<msg from="X" to="Y">...</msg>` wrapper used by group_chat. The
 *  wrapper carries the actual sender identity — `from="user"` is the human,
 *  `from="commander"` is commander dispatch, `from="<aid>"` is another agent.
 *  If no wrapper is detected (e.g. legacy edit chats), treat as a user
 *  message with the raw text. */
function parseMsgWrapper(raw: string): { from: string; to?: string[]; inner: string } {
  const m = raw.match(/^<msg\s+from="([^"]+)"\s+to="([^"]*)"[^>]*>([\s\S]*?)<\/msg>\s*$/);
  if (!m) return { from: 'user', inner: raw };
  return { from: m[1], to: m[2].split(',').filter(Boolean), inner: m[3].trim() };
}

/** Extract user-voice entries from a session jsonl. Filters to role=user
 *  text blocks where the `<msg>` wrapper says `from="user"` — drops
 *  commander dispatch / agent system messages. Skips tool_result blocks. */
function extractUserEntries(messages: any[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const m of messages) {
    if (!m || m.role !== 'user') continue;
    if (typeof m.ts !== 'number') continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const texts: string[] = [];
    const recipients: string[] = [];
    for (const b of blocks) {
      if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
      const { from, to, inner } = parseMsgWrapper(b.text);
      if (from !== 'user') continue;
      const trimmed = inner.trim();
      if (trimmed) {
        texts.push(trimmed);
        if (to) recipients.push(...to);
      }
    }
    if (texts.length) out.push({ ts: m.ts, kind: 'user', text: texts.join('\n'), to: recipients });
  }
  return out;
}

/** Extract agent-reply entries from a session jsonl. Filters to role=assistant
 *  text blocks only — drops thinking / tool_use / tool_result (those are
 *  intermediate work, not the final user-facing output). */
function extractAgentEntries(messages: any[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const m of messages) {
    if (!m || m.role !== 'assistant') continue;
    if (typeof m.ts !== 'number') continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const texts: string[] = [];
    for (const b of blocks) {
      if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
      const trimmed = b.text.trim();
      if (trimmed) texts.push(trimmed);
    }
    if (!texts.length) continue;
    const text = texts.join('\n');
    out.push({ ts: m.ts, kind: 'agent', text });
  }
  return out;
}

/** Render one signal as a synthetic system-event transcript entry. Returns
 *  null when the signal type isn't one of the inlined kinds (defensive —
 *  caller already filters by type). */
function renderSignalEntry(sig: Signal): TranscriptEntry | null {
  const ts = Date.parse(sig.ts);
  if (Number.isNaN(ts)) return null;
  const meta = (sig.metadata || {}) as Record<string, unknown>;
  switch (sig.type) {
    case 'form_left_blank': {
      const reqLabel = meta.was_required ? 'required field' : 'field';
      if (meta.used_default === true) {
        return { ts, kind: 'system', text: `submitted ${reqLabel} "${meta.input_id ?? '?'}" matched the default value` };
      }
      return { ts, kind: 'system', text: `user left ${reqLabel} "${meta.input_id ?? '?'}" blank on form submit` };
    }
    case 'silence':
      return { ts, kind: 'system', text: `agent message received no user response (silence threshold reached)` };
    default:
      return null;
  }
}

// ── Session IO ──────────────────────────────────────────────────────────

function readSessionJsonl(uid: string, sessionId: string, versions?: Map<string, string>): any[] {
  const file = cloudSessionFileFor(uid, sessionId);
  let raw: string;
  try {
    if (versions) versions.set(sessionId, indexedJsonlStampFromStat(fs.statSync(file)));
    raw = fs.readFileSync(file, 'utf8');
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const out: any[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip malformed line */ }
  }
  return out;
}

// ── Rendering ───────────────────────────────────────────────────────────

function pad2(n: number): string { return String(n).padStart(2, '0'); }

function formatTs(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function renderEntry(e: TranscriptEntry): string {
  const ts = formatTs(e.ts);
  if (e.kind === 'system') return `[${ts} system event] ${e.text}`;
  return `[${ts} ${e.actor || e.kind}]\n${e.text}`;
}

function formatConvSection(section: ConvSection): string {
  const c = section.conv;
  const dateBase = c.created_at ? Date.parse(c.created_at) : section.entries[0]?.ts || Date.now();
  const datePart = new Date(dateBase).toISOString().slice(0, 10);
  const project = section.project ? ` · project ${section.project}` : '';
  const lines: string[] = [`### ${c.conversation_id} — ${c.title || '(untitled)'} (${datePart})${project}`, ''];
  for (const e of section.entries) {
    lines.push(renderEntry(e));
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

// ── Top-level build ─────────────────────────────────────────────────────

type MessageSource = Awaited<ReturnType<typeof historyMessageIndex>>;
export type { MessageProgress } from './reflection-progress';
export interface ReflectionWindow {
  cid: string;
  projectId?: string;
  stamp: string;
  legacyVersions?: Map<string, string>;
  /** Start of incremental selection, never a limit on history retrieval. */
  before: number;
}

function prefixDigest(source: MessageSource, count: number): string {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) hash.update(source.entries[i].metadata.evidenceDigest);
  return hash.digest('hex');
}

function dialogue(uid: string, message: MessageRecord): TranscriptEntry | undefined {
  if (message.deleted_at) return;
  const ts = Date.parse(message.ts);
  const text = historyRecordText(message.todo_cards ? { ...message, todo_cards: undefined } : message);
  if (!Number.isFinite(ts) || !text.trim()) return;
  return { ts, kind: message.from === 'user' ? 'user' : 'agent', actor: message.from, text };
}

async function projectAccessible(uid: string, agentId: string, pid: string): Promise<boolean> {
  const { getProject, isAgentAvailableInProject } = await import('./projects');
  if (!await getProject(uid, pid)) return false;
  return agentId === '_default' || await isAgentAvailableInProject(uid, pid, agentId);
}

/** Resolve the original binding from the live index, not just a roster or
 * cached sidebar. The same check guards project memory and dialogue. */
export async function reflectionWindowVisible(uid: string, agentId: string, window: ReflectionWindow): Promise<boolean> {
  if (getActiveUserId() !== uid) return false;
  const conv = await getBoundTaskConversation(uid, window.cid, window.projectId || null);
  if (!conv || conv.processing || (conv.project_id || '') !== (window.projectId || '')) return false;
  if (window.projectId && !await projectAccessible(uid, agentId, window.projectId)) return false;
  const fallback = agentId !== '_default' && !conv.agent_ids
    ? listAgentGmemberFiles(uid, agentId).map(item => item.cid) : [];
  if (!conversationBelongsToAgent(conv, agentId, new Set(fallback))) return false;
  return getActiveUserId() === uid;
}

/** Verify the selected snapshot before first sending it. During review, a
 * live chat can receive new dialogue without invalidating the batch. */
export async function reflectionWindowsCurrent(uid: string, actor: string, windows: readonly ReflectionWindow[],
  phase: 'selection' | 'inflight' = 'selection'): Promise<boolean> {
  try {
    for (const window of windows) {
      if (!await reflectionWindowVisible(uid, actor, window)) return false;
      const stamp = await indexedJsonlStamp(conversationMessageReadFile(uid, window.cid));
      if (phase === 'inflight' && window.stamp) {
        if (!stamp) return false;
        continue;
      }
      if (stamp !== window.stamp) return false;
      if (!window.stamp) {
        if (!window.legacyVersions?.size) return false;
        for (const [session, stamp] of window.legacyVersions) {
          if (await indexedJsonlStamp(cloudSessionFileFor(uid, session)) !== stamp) return false;
        }
      }
    }
    return true;
  } catch {
    log.warn('Reflection source verification unavailable');
    return false;
  }
}

/** Page the live canonical dialogue independently of the review checkpoint.
 * Both indexing and record reads verify the source for this lookup. */
export async function reflectionHistoryPage(uid: string, agentId: string, window: ReflectionWindow,
  query: string, before?: number) {
  if (!await reflectionWindowVisible(uid, agentId, window)) return null;
  const source = await historyMessageIndex(uid, window.cid);
  if (!source.stamp && window.stamp) return null;
  if (before !== undefined && before > source.entries.length) return { error: 'before exceeds the current conversation length.' };
  const indexes: number[] = [];
  let bytes = 0;
  let next = before ?? source.entries.length;
  while (next > 0 && indexes.length < 128) {
    const row = source.entries[next - 1];
    if (isVisibleHistoryRecord(row.metadata)) {
      if (bytes + row.bytes > 2_000_000 && indexes.length) break;
      bytes += row.bytes;
      indexes.push(row.index);
    }
    next--;
  }
  const records = await historyMessages(uid, window.cid, indexes.reverse(), source);
  const lines: string[] = [];
  let room = 4000;
  for (let i = records.length - 1; i >= 0; i--) {
    const entry = dialogue(uid, records[i]);
    if (!entry) continue;
    const pos = entry.text.toLowerCase().indexOf(query.toLowerCase());
    if (pos < 0) continue;
    const line = '[' + indexes[i] + '] ' + renderEntry(entry);
    if (line.length > room && lines.length) { next = indexes[i] + 1; break; }
    const start = Math.max(0, pos - 500);
    const excerpt = line.length <= room ? line
      : '[' + indexes[i] + '] ' + renderEntry({ ...entry, text: '…' + entry.text.slice(start, start + 3500) + '…' });
    lines.push(excerpt);
    room -= excerpt.length + 1;
  }
  if (!await reflectionWindowVisible(uid, agentId, window)) return null;
  return { messages: lines.reverse(), ...(next ? { before: next } : {}) };
}

/** A private reference, never a copy of the rejected conversation. */
export interface DeferredReview {
  cid: string;
  projectId?: string;
  before: number;
  end?: MessageProgress[string];
  legacyThroughMs?: number;
}

export interface TranscriptResult {
  ranges?: DeferredReview[];
  includedDeferred?: DeferredReview[];
  progress?: MessageProgress;
  windows?: ReflectionWindow[];
  /** Identifies the stalled conversation without skipping its later pages. */
  failureThrough?: TranscriptCursor;
  /** Markdown-ish transcript string. Empty when no activity matched. */
  text: string;
  /** The sources could not be read, so an empty `text` means "unknown", not
   *  "nothing happened". Callers must treat this as a transient failure worth
   *  retrying rather than as an examined-and-empty window. */
  unavailable?: boolean;
  /** Evidence existed, but no complete message fit the input budget. */
  capacityExceeded?: boolean;
  /** Last activity and id of the newest conversation this batch covered; the
   *  caller's next cursor. Absent when no conversation was selected. */
  through?: TranscriptCursor;
  /** Eligible conversations left for a later batch. */
  remaining: number;
  /** Projects labelled on the conversations in `text`, first seen first. */
  projectIds: string[];
  /** Sanity-check counters for callers / observability. */
  stats: {
    convsConsidered: number;
    convsIncluded: number;
    convsTruncated: number;
    estimatedTokens: number;
  };
}

/** Reading position: conversations whose last activity is after `ms`, or at
 *  `ms` with an id after `cid`, are still unread. */
export interface TranscriptCursor {
  ms: number;
  cid?: string;
}

export interface TranscriptOptions {
  /** Shared receipts only. The resume position may also include local skips. */
  confirmedProgress?: MessageProgress;
  deferred?: readonly DeferredReview[];
  projectCost?: (ids: readonly string[]) => number;
  /** Presence enables canonical message checkpoints. Legacy callers retain cropping. */
  progress?: MessageProgress;
  /** Tie-break for conversations whose last activity equals `sinceMs`. */
  afterCid?: string;
  /** Only conversations quiet since at least this time are read, so a
   *  conversation is reflected once it has settled, not mid-task. */
  idleBeforeMs?: number;
  /** Binds project memory queries to the labelled conversations. */
  projectLabel?: (projectId: string) => string | undefined;
}

/** Commander covers normal conversations, including specialist-only ones.
 * The synced roster and old member sessions narrow the named Agent search.
 * Check local project access separately. */
export function conversationBelongsToAgent(conv: Conversation, agentId: string, memberSessionCids: ReadonlySet<string>): boolean {
  if (agentId === '_default') return !conv.agent_id;
  return conv.agent_id === agentId
    || (conv.agent_ids ?? []).includes(agentId)
    || memberSessionCids.has(conv.conversation_id);
}

/** Pure selection rule shared by the dirty check and the transcript: unread
 *  after the cursor, settled for the idle window, and not running now. */
export function isUnreadSettledConversation(
  conv: Pick<Conversation, 'conversation_id' | 'processing'>,
  lastActivityMs: number,
  cursor: TranscriptCursor,
  idleBeforeMs?: number,
): boolean {
  if (conv.processing || !Number.isFinite(lastActivityMs)) return false;
  if (idleBeforeMs !== undefined && lastActivityMs > idleBeforeMs) return false;
  if (lastActivityMs > cursor.ms) return true;
  return lastActivityMs === cursor.ms && cursor.cid !== undefined && conv.conversation_id > cursor.cid;
}

interface ReflectionCandidate {
  conv: Conversation;
  lastTs: number;
  source: MessageSource;
  before: number;
  seen?: Set<string>;
  legacy?: TranscriptEntry[];
  legacyVersions?: Map<string, string>;
}

function inReviewScope(message: MessageRecord, agentId: string): boolean {
  return agentId === '_default' || message.from === agentId
    || (Array.isArray(message.to) && message.to.includes(agentId));
}

function inLegacyReviewScope(conv: Conversation, entry: TranscriptEntry, actor: string): boolean {
  if (actor === '_default') return !conv.agent_id;
  if (entry.kind !== 'user') return entry.actor === actor;
  // Old main sessions routed unaddressed and Commander-directed requests to
  // the starting Agent. Explicit messages to other recipients stay theirs.
  const primary = conv.agent_id || 'commander';
  if (!entry.to?.length) return actor === primary;
  return entry.to.includes(actor) || (actor === primary && entry.to.includes('commander'));
}

/** The scheduler and the transcript must agree before spending a slot,
 * starting cooldown or granting a history window. Only named Agents require
 * a matching sender or recipient in the unread portion. */
export async function reflectionCandidate(
  uid: string, agentId: string, conv: Conversation, cursor: TranscriptCursor,
  idleBeforeMs?: number, checkpoint?: MessageProgress[string], projectAccess?: Map<string, boolean>,
): Promise<ReflectionCandidate | undefined> {
  const pid = conv.project_id;
  if (pid && projectAccess) {
    if (!projectAccess.has(pid)) projectAccess.set(pid, await projectAccessible(uid, agentId, pid));
    if (!projectAccess.get(pid)) return;
  }
  const cid = conv.conversation_id;
  if (agentId === '_default' && conv.agent_id) return;
  const source = await historyMessageIndex(uid, cid);
  if (!source.stamp) {
    const legacyVersions = new Map<string, string>();
    const legacy = legacyConversationEntries(uid, conv, legacyVersions);
    const lastTs = legacy.reduce((last, entry) => Math.max(last, entry.ts), 0);
    if (!isUnreadSettledConversation(conv, lastTs, cursor, idleBeforeMs)) return;
    if (!legacy.some(entry => isUnreadSettledConversation(conv, entry.ts, cursor)
      && inLegacyReviewScope(conv, entry, agentId))) return;
    return { conv, lastTs, source, legacy, legacyVersions, before: 0 };
  }
  const before = checkpoint && checkpoint.count <= source.entries.length
    && checkpoint.digest === prefixDigest(source, checkpoint.count) ? checkpoint.count : 0;
  if (before === source.entries.length) return;
  // After a sync merge an old turn may sit inside an already examined span.
  // Test individual evidence before charging the threshold or building the batch.
  const seen = checkpoint?.seen?.length ? new Set(checkpoint.seen) : undefined;
  let lastTs = 0;
  let hasUnread = false;
  for (let i = before; i < source.entries.length; i++) {
    const message = source.entries[i].metadata;
    if (message.deleted_at) continue;
    const ts = Date.parse(message.ts);
    if (!Number.isFinite(ts)) continue;
    lastTs = Math.max(lastTs, ts);
    if (seen?.has(message.evidenceDigest.slice(0, 32))) continue;
    // A verified prefix handles ties and out-of-order appends. Without it,
    // an old turn before the activity cursor cannot wake a former participant.
    if (!hasUnread && inReviewScope(message, agentId)
      && (before > 0 || seen || isUnreadSettledConversation(conv, ts, cursor))) hasUnread = true;
  }
  if (!hasUnread || !isUnreadSettledConversation(conv, lastTs, seen ? { ms: 0 } : cursor, idleBeforeMs)) return;
  return { conv, lastTs, source, before, seen };
}

/** Admission reads only unread rows in scope. The transcript keeps the
 * whole exchange, including replay context for missing or invalid checkpoints. */
async function readDialoguePage(uid: string, candidate: ReflectionCandidate, start: number,
  admission?: { agentId: string; cursor: TranscriptCursor }, limit = candidate.source.entries.length) {
  const { conv, source, before } = candidate;
  let stop = start;
  const indexes: number[] = [];
  let bytes = 0;
  while (stop < limit && indexes.length < 128 && bytes < 2_000_000) {
    const row = source.entries[stop++];
    if (row.metadata.deleted_at || candidate.seen?.has(row.metadata.evidenceDigest.slice(0, 32))) continue;
    if (admission) {
      if (!inReviewScope(row.metadata, admission.agentId)) continue;
      if (!before && !candidate.seen && !isUnreadSettledConversation(conv, Date.parse(row.metadata.ts), admission.cursor)) continue;
    }
    indexes.push(row.index);
    bytes += row.bytes;
  }
  const records = await historyMessages(uid, conv.conversation_id, indexes, source);
  return { stop, indexes, records };
}

/** Small exchanges stay pending without a new clock or a persisted attempt.
 * One user request (including automation) starts one round. Replies contribute
 * content, never extra rounds. Count only the text visible to reflection. */
export async function meetsReflectionThreshold(
  uid: string, agentId: string, conversations: Conversation[], cursor: TranscriptCursor,
  now: number, idleBeforeMs: number, progress?: MessageProgress,
): Promise<boolean> {
  let requests = 0;
  let quarters = 0;
  const admission = { agentId, cursor };
  const projectAccess = new Map<string, boolean>();
  function add(entry: TranscriptEntry): boolean {
    if (now - entry.ts >= MAX_PENDING_MS) return true;
    if (entry.kind === 'user' && ++requests >= MIN_REQUESTS) return true;
    quarters += estimateBudgetTokenQuarters(entry.text);
    return quarters >= MIN_CONTENT_TOKENS * 4;
  }
  for (const conv of conversations) {
    const candidate = await reflectionCandidate(uid, agentId, conv, cursor, idleBeforeMs,
      progress?.[conv.conversation_id], projectAccess);
    if (!candidate) continue;
    if (candidate.legacy) {
      if (candidate.legacy.some(entry => isUnreadSettledConversation(conv, entry.ts, cursor)
        && inLegacyReviewScope(conv, entry, agentId) && add(entry))) return true;
      continue;
    }
    let start = candidate.before;
    while (start < candidate.source.entries.length) {
      const { records, stop } = await readDialoguePage(uid, candidate, start, admission);
      for (const record of records) {
        const entry = dialogue(uid, record);
        if (entry && add(entry)) return true;
      }
      start = stop;
    }
  }
  return false;
}

/**
 * Build one batch of reflection evidence for an agent: the oldest unread,
 * settled conversations first. With progress, a large canonical task
 * continues from its verified prefix next batch. Session-only evidence and
 * callers without progress retain the legacy newest-message projection.
 *
 * @param uid       active user id
 * @param agentId   `_default` (Commander) or a specific agent_id
 * @param sinceMs   cursor: last activity of the last conversation already read
 * @param maxTokens safe evidence capacity after fixed prompt/tool reservations
 */
export async function buildTranscript(
  uid: string,
  agentId: string,
  sinceMs: number,
  maxTokens = MAX_TOKENS,
  opts: TranscriptOptions = {},
): Promise<TranscriptResult> {
  const isDefault = agentId === '_default';
  const cursor: TranscriptCursor = { ms: sinceMs, ...(opts.afterCid !== undefined ? { cid: opts.afterCid } : {}) };

  let convs: Conversation[];
  const memberSessionCids = new Set<string>();
  try {
    convs = await listConversations(uid);
    if (!isDefault) {
      for (const { cid } of listAgentGmemberFiles(uid, agentId)) memberSessionCids.add(cid);
    }
  } catch (err) {
    log.warn('Reflection conversation list unavailable', { error: logErrorSummary(err, { closed: true }) });
    return { ..._empty(), unavailable: true };
  }
  // The list's activity time is bumped on every append, so it is never older
  // than the newest message; a minute of slack keeps this a safe prefilter
  // that avoids opening the message index of conversations read long ago.
  const matched = convs.filter((c) => {
    if (!conversationBelongsToAgent(c, agentId, memberSessionCids) || c.processing) return false;
    const listed = Date.parse(c.last_active_at || '');
    return !Number.isFinite(listed) || listed + 60_000 >= sinceMs
      || (!!opts.progress?.[c.conversation_id]?.seen && listed >= (opts.idleBeforeMs ?? sinceMs) - REFLECTION_LOOKBACK_MS);
  });
  if (!matched.length) return _empty();

  // Single signal query covers the whole window; we partition by cid below.
  // For `_default` we pass `aid: null` (any commander-scope signal outside
  // the SYSTEM_EVENT_TYPES whitelist is filtered out anyway, so a
  // permissive aid filter for _default is fine).
  let windowSignals: Signal[] = [];
  try {
    windowSignals = await querySignalsForUser(uid, {
      since: new Date(sinceMs).toISOString(),
      types: SYSTEM_EVENT_TYPES,
      ...(isDefault ? {} : { aid: agentId }),
    });
  } catch (err) {
    log.warn('Reflection signals unavailable', { error: logErrorSummary(err, { closed: true }) });
  }

  // Index metadata first; read canonical bodies only for the batch.
  // A present canonical file is authoritative even if all its rows were deleted.
  const candidates: ReflectionCandidate[] = [];
  try {
    const projectAccess = opts.progress ? new Map<string, boolean>() : undefined;
    for (const conv of matched) {
      const candidate = await reflectionCandidate(uid, agentId, conv, cursor, opts.idleBeforeMs,
        opts.progress?.[conv.conversation_id], projectAccess);
      if (candidate) candidates.push(candidate);
    }
    candidates.sort((a, b) => {
      if (a.lastTs !== b.lastTs) return a.lastTs - b.lastTs;
      // Use the same ID ordering as the persisted cursor predicate.
      const left = a.conv.conversation_id;
      const right = b.conv.conversation_id;
      if (left === right) return 0;
      return left < right ? -1 : 1;
    });
    if (!candidates.length) return _empty();

    const budget = Number.isFinite(maxTokens) ? Math.max(0, Math.min(MAX_TOKENS, Math.floor(maxTokens))) : 0;
    const actor = isDefault ? 'commander' : agentId;
    const header = `## Task conversations for ${actor} (activity since ${_fmtSinceLabel(sinceMs)})\n\n`;
    let quarters = estimateBudgetTokenQuarters(header) + estimateBudgetTokenQuarters(OMISSION_MARKER);
    const sections: ConvSection[] = [];
    const progress: MessageProgress = Object.create(null);
    const windows: ReflectionWindow[] = [];
    const ranges: DeferredReview[] = [];
    const sources = new Map<string, MessageSource>();
    let failureThrough: TranscriptCursor | undefined;
    let covered = 0;
    let through: TranscriptCursor | undefined;
    for (const candidate of candidates) {
      if (covered >= MAX_CONVS) break;
      const { conv, source, before } = candidate;
      const cid = conv.conversation_id;
      const project = conv.project_id && opts.projectLabel ? opts.projectLabel(conv.project_id) : undefined;
      const incremental = !!opts.progress && !!source.stamp;
      const entries: TranscriptEntry[] = candidate.legacy ?? [];
      const section: ConvSection = { conv, entries, ...(project ? { project } : {}) };
      let end = before;
      let pageCost = quarters + estimateBudgetTokenQuarters(formatConvSection(section) + '\n\n');
      // Seek only unseen records. Stop reading once the first complete message
      // no longer fits. A partial batch never advances the conversation cursor.
      while (end < source.entries.length) {
        const { stop, indexes, records } = await readDialoguePage(uid, candidate, end);
        let full = false;
        for (let i = 0; i < records.length; i++) {
          const entry = dialogue(uid, records[i]);
          if (!entry) continue;
          pageCost += estimateBudgetTokenQuarters(renderEntry(entry) + '\n\n');
          if (incremental && pageCost > budget * 4) {
            end = indexes[i];
            full = true;
            break;
          }
          entries.push(entry);
        }
        if (full) break;
        end = stop;
      }
      const partial = end < source.entries.length;
      if (partial && sections.length) break;
      if (partial && !entries.length) {
        // This row alone exceeds the whole batch. Retry it first. If the
        // retry limit is reached, skip only this row and keep its successors.
        const failed = { ms: candidate.lastTs, cid };
        // Even a final row needs a verified resume position: appending a new
        // message later would otherwise make this row block the next batch.
        progress[cid] = { count: end + 1, digest: prefixDigest(source, end + 1) };
        return { ..._empty(), capacityExceeded: true,
          through: end + 1 < source.entries.length ? through ?? cursor : failed,
          failureThrough: failed, progress, remaining: candidates.length };
      }
      const firstTs = entries[0]?.ts;
      const lastTs = entries[entries.length - 1]?.ts;
      for (const signal of windowSignals) {
        if (signal.cid !== conv.conversation_id) continue;
        const entry = renderSignalEntry(signal);
        if (entry && (!incremental || (!partial && before === 0)
          || (firstTs !== undefined && entry.ts >= firstTs && entry.ts <= lastTs))) {
          const cost = estimateBudgetTokenQuarters(renderEntry(entry) + '\n\n');
          if (!incremental || pageCost + cost <= budget * 4) { entries.push(entry); pageCost += cost; }
        }
      }
      entries.sort((a, b) => a.ts - b.ts);
      const cost = !entries.length ? 0 : incremental ? pageCost - quarters : sectionQuarters(section);
      // Keep later conversations intact for the next batch.
      if (sections.length && quarters + cost > budget * 4) break;
      quarters += cost;
      if (entries.length) {
        sections.push(section);
        windows.push({ cid, projectId: conv.project_id, stamp: source.stamp, before, legacyVersions: candidate.legacyVersions });
      }
      if (incremental && entries.length) {
        // Only local continuations need extra proof. The usual verified
        // prefix and a selection from row zero already cover the whole span.
        if (before && opts.progress?.[cid] !== opts.confirmedProgress?.[cid]) sources.set(cid, source);
        const seen = source.entries.slice(Math.max(before, end - MAX_SEEN_PER_CHAT), end)
          .map(row => row.metadata.evidenceDigest.slice(0, 32));
        progress[cid] = { count: end, digest: prefixDigest(source, end), seen };
      }
      if (opts.progress && entries.length) ranges.push({ cid, projectId: conv.project_id, before,
        ...(incremental ? { end: { count: end, digest: progress[cid].digest } } : { legacyThroughMs: candidate.lastTs }) });
      if (partial) {
        failureThrough = { ms: candidate.lastTs, cid };
        through ??= cursor;
        break;
      }
      covered += 1;
      // A late insertion must never move the actor's activity cursor backwards.
      through = isUnreadSettledConversation(conv, candidate.lastTs, cursor)
        ? { ms: candidate.lastTs, cid: conv.conversation_id } : cursor;
    }
    const result = sections.length
      ? fitTranscript(sections, candidates.length, agentId, sinceMs, maxTokens)
      : _empty();
    // A legacy conversation whose newest message alone exceeds the budget is
    // unavailable evidence, not a quiet window: the caller retries it and,
    // after its failure streak, skips past it using `through`.
    if (result.capacityExceeded) return { ...result, ...(through ? { through } : {}), remaining: candidates.length };
    const fresh = { ...result, ...(through ? { through } : {}), remaining: candidates.length - covered,
      ...(opts.progress ? { progress, windows, failureThrough, ranges } : {}) };
    const selected = fresh.text && opts.deferred?.length && opts.progress
      ? await includeDeferred(uid, agentId, convs, fresh, budget, opts, sources) : fresh;
    if (opts.confirmedProgress && selected.progress && sources.size) {
      certifySelection(selected, sources, opts.confirmedProgress);
    }
    return selected;
  } catch {
    log.warn('Reflection conversation source unavailable');
    return { ..._empty(), unavailable: true };
  }
}

/** The local resume offset can jump over a failed page. Only join contiguous
 * reviewed ranges to a verified prefix. Keep individual receipts beyond a gap
 * so another desktop can review the missing rows without replaying the suffix. */
function certifySelection(selected: TranscriptResult, sources: Map<string, MessageSource>, confirmed: MessageProgress): void {
  const progress = selected.progress;
  if (!progress) return;
  const ranges = [...(selected.includedDeferred ?? []), ...(selected.ranges ?? [])];
  for (const [cid, source] of sources) {
    const spans = ranges.filter(row => row.cid === cid && row.end).sort((a, b) => a.before - b.before);
    if (!spans.length) continue;
    const prior = confirmed[cid];
    let count = prior && prior.count <= source.entries.length && prefixDigest(source, prior.count) === prior.digest
      ? prior.count : 0;
    const seen: string[] = [];
    for (const span of spans) {
      const end = span.end!.count;
      if (span.before <= count) count = Math.max(count, end);
      for (let i = Math.max(span.before, end - MAX_SEEN_PER_CHAT); i < end; i++) {
        seen.push(source.entries[i].metadata.evidenceDigest.slice(0, 32));
      }
    }
    const digest = progress[cid]?.count === count ? progress[cid].digest : prefixDigest(source, count);
    progress[cid] = { count, digest, seen: seen.slice(-MAX_SEEN_PER_CHAT) };
  }
}

// Keep fresh evidence and its cursor intact. At most one batch of references
// is inspected. A changed source or an unavailable project cannot fail fresh work.
async function includeDeferred(uid: string, agentId: string, convs: Conversation[], fresh: TranscriptResult,
  budget: number, opts: TranscriptOptions, sources: Map<string, MessageSource>): Promise<TranscriptResult> {
  const windows = [...(fresh.windows ?? [])];
  const live = new Map(convs.map(conv => [conv.conversation_id, conv]));
  const included: DeferredReview[] = [];
  let text = fresh.text;
  let projects = fresh.projectIds;
  let cost = projects.length ? opts.projectCost?.(projects) ?? 0 : 0;
  let remaining = budget - estimateBudgetTokens(text);
  for (const row of (opts.deferred ?? []).slice(0, MAX_CONVS)) {
    if (windows.length >= MAX_CONVS || remaining <= cost) break;
    const conv = live.get(row.cid);
    if (!conv || (conv.project_id || '') !== (row.projectId || '') || conv.processing) continue;
    if (opts.idleBeforeMs !== undefined && Date.parse(conv.last_active_at || '') > opts.idleBeforeMs) continue;
    const current = windows.find(w => w.cid === row.cid);
    if (current && (!row.end || current.before < row.end.count)) continue;
    try {
      const window: ReflectionWindow = { cid: row.cid, before: row.before, projectId: row.projectId, stamp: '' };
      if (!await reflectionWindowVisible(uid, agentId, window)) continue;
      const source = await historyMessageIndex(uid, row.cid);
      if (current && current.stamp !== source.stamp) continue;
      window.stamp = source.stamp;
      const entries: TranscriptEntry[] = [];
      if (row.end) {
        if (!source.stamp || source.entries.length < row.end.count
          || prefixDigest(source, row.end.count) !== row.end.digest) continue;
        const candidate = { conv, source, before: row.before, lastTs: 0 };
        for (let start = row.before; start < row.end.count;) {
          const page = await readDialoguePage(uid, candidate, start, undefined, row.end.count);
          for (const message of page.records) {
            const entry = dialogue(uid, message);
            if (entry) entries.push(entry);
          }
          start = page.stop;
        }
      } else if (!source.stamp && row.legacyThroughMs !== undefined) {
        window.legacyVersions = new Map();
        const legacy = legacyConversationEntries(uid, conv, window.legacyVersions);
        const through = row.legacyThroughMs;
        if (legacy.some(e => e.ts > through) || !legacy.some(e => inLegacyReviewScope(conv, e, agentId))) continue;
        for (const entry of legacy) entries.push(entry);
      }
      if (!entries.length) continue;
      entries.sort((a, b) => a.ts - b.ts);
      const project = row.projectId && opts.projectLabel?.(row.projectId);
      const section = '\n\n## Earlier activity pending review\n\n' + formatConvSection({ conv, entries, project });
      const tokens = estimateBudgetTokens(section);
      if (tokens + cost > remaining) continue;
      if (project && !projects.includes(project)) {
        const expanded = [...projects, project];
        // Charge each additional project's standalone cost conservatively.
        // Never reload every previous project's memory for every candidate.
        const nextCost = cost + (opts.projectCost?.([project]) ?? 0);
        if (tokens + nextCost > remaining) continue;
        projects = expanded;
        cost = nextCost;
      }
      remaining -= tokens;
      text += section;
      included.push(row);
      if (row.end) sources.set(row.cid, source);
      if (!current) windows.push(window);
    } catch (err) {
      log.warn('Deferred reflection source unavailable', { error: logErrorSummary(err, { closed: true }) });
    }
  }
  return { ...fresh, text, windows, projectIds: projects, includedDeferred: included,
    stats: { ...fresh.stats, convsIncluded: windows.length, estimatedTokens: estimateBudgetTokens(text) } };
}

function sectionQuarters(section: ConvSection): number {
  const heading = formatConvSection({ ...section, entries: [] }) + '\n\n';
  return section.entries.reduce((sum, entry) => sum + estimateBudgetTokenQuarters(renderEntry(entry) + '\n\n'),
    estimateBudgetTokenQuarters(heading));
}

/** Legacy-only recovery: read all participating actors, never duplicate an
 * existing canonical conversation with injected private session history. */
function legacyConversationEntries(uid: string, conv: Conversation, versions: Map<string, string>): TranscriptEntry[] {
  const gconv = readSessionJsonl(uid, conv.session_id, versions);
  const entries = [...extractUserEntries(gconv),
    ...extractAgentEntries(gconv).map((entry) => ({ ...entry, actor: 'commander' }))];
  const directory = path.dirname(cloudSessionFileFor(uid, conv.session_id));
  const prefix = `gmember-${conv.conversation_id}-`;
  let names: string[] = [];
  try { names = fs.readdirSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return entries;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.jsonl')) continue;
    const actor = name.slice(prefix.length, -6);
    entries.push(...extractAgentEntries(readSessionJsonl(uid, name.slice(0, -6), versions))
      .map((entry) => ({ ...entry, actor })));
  }
  return entries;
}

/** Oldest task first, then oldest whole message. Token scans are linear in
 * rendered input size; deletion never rescans all remaining message bodies. */
function fitTranscript(sections: ConvSection[], considered: number, agentId: string, sinceMs: number, maxTokens: number): TranscriptResult {
  if (!sections.length) return _empty();
  const budget = Number.isFinite(maxTokens) ? Math.max(0, Math.min(MAX_TOKENS, Math.floor(maxTokens))) : 0;
  const created = (section: ConvSection) => {
    const ts = Date.parse(section.conv.created_at);
    return Number.isFinite(ts) ? ts : section.entries[0].ts;
  };
  sections.sort((a, b) => created(a) - created(b) || a.conv.conversation_id.localeCompare(b.conv.conversation_id));
  const actor = agentId === '_default' ? 'commander' : agentId;
  const header = `## Task conversations for ${actor} (activity since ${_fmtSinceLabel(sinceMs)})\n\n`;
  const omission = OMISSION_MARKER;
  const rows = sections.map((section) => {
    const heading = formatConvSection({ ...section, entries: [] }) + '\n\n';
    const messages = section.entries.map((entry) => renderEntry(entry) + '\n\n');
    return { heading, headingCost: estimateBudgetTokenQuarters(heading), messages, project: section.project,
      costs: messages.map((text) => estimateBudgetTokenQuarters(text)), start: 0 };
  });
  let quarters = estimateBudgetTokenQuarters(header) + rows.reduce((sum, row) =>
    sum + row.headingCost + row.costs.reduce((a, b) => a + b, 0), 0) - 2; // Final two newlines are not emitted.
  let removed = false;
  if (quarters > budget * 4) {
    quarters += estimateBudgetTokenQuarters(omission);
    for (const row of rows) {
      while (row.start < row.messages.length && quarters > budget * 4) {
        quarters -= row.costs[row.start++];
        removed = true;
        if (row.start === row.messages.length) quarters -= row.headingCost;
      }
      if (quarters <= budget * 4) break;
    }
  }
  const kept = rows.filter((row) => row.start < row.messages.length);
  const dropped = Math.max(0, considered - sections.length) + rows.filter((row) => row.start > 0).length;
  if (!kept.length) return { ..._result('', considered, 0, dropped), capacityExceeded: true };
  const text = (header + (removed ? omission : '') + kept.map((row) =>
    row.heading + row.messages.slice(row.start).join('')).join('')).trimEnd();
  const projectIds = [...new Set(kept.flatMap((row) => row.project ? [row.project] : []))];
  return { ..._result(text, considered, kept.length, dropped), projectIds };
}

// ── Helpers ─────────────────────────────────────────────────────────────

function _fmtSinceLabel(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

function _empty(): TranscriptResult {
  return { text: '', remaining: 0, projectIds: [], stats: { convsConsidered: 0, convsIncluded: 0, convsTruncated: 0, estimatedTokens: 0 } };
}

function _result(text: string, considered: number, included: number, truncated: number): TranscriptResult {
  const estimatedTokens = estimateTokens(text);
  if (truncated > 0) {
    log.info(`transcript: ${included}/${considered} convs included, ${truncated} omitted or cropped (caps), ~${estimatedTokens} tokens`);
  }
  return { text, remaining: 0, projectIds: [], stats: { convsConsidered: considered, convsIncluded: included, convsTruncated: truncated, estimatedTokens } };
}

// ── Test seam ───────────────────────────────────────────────────────────

export const _internals = {
  fitTranscript,
  parseMsgWrapper,
  extractUserEntries,
  extractAgentEntries,
  renderSignalEntry,
  formatConvSection,
  renderEntry,
  formatTs,
};
