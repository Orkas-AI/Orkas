/**
 * Reflection orchestrator — the single trigger for metacognitive reflection.
 *
 * Replaces the old startup-only `reflection-trigger.ts` and the per-turn
 * `runner.evaluateReflection` path. Per `Common/docs/plans/reflection-redesign.md`:
 *
 *   - One scheduler: check after the measured startup window (offset via
 *     util/boot_init.ts) and every `CHECK_INTERVAL_MS` thereafter via a
 *     setTimeout chain. A check starts a cycle only when no task is running
 *     and the user has been away for `USER_IDLE_MS`; otherwise it waits for
 *     the next check (requester-confirmed 2026-11-26, replacing the 14h
 *     cadence and its single busy retry).
 *   - Reading position: each agent keeps a cursor at the last activity of
 *     the last conversation it read. A cycle reads only conversations that
 *     have been quiet for `CONVERSATION_IDLE_MS`, oldest first, in up to
 *     `MAX_BATCHES_PER_AGENT` budget-filled batches, so nothing selected is
 *     dropped and a conversation is read again only after new messages.
 *   - External CLI Agents are never reviewed: they learn in their own native
 *     memory, and their turns never load the note written here
 *     (requester-confirmed 2026-12-28).
 *   - Per-agent gating: 6h min cooldown plus enough unread, settled
 *     dialogue or a pending exchange old enough to review. Recheck unread
 *     dialogue between batches unless finishing a split conversation.
 *     The former 7-day max-gap fallback forced a cycle for
 *     idle agents whose transcript is empty by construction, and because a
 *     failure never advanced the timestamp those agents re-occupied the cap
 *     every cycle forever — 21 consecutive cycles produced 0 reflections on
 *     the machine this was diagnosed on, all five slots held by the same
 *     idle agents.
 *   - Per-cycle cap: at most `MAX_AGENTS_PER_CYCLE`; eligible-but-deferred
 *     agents wait for the next cycle (no agents lost).
 *   - Sequential execution, bounded per batch (`PER_AGENT_TIMEOUT_MS`) and
 *     yielding to foreground work before each batch. An admitted batch
 *     finishes and keeps its progress and cooldown. A transient failure
 *     (provider, unreadable sources) does not advance the
 *     timestamp, so the next cycle retries — but it does stamp the attempt:
 *     cooldown and cap ordering key off the last attempt. Failure backoff
 *     starts at 8h and doubles up to 64h, so a failing agent cannot hold the
 *     head of the queue every cycle. After `MAX_FAILURE_STREAK` failures in
 *     a row, park the selected ranges for a later admitted batch with room.
 *     An examined window does advance the baseline
 *     — whether it produced an update, nothing worth saving, or held no
 *     activity — because re-reading the same span can only reach the same
 *     conclusion while starving agents that do have new activity.
 *   - A cycle is skipped outright while every configured model candidate
 *     is cooling down: running it could only burn a failed attempt per
 *     agent, and the dirty scan plus runner build before the first model
 *     call are not free.
 *
 * Background work; every cycle enters through the shared boot/background
 * admission queue. Tests inject `reflect`, `now`, and timing knobs via
 * `runOneCycle`.
 */

import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { ToolResult } from '#core-agent';
import { beginReflection } from './reflection-coordination';
import { COMPRESSION_TIMEOUT_MS } from './reflection-compression';
import { isDeepStrictEqual } from 'node:util';
import { MAX_CHECKPOINTS, mergeCheckpoint, mergeReflectionProgress, validProgress,
  REFLECTION_LOOKBACK_MS, type ReflectionProgress } from './reflection-progress';
import { userReflectionProgressFile, userReflectionStateFile, userLocalConfigDir } from '../paths';
import { readJsonSync, writeJsonSync } from '../storage';
import { createLogger } from '../logger';
import { logErrorSummary, maskId } from '../util/log-redact';
import { listAgents } from './agents';
import { listConversations, type Conversation } from './chats';
import * as metacognition from './metacognition';
import {
  buildTranscript, conversationBelongsToAgent, isUnreadSettledConversation, listAgentGmemberFiles,
  meetsReflectionThreshold, reflectionWindowsCurrent,
  MAX_CONVS, type TranscriptCursor, type MessageProgress, type ReflectionWindow, type DeferredReview,
} from './reflection-transcript';
import { buildRunner } from '../model/core-agent/runner';
import { resolveLanguageForUser } from './config';
import { getLocaleMeta } from '../i18n';
import { scheduleBootBackground, isBootAdmissionIdle, type ScheduledBootBackgroundTask } from '../util/boot_init';
import { registerUserSwitchHook } from './user-switch-hooks';
import { getActiveUserId } from './users';
import { allConfiguredModelsCooledDown } from './auth';
type ReflectionErrorCode =
  | 'transcript_unavailable'
  | 'write_failed'
  | 'empty_response'
  | 'cancelled'
  | 'timeout'
  | 'runner_unavailable'
  | 'no_provider'
  | 'max_loops'
  | 'model_unavailable'
  | 'llm_error'
  | 'context_overflow'
  | 'unknown';
import { CONSERVATIVE_CJK_WEIGHT, estimateBudgetTokens } from '../util/token-estimate';
import { ENTRY_CHAR_LIMIT } from './memory-store';
import { reflectionMemoryEvidence } from './memory';

const log = createLogger('reflection-orchestrator');

// ── Constants (per plan §2.1) ────────────────────────────────────────────

/** Interval between checks; a check runs a cycle only when the user is away. */
export const CHECK_INTERVAL_MS = 30 * 60 * 1000;
/** How long the user must have been inactive (and no task running) before a
 *  check starts a cycle, so reflection does not compete with active work. */
export const USER_IDLE_MS = 10 * 60 * 1000;
/** A conversation is read only once it has been quiet this long, so the
 *  reflection sees a settled task rather than one still in progress. */
export const CONVERSATION_IDLE_MS = 60 * 60 * 1000;
/** Maximum batches per agent per cycle. Unread work waits for a later cycle. */
export const MAX_BATCHES_PER_AGENT = 3;
/** Minimum gap between reflections for the same agent (anti-thrash). */
export const MIN_COOLDOWN_MS = 6 * 3600 * 1000;
/** Lookback at first admission. Retries retain that lower bound. */
export const DEFAULT_LOOKBACK_MS = REFLECTION_LOOKBACK_MS;
/** Per-cycle agent cap — defer overflow to next cycle. */
export const MAX_AGENTS_PER_CYCLE = 5;
/** Ceiling for one batch of an agent's reflection. A real one (read both meta
 *  files, write an update) measured ~25s; the pathological bound is five
 *  model calls. Exceeding it fails that agent alone — the cycle continues. */
export const PER_AGENT_TIMEOUT_MS = 300 * 1000;
/** One retry per selected batch. Deferred material cannot start another run. */
export const MAX_FAILURE_STREAK = 2;
/** Keep retry timing independent of the normal reflection interval. */
const FAILURE_COOLDOWNS_MS = [8, 16, 32, 64].map(hours => hours * 3600 * 1000);
/** Sentinel agent id covering all `normal` (no-agent-bound) conversations. */
export const DEFAULT_AGENT_ID = '_default';
/** Room the reflection's own tools need after the evidence. The note is
 * already in the prompt and its write returns only a short receipt, so the
 * note needs one full replacement: its character limit. Without this room the
 * evidence filled the whole safe capacity and the round after the first tool
 * call always overflowed (2026-11-25 review); an overflow after the last write
 * is already counted as reflected. Counted at the conservative CJK weight,
 * plus framing. Requester-confirmed 2026-11-26 (about 22,000 for the two-note
 * tool; one note brings it to 11,500). */
export const REFLECTION_NOTE_TOOL_RESERVE_TOKENS = Math.ceil(CONSERVATIVE_CJK_WEIGHT
  * metacognition.EXPERIENCE_CHAR_LIMIT) + 1_000;
/** Commander's reflection also writes memory: a few added or updated entries
 *  and their short receipts, or reading two entries at the full entry limit. */
export const REFLECTION_MEMORY_TOOL_ROOM_CHARS = 2 * ENTRY_CHAR_LIMIT;
export const REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS = REFLECTION_NOTE_TOOL_RESERVE_TOKENS
  + Math.ceil(CONSERVATIVE_CJK_WEIGHT * REFLECTION_MEMORY_TOOL_ROOM_CHARS);
/** The restricted memory tool lists the batch's projects in its schema: a
 *  property and one enum value per project, counted generously. */
const PROJECT_SCHEMA_TOKENS = 60;
const PROJECT_SCHEMA_TOKENS_PER_ID = 12;

// ── State IO (kept compatible with old reflection-state.json) ────────────

export interface ReflectionState {
  /** Local lower bound for a pending first review. Never counts as progress or cooldown. */
  initialSinceMs?: Record<string, number>;
  /** Verified canonical prefixes, per actor and conversation. */
  messageProgress?: Record<string, MessageProgress>;
  /** Device-only continuation after a successful suffix beyond a skipped range. */
  localResume?: Record<string, MessageProgress>;
  /** An exhausted page is a continuation hint, never a successful checkpoint. */
  skippedPage?: Record<string, MessageProgress[string] & { cid: string }>;
  /** ISO timestamp per agent id (or `_default`): when this agent's activity
   *  window was last examined. It is the baseline for the next transcript and
   *  for the cooldown, so it also advances when the examination found nothing
   *  to reflect on. The field name is kept for on-disk compatibility with
   *  existing `reflection-state.json` files. */
  lastReflectedAt: Record<string, string>;
  /** Conversation id at `lastReflectedAt` for agents whose cursor came from a
   *  read batch; breaks ties between conversations with the same last
   *  activity. Absent for cursors written before 2026-11-26 (examination
   *  times), which then compare by time alone. */
  lastReflectedCid?: Record<string, string>;
  /** ISO timestamp per agent id: when this agent was last attempted, whether
   *  or not it succeeded. Cooldown and cap ordering use the later of this and
   *  `lastReflectedAt`, so an agent that keeps failing goes to the back of the
   *  queue instead of re-occupying a cap slot every cycle. Absent in state
   *  files written before this field existed. */
  lastAttemptAt?: Record<string, string>;
  /** Consecutive failed attempts per agent id. Cleared on success and when
   *  the window is parked after `MAX_FAILURE_STREAK`. */
  failureStreak?: Record<string, number>;
  /** Only consecutive failures with the same selected end may consume a batch. */
  failedBatch?: Record<string, { through: TranscriptCursor; count: number; digest?: string }>;
  deferred?: Record<string, Array<DeferredReview & { exhausted?: true }>>;
}

function cleanIsoMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') clean[k] = v;
  }
  return Object.keys(clean).length ? clean : undefined;
}

function cleanPositiveIntegerMap(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) clean[k] = v;
  }
  return Object.keys(clean).length ? clean : undefined;
}

function readLocalState(uid: string): ReflectionState {
  const file = userReflectionStateFile(uid);
  if (!fs.existsSync(file)) return { lastReflectedAt: {} };
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || !data.lastReflectedAt || typeof data.lastReflectedAt !== 'object') {
      log.warn('reflection-state.json malformed; treating as empty', {
        user_id: maskId(uid),
      });
      return { lastReflectedAt: {} };
    }
    const readProgress = (raw: Record<string, MessageProgress>) => {
      const result: Record<string, MessageProgress> = Object.create(null);
      for (const [actor, rows] of Object.entries(raw ?? {})) {
        if (!rows || typeof rows !== 'object') continue;
        const valid = Object.entries(rows).filter(([, row]) => validProgress(row));
        if (valid.length) result[actor] = Object.fromEntries(valid.slice(-MAX_CHECKPOINTS));
      }
      return result;
    };
    const messageProgress = readProgress(data.messageProgress);
    const localResume = readProgress(data.localResume);
    const deferred: NonNullable<ReflectionState['deferred']> = Object.create(null);
    for (const [actor, rows] of Object.entries(data.deferred ?? {})) {
      if (!Array.isArray(rows)) continue;
      const valid: typeof deferred[string] = [];
      for (const row of rows.slice(-MAX_CHECKPOINTS)) {
        if (!row || typeof row.cid !== 'string' || !row.cid || !Number.isSafeInteger(row.before)
          || row.before < 0 || (row.projectId !== undefined && typeof row.projectId !== 'string')) continue;
        const scope = { cid: row.cid, projectId: row.projectId, before: row.before };
        if (validProgress(row.end) && row.end.count > row.before) {
          valid.push({ ...scope, end: { count: row.end.count, digest: row.end.digest },
            ...(row.exhausted === true ? { exhausted: true } : {}) });
        } else if (row.end === undefined && Number.isSafeInteger(row.legacyThroughMs)) {
          valid.push({ ...scope, legacyThroughMs: row.legacyThroughMs });
        }
      }
      if (valid.length) deferred[actor] = valid;
    }
    const skippedPage: NonNullable<ReflectionState['skippedPage']> = Object.create(null);
    for (const [actor, value] of Object.entries(data.skippedPage ?? {})) {
      const row = value as NonNullable<ReflectionState['skippedPage']>[string];
      if (validProgress(row) && typeof row.cid === 'string' && row.cid) {
        skippedPage[actor] = { cid: row.cid, count: row.count, digest: row.digest };
      }
    }
    const clean = cleanIsoMap(data.lastReflectedAt) ?? {};
    const lastReflectedCid = cleanIsoMap(data.lastReflectedCid);
    const lastAttemptAt = cleanIsoMap(data.lastAttemptAt);
    const initialSinceMs = cleanPositiveIntegerMap(data.initialSinceMs);
    const failureStreak = cleanPositiveIntegerMap(data.failureStreak);
    const failedBatch: NonNullable<ReflectionState['failedBatch']> = {};
    for (const [id, value] of Object.entries(data.failedBatch ?? {})) {
      const entry = value as NonNullable<ReflectionState['failedBatch']>[string] | null;
      if (entry && Number.isSafeInteger(entry.count) && entry.count > 0 && Number.isFinite(entry.through?.ms)
        && (entry.through.cid === undefined || typeof entry.through.cid === 'string')) {
        failedBatch[id] = { through: entry.through, count: entry.count,
          ...(typeof entry.digest === 'string' && /^[a-f0-9]{64}$/.test(entry.digest) ? { digest: entry.digest } : {}) };
      }
    }
    return {
      ...(Object.keys(deferred).length ? { deferred } : {}),
      ...(Object.keys(failedBatch).length ? { failedBatch } : {}),
      lastReflectedAt: clean,
      ...(initialSinceMs ? { initialSinceMs } : {}),
      ...(Object.keys(messageProgress).length ? { messageProgress } : {}),
      ...(Object.keys(localResume).length ? { localResume } : {}),
      ...(Object.keys(skippedPage).length ? { skippedPage } : {}),
      ...(lastReflectedCid ? { lastReflectedCid } : {}),
      ...(lastAttemptAt ? { lastAttemptAt } : {}),
      ...(failureStreak ? { failureStreak } : {}),
    };
  } catch (err) {
    log.warn('reflection-state.json parse failed; treating as empty', {
      user_id: maskId(uid),
      error: logErrorSummary(err, { closed: true }),
    });
    return { lastReflectedAt: {} };
  }
}

export function readReflectionState(uid: string): ReflectionState {
  const local = readLocalState(uid);
  const shared = readJsonSync(userReflectionProgressFile(uid));
  const { messageProgress } = mergeReflectionProgress(shared, local);
  if (!Object.keys(messageProgress).length) return local;
  const state = { ...local, messageProgress };
  // Upgrade existing installations even when all their conversations are quiet.
  // Commit the shared file before removing the old checkpoints from local state.
  if (local.messageProgress) writeReflectionState(uid, state);
  return state;
}

export function writeReflectionState(uid: string, state: ReflectionState): void {
  const { messageProgress, ...local } = state;
  if (messageProgress) {
    const file = userReflectionProgressFile(uid);
    const current = readJsonSync(file);
    const merged = mergeReflectionProgress(current, { messageProgress });
    if (!isDeepStrictEqual(current, merged)) {
      writeJsonSync(file, merged);
    }
  }
  writeJsonSync(userReflectionStateFile(uid), local);
}

function parseIsoMs(iso: string | undefined): number {
  return iso ? Date.parse(iso) : NaN;
}

function resumeProgress(state: ReflectionState, agentId: string): MessageProgress {
  const progress = { ...state.messageProgress?.[agentId] };
  // Parked rows are excluded from the admission thresholds, never recorded
  // as successful reviews. Later appends must qualify on their own.
  const advanceLocal = (cid: string, end?: MessageProgress[string]) => {
    const prior = progress[cid];
    if (end && end.count > (prior?.count ?? 0)) {
      progress[cid] = prior?.seen ? { ...end, seen: prior.seen } : end;
    }
  };
  for (const [cid, row] of Object.entries(state.localResume?.[agentId] ?? {})) advanceLocal(cid, row);
  for (const { cid, end } of state.deferred?.[agentId] ?? []) advanceLocal(cid, end);
  const skipped = state.skippedPage?.[agentId];
  if (skipped) advanceLocal(skipped.cid, { count: skipped.count, digest: skipped.digest });
  return progress;
}

function commitProgress(state: ReflectionState, agentId: string, progress?: MessageProgress, reviewedAtMs?: number,
  ranges?: DeferredReview[]): MessageProgress {
  const recent = new Map(Object.entries(state.messageProgress?.[agentId] ?? {}));
  if (!progress || !Object.keys(progress).length) return resumeProgress(state, agentId);
  const skipped = state.skippedPage?.[agentId];
  if (skipped && progress[skipped.cid]) delete state.skippedPage![agentId];
  for (const [cid, row] of Object.entries(progress)) {
    const merged = mergeCheckpoint(recent.get(cid), row.seen && reviewedAtMs ? { ...row, reviewedAtMs } : row);
    recent.delete(cid);
    recent.set(cid, merged);
  }
  const merged = Object.fromEntries([...recent].slice(-MAX_CHECKPOINTS));
  state.messageProgress = { ...state.messageProgress, [agentId]: merged };
  // Individual cloud receipts are bounded. A long suffix must still resume at
  // its exact end here, even after the originating skipped page is retired.
  const local = new Map(Object.entries(state.localResume?.[agentId] ?? {}));
  for (const { cid, end } of ranges ?? []) {
    if (!end) continue;
    local.delete(cid);
    if (end.count > (progress[cid]?.count ?? 0)) local.set(cid, end);
  }
  if (local.size) {
    state.localResume = { ...state.localResume, [agentId]: Object.fromEntries([...local].slice(-MAX_CHECKPOINTS)) };
  } else if (state.localResume) {
    delete state.localResume[agentId];
    if (!Object.keys(state.localResume).length) delete state.localResume;
  }
  return resumeProgress(state, agentId);
}

// Remove only the ranges actually included, even if the combined attempt
// failed. The next standalone retry then contains just the new selection.
function settleDeferred(state: ReflectionState, actor: string, selection?: ReflectSelection, failureCount = 0): void {
  const queue = state.deferred?.[actor] ?? [];
  const additions = failureCount >= MAX_FAILURE_STREAK ? selection?.ranges ?? [] : [];
  if (!queue.length && !additions.length) return;
  const key = (row: DeferredReview) => JSON.stringify([row.cid, row.projectId, row.before, row.end?.digest, row.legacyThroughMs]);
  const included = new Set(selection?.includedDeferred?.map(key));
  const rest = queue.filter(row => !included.has(key(row))
    && !(row.exhausted && !failureCount && selection?.progress?.[row.cid]));
  // Rotate past stale or too-large candidates so they cannot starve later ones.
  if (rest.length > MAX_CONVS) rest.push(...rest.splice(0, MAX_CONVS - included.size));
  // Keep the verified boundary after a failed combined attempt, otherwise
  // the fresh retry would replay the entire conversation from row zero.
  const reviewed: MessageProgress = Object.create(null);
  for (const row of selection?.includedDeferred ?? []) {
    if (!row.end || row.end.count <= (state.messageProgress?.[actor]?.[row.cid]?.count ?? 0)) continue;
    if (failureCount) rest.push({ ...row, exhausted: true });
    else if (!selection?.progress?.[row.cid]) reviewed[row.cid] = row.end;
  }
  if (Object.keys(reviewed).length) commitProgress(state, actor, reviewed);
  if (rest.length + additions.length > MAX_CHECKPOINTS) log.warn('Deferred reflection reference limit reached');
  const rows = [...rest, ...additions].slice(-MAX_CHECKPOINTS);
  if (rows.length) state.deferred = { ...state.deferred, [actor]: rows };
  else if (state.deferred) {
    delete state.deferred[actor];
    if (!Object.keys(state.deferred).length) delete state.deferred;
  }
}

/** Move an agent's reading position on `state` in place. */
function setCursor(state: ReflectionState, agentId: string, cursor: TranscriptCursor): void {
  state.lastReflectedAt[agentId] = new Date(cursor.ms).toISOString();
  if (state.initialSinceMs) {
    delete state.initialSinceMs[agentId];
    if (!Object.keys(state.initialSinceMs).length) delete state.initialSinceMs;
  }
  if (cursor.cid !== undefined) {
    state.lastReflectedCid = { ...(state.lastReflectedCid ?? {}), [agentId]: cursor.cid };
  } else if (state.lastReflectedCid) {
    delete state.lastReflectedCid[agentId];
    if (!Object.keys(state.lastReflectedCid).length) delete state.lastReflectedCid;
  }
}

/** Later of the last examination and the last attempt; `-Infinity` when the
 *  agent has never been touched. This is the timestamp cooldown and cap
 *  ordering compare against. */
function lastTouchedMs(state: ReflectionState, agentId: string): number {
  const reflected = parseIsoMs(state.lastReflectedAt[agentId]);
  const attempted = parseIsoMs(state.lastAttemptAt?.[agentId]);
  return Math.max(
    Number.isNaN(reflected) ? -Infinity : reflected,
    Number.isNaN(attempted) ? -Infinity : attempted,
  );
}

function sharedCooldown(state: ReflectionState, actor: string, now: number): boolean {
  return Object.values(state.messageProgress?.[actor] ?? {}).some(row =>
    !!row.reviewedAtMs && row.reviewedAtMs <= now && now - row.reviewedAtMs < MIN_COOLDOWN_MS);
}

/** Apply the normal cooldown after success and cap retries at the last delay. */
export function cooldownForStreak(streak: number): number {
  const failures = Math.floor(streak);
  if (failures < 1) return MIN_COOLDOWN_MS;
  return FAILURE_COOLDOWNS_MS[Math.min(failures, FAILURE_COOLDOWNS_MS.length) - 1];
}

function clearFailedBatch(state: ReflectionState, agentId: string): void {
  if (!state.failedBatch) return;
  delete state.failedBatch[agentId];
  if (!Object.keys(state.failedBatch).length) delete state.failedBatch;
}

/** Record an attempt on `state` in place. Returns the failure streak after
 *  this attempt (0 on success). */
function recordAttempt(state: ReflectionState, agentId: string, iso: string, ok: boolean): number {
  state.lastAttemptAt = { ...(state.lastAttemptAt ?? {}), [agentId]: iso };
  if (ok) {
    clearFailedBatch(state, agentId);
    if (state.failureStreak) {
      delete state.failureStreak[agentId];
      if (!Object.keys(state.failureStreak).length) delete state.failureStreak;
    }
    return 0;
  }
  const streak = (state.failureStreak?.[agentId] ?? 0) + 1;
  state.failureStreak = { ...(state.failureStreak ?? {}), [agentId]: streak };
  return streak;
}

// ── Eligibility & dirty gate (pure / IO) ────────────────────────────────

interface AgentDecision {
  agentId: string;
  /** Cursor: last activity of the last conversation already read. */
  sinceMs: number;
  /** Tie-break id at `sinceMs`, when the cursor came from a read batch. */
  sinceCid?: string;
  /** Why we picked this agent (logged when we actually run). */
  reason: 'dirty' | 'never_reflected';
}

/** Decide which agents are due for reflection in this cycle.
 *  Pure-ish wrt to `state` (read once, ts compared in-memory); the dirty
 *  check is delegated to `isDirty` so tests can stub it. */
export async function pickAgentsForCycle(
  uid: string,
  agentIds: string[],
  state: ReflectionState,
  now: number,
  isDirty: (uid: string, agentId: string, sinceMs: number, sinceCid?: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<AgentDecision[]> {
  const out: AgentDecision[] = [];
  for (const id of agentIds) {
    if (signal?.aborted) break;
    const lastMs = parseIsoMs(state.lastReflectedAt[id]);
    const hasLast = !Number.isNaN(lastMs);

    // Cooldown counts from the last attempt, not the last success, and grows
    // with the failure streak: a failing agent that kept its old baseline
    // used to pass this gate on every cycle and sort to the front below.
    if (sharedCooldown(state, id, now)) continue;
    const touchedMs = lastTouchedMs(state, id);
    const streak = state.failureStreak?.[id] ?? 0;
    if (touchedMs > -Infinity && now - touchedMs < cooldownForStreak(streak)) continue;

    const pending = state.initialSinceMs?.[id];
    const initialStart = pending !== undefined && pending < now ? pending : now - DEFAULT_LOOKBACK_MS;
    const sinceMs = hasLast ? lastMs : initialStart;
    const sinceCid = hasLast ? state.lastReflectedCid?.[id] : undefined;
    if (await isDirty(uid, id, sinceMs, sinceCid)) {
      out.push({ agentId: id, sinceMs, ...(sinceCid !== undefined ? { sinceCid } : {}), reason: hasLast ? 'dirty' : 'never_reflected' });
    }
  }

  // Apply per-cycle cap: least recently touched first; ties broken by
  // ordering of agentIds (we already put _default first). Never-touched
  // agents sort earliest. A failed attempt counts as touched, so the same
  // broken agent cannot pin a cap slot cycle after cycle.
  out.sort((a, b) => {
    const aLast = Math.max(lastTouchedMs(state, a.agentId), 0);
    const bLast = Math.max(lastTouchedMs(state, b.agentId), 0);
    return aLast - bLast;
  });

  if (out.length > MAX_AGENTS_PER_CYCLE) {
    const deferred = out.length - MAX_AGENTS_PER_CYCLE;
    log.info(`cycle: ${out.length} eligible, capping at ${MAX_AGENTS_PER_CYCLE}, deferring ${deferred} to next cycle`);
    return out.slice(0, MAX_AGENTS_PER_CYCLE);
  }
  return out;
}

/** Narrow by cached metadata, then accumulate this actor's pending dialogue
 * until one of the admission thresholds is met. */
export async function isAgentDirty(uid: string, agentId: string, sinceMs: number, now = Date.now(),
  sinceCid?: string, progress?: MessageProgress): Promise<boolean> {
  let convs: Conversation[];
  const memberSessionCids = new Set<string>();
  const idleBeforeMs = now - CONVERSATION_IDLE_MS;
  const cursor = { ms: sinceMs, cid: sinceCid };
  try {
    // Limit out-of-order reconciliation to the normal history horizon.
    const recent = now - DEFAULT_LOOKBACK_MS < sinceMs ? { ms: now - DEFAULT_LOOKBACK_MS } : cursor;
    convs = (await listConversations(uid)).filter(c =>
      isUnreadSettledConversation(c, Date.parse(c.last_active_at || ''),
        progress?.[c.conversation_id]?.seen ? recent : cursor, idleBeforeMs));
    // Membership cannot admit activity already excluded by the shared cursor,
    // settling or running predicate. Avoid synchronous legacy directory scans
    // for accounts with no eligible conversation metadata.
    if (!convs.length) return false;
    if (agentId !== DEFAULT_AGENT_ID) {
      for (const { cid } of listAgentGmemberFiles(uid, agentId)) memberSessionCids.add(cid);
    }
  } catch (err) {
    log.warn('isAgentDirty: conversation discovery failed', { error: logErrorSummary(err, { closed: true }) });
    return false;
  }
  const unread = convs.filter(c => conversationBelongsToAgent(c, agentId, memberSessionCids));
  try {
    return await meetsReflectionThreshold(uid, agentId, unread, cursor, now, idleBeforeMs, progress);
  } catch (err) {
    // An unverified threshold cannot consume a slot. Retry on the next check.
    log.warn('isAgentDirty: conversation evidence unavailable', { error: logErrorSummary(err, { closed: true }) });
    return false;
  }
}

// ── Reflection invocation ────────────────────────────────────────────────

/**
 * A superseded selection never started inference and consumes no local work.
 * Successful/no-change outcomes advance the baseline. A deferred write keeps
 * its window pending, just like a failure, without adding a model retry.
 *
 *   - `reflected`          wrote a note, memory or skill
 *   - `partial`            kept durable changes despite unresolved operations
 *   - `nothing_to_save`    read the window, deliberately wrote nothing
 *   - `nothing_to_reflect` the window itself held no activity
 *
 * `nothing_to_save` is a success, not a degraded one: the review prompt tells
 * the model to answer "nothing to save" rather than reflect for its own sake.
 * It is separate from `reflected` because otherwise the cycle aggregate
 * reports "the LLM replied" while claiming to report "the loop produced
 * something" — which is exactly how this feature ran for weeks unnoticed.
 */
export type ReflectOutcome = 'reflected' | 'partial' | 'nothing_to_save' | 'nothing_to_reflect' | 'write_deferred' | 'superseded';

/** One batch's result. `through` is where the agent's next batch starts; a
 *  reflector that reports only an outcome (test seams) moves the cursor to the
 *  cycle time, the pre-2026-11-26 behaviour. */
export interface ReflectBatch {
  outcome: ReflectOutcome;
  through?: TranscriptCursor;
  /** Eligible conversations this batch left for a later one. */
  remaining?: number;
  /** Conversations this batch covered. */
  read?: number;
}

/** What a batch selected, reported before its model call so a deadline or
 *  failure still knows how far the batch reached. */
export interface ReflectSelection {
  ranges?: DeferredReview[];
  includedDeferred?: DeferredReview[];
  progress?: MessageProgress;
  failureThrough?: TranscriptCursor;
  through?: TranscriptCursor;
  remaining: number;
  read: number;
}

export interface ReflectBatchOptions {
  /** Shared receipts at selection time, excluding device-only parked pages. */
  confirmedProgress?: MessageProgress;
  deferred?: DeferredReview[];
  onUnresolved?: (count: number) => void;
  pauseForCompression?: () => () => void;
  progress?: MessageProgress;
  /** Tie-break id at the cursor time. */
  afterCid?: string;
  /** Only conversations quiet since this time are read. */
  idleBeforeMs?: number;
  onSelected?: (selection: ReflectSelection) => void;
  /** A named Agent's name from the Agent list, so its reflection knows which
   *  transcript turns are its own. */
  agentName?: string;
}

export type ReflectFn = (
  uid: string,
  agentId: string,
  sinceMs: number,
  signal?: AbortSignal,
  /** Fired once per durable memory write this reflection lands. The caller
   *  needs it for the outcome it cannot read from a rejected race: a run cut
   *  off by the deadline may already have saved its lessons. */
  onDurableWrite?: () => void,
  onDeferredWrite?: (pending: boolean) => void,
  batch?: ReflectBatchOptions,
) => Promise<ReflectOutcome | ReflectBatch>;

function reflectionError(code: ReflectionErrorCode, message: string): Error {
  return Object.assign(new Error(message), { reflectionCode: code });
}

/** Where a failed batch would have ended, so a window that keeps failing can
 *  be skipped instead of blocking the agent's later conversations. */
function withThrough(err: unknown, through: TranscriptCursor | undefined): unknown {
  if (through && err && typeof err === 'object') Object.assign(err, { reflectionThrough: through });
  return err;
}

function failedThrough(err: unknown): TranscriptCursor | undefined {
  const through = (err as { reflectionThrough?: unknown } | null)?.reflectionThrough as TranscriptCursor | undefined;
  return through && Number.isFinite(through.ms) ? through : undefined;
}

function reflectionErrorCode(err: unknown): ReflectionErrorCode {
  const code = (err as { reflectionCode?: unknown } | null)?.reflectionCode;
  return typeof code === 'string' ? code as ReflectionErrorCode : 'unknown';
}

/** Why a signal fired: the per-agent deadline tags its abort reason, every
 *  other abort (account switch, background slice, app quit) is a cancel. */
function abortCode(signal: AbortSignal | undefined): ReflectionErrorCode {
  return reflectionErrorCode(signal?.reason) === 'timeout' ? 'timeout' : 'cancelled';
}

/** The rotating provider throws this when every candidate is skipped as
 *  cooling down, i.e. nothing was even attempted. */
function isModelUnavailableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /no candidates/i.test(message);
}

/** Map `runReflection`'s failure observation onto the bounded local
 *  code. `empty_output` keeps the historical `empty_response` code: it is
 *  the one case where the model genuinely replied with nothing. */
function failureCode(failure: { kind: string; error?: unknown } | undefined): ReflectionErrorCode {
  switch (failure?.kind) {
    case 'no_provider': return 'no_provider';
    case 'max_loops': return 'max_loops';
    case 'llm_error':
      if ((failure?.error as { code?: unknown } | undefined)?.code === 'CONTEXT_OVERFLOW') return 'context_overflow';
      return isModelUnavailableError(failure?.error) ? 'model_unavailable' : 'llm_error';
    case 'empty_output': return 'empty_response';
    default: return 'empty_response';
  }
}

/** Compare only the selected conversations, including any parked evidence.
 * A partial overlap invalidates the prepared prompt too. Re-select later
 * instead of consuming the unread remainder or sending stale evidence. */
function selectionSuperseded(uid: string, agentId: string, before: MessageProgress | undefined,
  selected: MessageProgress | undefined, included?: DeferredReview[]): boolean {
  const cids = new Set(Object.keys(selected ?? {}));
  for (const row of included ?? []) cids.add(row.cid);
  if (!cids.size) return false;
  const current = readJsonSync<ReflectionProgress | null>(userReflectionProgressFile(uid))?.messageProgress?.[agentId];
  for (const cid of cids) {
    const row = current?.[cid];
    if (!row || !validProgress(row)) continue;
    if (row.reviewedAtMs !== undefined && (!Number.isSafeInteger(row.reviewedAtMs) || row.reviewedAtMs < 0)) continue;
    const prior = before?.[cid];
    if (!isDeepStrictEqual(mergeCheckpoint(prior, row), prior)) return true;
  }
  return false;
}

/** Build the reflection prompt for one agent and run it. Throws only for
 *  failures worth retrying; an examined-but-empty window returns
 *  `nothing_to_reflect` so the caller advances the baseline. */
async function realReflectForAgent(
  uid: string,
  agentId: string,
  sinceMs: number,
  signal?: AbortSignal,
  onDurableWrite?: () => void,
  withToolExecution?: (execute: () => Promise<ToolResult>) => Promise<ToolResult>,
  onDeferredWrite?: (pending: boolean) => void,
  batch: ReflectBatchOptions = {},
): Promise<ReflectBatch> {
  const runnerAgentId = agentId === DEFAULT_AGENT_ID ? '' : agentId;

  // Ephemeral session — runReflection uses an in-memory session (not the
  // jsonl) so this id is just a label for the LLM-archive devtools.
  const tail = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const sessionId = `reflect-${tail}`;

  const commander = agentId === DEFAULT_AGENT_ID;
  let queryUnavailable = false;
  const build = async (reflectionMemoryProjectIds: readonly string[], reflectionWindows: readonly ReflectionWindow[] = []) => {
    try {
      return (await buildRunner({ sessionId, userId: uid, agentId: runnerAgentId, pauseForCompression: batch.pauseForCompression,
        reflectionMemoryProjectIds, reflectionWindows, onReflectionUnavailable: () => { queryUnavailable = true; } })).runner;
    } catch (err) {
      if (signal?.aborted) throw reflectionError(abortCode(signal), 'reflection cancelled');
      // No usable model entry, expired OAuth, or a similar host-side gate:
      // nothing to retry until the user fixes their configuration.
      throw reflectionError('runner_unavailable', 'runner unavailable');
    }
  };
  // Size the fixed tools before selecting batch-specific history and projects.
  let runner = await build([]);
  if (signal?.aborted) throw reflectionError(abortCode(signal), 'reflection cancelled');

  const ca = await import('#core-agent');
  const review = metacognition.beginMetacognitionReview(uid, agentId, onDeferredWrite);
  const closeReview = () => review.close();
  signal?.addEventListener('abort', closeReview, { once: true });
  try {
    const experience = review.experience;
    const languageName = getLocaleMeta(resolveLanguageForUser(uid)).llmName;
    const memoryFor = (projectIds: readonly string[]) => commander ? reflectionMemoryEvidence(uid, projectIds) : undefined;
    const agent = !commander && batch.agentName ? { name: batch.agentName, id: agentId } : undefined;
    const promptFor = (transcript: string, projectIds: readonly string[]) =>
      ca.buildReviewPrompt({ experience, transcript, memory: memoryFor(projectIds), ...(agent ? { agent } : {}), languageName });
    const reserve = commander ? REFLECTION_COMMANDER_TOOL_RESERVE_TOKENS : REFLECTION_NOTE_TOOL_RESERVE_TOKENS;
    const fixedPrompt = promptFor('', []);
    const evidenceBudget = Math.max(0, runner.getReflectionInputBudget(fixedPrompt) - reserve);
    const projectCost = (ids: readonly string[]) => PROJECT_SCHEMA_TOKENS + PROJECT_SCHEMA_TOKENS_PER_ID * ids.length
      + (commander ? estimateBudgetTokens(promptFor('', ids)) - estimateBudgetTokens(fixedPrompt) : 0);
    const transcriptOpts = {
      ...(batch.deferred?.length ? { deferred: batch.deferred, projectCost } : {}),
      ...(batch.afterCid !== undefined ? { afterCid: batch.afterCid } : {}),
      ...(batch.idleBeforeMs !== undefined ? { idleBeforeMs: batch.idleBeforeMs } : {}),
      // A shared project's entries name who wrote them, so Commander's
      // reflection writes its projects too (recall plan W16, 2026-12-14).
      projectLabel: (pid: string) => pid,
      progress: batch.progress ?? {},
      confirmedProgress: batch.confirmedProgress ?? {},
    };
    let transcriptResult = await buildTranscript(uid, agentId, sinceMs, evidenceBudget, transcriptOpts);
    // Both actors need the project enum. Only Commander receives memory lists.
    // Reserve both before sending the selected batch.
    if (transcriptResult.projectIds.length) {
      const cost = projectCost(transcriptResult.projectIds);
      if (transcriptResult.stats.estimatedTokens + cost > evidenceBudget) {
        transcriptResult = await buildTranscript(uid, agentId, sinceMs, Math.max(0, evidenceBudget - cost), transcriptOpts);
      }
    }
    const projectIds = transcriptResult.projectIds;
    const { through, remaining } = transcriptResult;
    // A source read failure has no selection or measured backlog to report.
    if (!transcriptResult.unavailable) {
      try { batch.onSelected?.({ ...(through ? { through } : {}), progress: transcriptResult.progress,
        ranges: transcriptResult.ranges, includedDeferred: transcriptResult.includedDeferred,
        failureThrough: transcriptResult.failureThrough, remaining, read: transcriptResult.stats.convsIncluded }); }
      catch { /* observer only */ }
    }
    if (signal?.aborted) throw reflectionError(abortCode(signal), 'reflection cancelled');
    if (transcriptResult.unavailable || transcriptResult.capacityExceeded) {
      // Unreadable or entirely cropped evidence is not an examined quiet window;
      // retain the existing bounded failure/backoff handling.
      throw withThrough(reflectionError('transcript_unavailable', transcriptResult.capacityExceeded
        ? 'reflection evidence exceeds input capacity' : 'transcript sources unavailable'), through);
    }
    const read = transcriptResult.stats.convsIncluded;
    try {
      if (!transcriptResult.text) {
        // The window was examined and held nothing a reflection could use — a
        // dirty session file whose in-window content is tool-only, a swept conv,
        // a race. Terminal for this window: the caller advances the baseline so
        // the next cycle looks at new activity instead of re-reading this span.
        log.info(`reflect ${maskId(agentId)}: no reflectable activity in window (considered=${transcriptResult.stats.convsConsidered})`);
        return { outcome: 'nothing_to_reflect', through, remaining, read };
      }

      if (projectIds.length || transcriptResult.windows?.length) runner = await build(projectIds, transcriptResult.windows);
      const withdrawn = new AbortController();
      const reviewSignal = signal ? AbortSignal.any([signal, withdrawn.signal]) : withdrawn.signal;
      const current = async (phase: 'selection' | 'inflight' = 'inflight') => {
        if (reviewSignal.aborted) return false;
        const visible = !transcriptResult.windows?.length
          || await reflectionWindowsCurrent(uid, agentId, transcriptResult.windows, phase);
        if (!visible || getActiveUserId() !== uid || !metacognition.isFeatureEnabledForUser(uid)) withdrawn.abort();
        return !reviewSignal.aborted;
      };
      if (!await current('selection')) return { outcome: 'superseded', remaining, read };
      const prompt = promptFor(transcriptResult.text, projectIds);
      if (selectionSuperseded(uid, agentId, batch.confirmedProgress,
        transcriptResult.progress, transcriptResult.includedDeferred)) {
        log.debug('reflection skipped after local progress changed');
        return { outcome: 'superseded', remaining, read };
      }

      // `runReflection` swallows provider/LLM/loop errors and returns ''; the
      // failure observer is the only way to learn which one it was. An empty
      // response is a failed reflection (baseline not stamped).
      let requestedWrite = false;
      let writes = 0;
      let unresolved = 0;
      let failure: { kind: string; error?: unknown } | undefined;
      // Each tool can write evidence or lead to another request containing the
      // original transcript. Withdraw the batch if access changes during either.
      const guardedTool = async (execute: () => Promise<ToolResult>) => {
        if (!await current()) throw reviewSignal.reason;
        const result = await execute();
        if (!await current()) throw reviewSignal.reason;
        return result;
      };
      const responseText = await runner.runReflection(
        prompt, reviewSignal, undefined,
        event => { if (event.writeRequestCount > 0) requestedWrite = true; },
        () => { writes += 1; onDurableWrite?.(); },
        (f) => { failure = f; },
        execute => withToolExecution ? withToolExecution(() => guardedTool(execute)) : guardedTool(execute),
        count => { unresolved = count; batch.onUnresolved?.(count); },
      );
      if (signal?.aborted) throw reflectionError(abortCode(signal), 'reflection cancelled');
      if (!await current()) return { outcome: 'superseded', remaining, read };
      if (review.hasDeferredWrites()) return { outcome: 'write_deferred', through, remaining, read };
      if (writes && (unresolved || queryUnavailable)) {
        return { outcome: 'partial', through, remaining, read };
      }
      // An unavailable lookup alone cannot establish a no-change decision.
      if (queryUnavailable) throw reflectionError('transcript_unavailable', 'review evidence unavailable');
      if (!responseText || !responseText.trim()) {
        // Every failure inside `runReflection` collapses to '', including our own
        // deadline, so ask the signal before blaming the provider.
        if (signal?.aborted) throw reflectionError(abortCode(signal), 'reflection cancelled');
        // Loop exhaustion after the durable writes already landed: the lessons
        // are saved, so failing here would re-run the same window next cycle
        // and write them again (2026-08-28 review E1-6).
        if (writes > 0) {
          log.warn('reflection produced no final text after durable writes; counting as reflected', {
            agent_id: maskId(agentId),
            write_count: writes,
          });
          return { outcome: 'reflected', through, remaining, read };
        }
        throw reflectionError(
          failureCode(failure),
          `reflection returned empty (${failure?.kind ?? 'unreported'}; see core-agent log)`,
        );
      }

      // A final reply after rejected writes must not consume the window as a
      // deliberate no-change. A later success still prevents a duplicate replay.
      if (requestedWrite && writes === 0) {
        throw reflectionError('write_failed', 'no requested reflection write succeeded');
      }
      const transcriptStats = `transcript ${transcriptResult.stats.convsIncluded}/${transcriptResult.stats.convsConsidered} convs, ~${transcriptResult.stats.estimatedTokens} tokens`;
      if (writes === 0) {
        // The prompt's own instruction when a window holds no new lesson.
        log.info(`reflect ${maskId(agentId)}: nothing to save (${transcriptStats})`);
        return { outcome: 'nothing_to_save', through, remaining, read };
      }
      log.info(`reflect ${maskId(agentId)}: ok (wrote ${writes}, ${transcriptStats})`);
      return { outcome: 'reflected', through, remaining, read };
    } catch (err) {
      throw withThrough(err, through);
    }
  } finally {
    signal?.removeEventListener('abort', closeReview);
    review.close();
  }
}

// ── Cycle ───────────────────────────────────────────────────────────────

export interface RunCycleOpts {
  /** Override reflection invocation (test seam). */
  reflect?: ReflectFn;
  /** Override `Date.now()` (test seam). */
  now?: () => number;
  /** Override dirty check (test seam). */
  isDirty?: (uid: string, agentId: string, sinceMs: number, sinceCid?: string) => Promise<boolean>;
  /** Cooperative cancellation between catalog checks and agent reflections. */
  signal?: AbortSignal;
  /** Override the between-agents idle check (test seam). */
  isIdle?: () => boolean;
  /** Override the per-agent deadline (test seam). */
  perAgentTimeoutMs?: number;
  /** Override the "can a model call succeed right now" gate (test seam). */
  isModelUsable?: () => boolean;
  /** Scheduling observation: foreground work deferred this attempt. */
  onDeferred?: () => void;
}

/**
 * Bound one agent's reflection without touching its neighbours.
 *
 * The cycle used to run under a single 30s `maxSliceMs`, so one slow agent
 * aborted itself *and* ended the cycle — and the slow agents are precisely
 * the ones reading their files and writing an update, while a "nothing to
 * save" reply finishes in five seconds. Budgeting per agent removes that
 * selection pressure.
 */
async function withDeadline<T>(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  fn: (signal: AbortSignal, pauseForCompression: () => () => void) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let rejectAbort!: (reason: unknown) => void;
  const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const onParentAbort = (): void => {
    controller.abort(parent?.reason);
    rejectAbort(parent?.reason ?? reflectionError('cancelled', 'reflection cancelled'));
  };
  parent?.addEventListener('abort', onParentAbort, { once: true });
  if (parent?.aborted) onParentAbort();
  let timer: NodeJS.Timeout | undefined;
  let expire!: () => void;
  const deadline = new Promise<never>((_, reject) => {
    expire = () => {
      const err = reflectionError('timeout', 'reflection deadline exceeded');
      controller.abort(err);
      reject(err);
    };
  });
  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(1, ms));
    timer.unref?.();
  };
  const started = performance.now();
  arm(timeoutMs);
  // Exclude only time actually spent in the one independently bounded call.
  // Lifecycle cancellation stays active during compression.
  const pauseForCompression = () => {
    const remaining = timeoutMs - (performance.now() - started);
    arm(remaining + COMPRESSION_TIMEOUT_MS);
    return () => { if (!controller.signal.aborted) arm(remaining); };
  };
  try {
    const run = controller.signal.aborted ? Promise.reject(controller.signal.reason) : fn(controller.signal, pauseForCompression);
    return await Promise.race([run, deadline, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  }
}

function asBatch(result: ReflectOutcome | ReflectBatch | undefined): ReflectBatch {
  return result && typeof result === 'object' ? result : { outcome: result as ReflectOutcome };
}

/** Run one reflection cycle: enumerate agents, pick eligible (capped), and
 *  read each one's backlog in up to `MAX_BATCHES_PER_AGENT` batches. Returns
 *  the count of agents that wrote an update — useful for tests and logging. */
export async function runOneCycle(uid: string, opts: RunCycleOpts = {}): Promise<number> {
  if (!uid || opts.signal?.aborted || !metacognition.isFeatureEnabledForUser(uid)) return 0;
  // Start only while no task is running and the user has been away for a
  // while; between batches, only task activity makes the cycle yield.
  const canStart = opts.isIdle ?? (() => isBootAdmissionIdle(USER_IDLE_MS));
  if (!canStart()) { opts.onDeferred?.(); return 0; }
  const lease = beginReflection(uid, opts.signal);
  if (!lease) { opts.onDeferred?.(); return 0; }
  try {
    const reflect: ReflectFn = opts.reflect ?? ((uid, aid, since, signal, onWrite, onDeferred, batch) =>
      realReflectForAgent(uid, aid, since, signal, onWrite, (execute) => lease.runTool(execute, signal), onDeferred, batch));
    return await runCycle(uid, { ...opts, signal: lease.signal, isIdle: opts.isIdle ?? (() => isBootAdmissionIdle(0)), reflect });
  } finally {
    await lease.close();
  }
}

async function runCycle(uid: string, opts: RunCycleOpts): Promise<number> {
  if (opts.signal?.aborted) return 0;
  if (!uid) {
    log.debug('no active uid, skipping cycle');
    return 0;
  }
  if (!metacognition.isFeatureEnabledForUser(uid)) {
    log.debug('metacognition disabled, skipping cycle');
    return 0;
  }
  fs.mkdirSync(userLocalConfigDir(uid), { recursive: true });

  const now = (opts.now ?? Date.now)();
  const reflect: ReflectFn = opts.reflect ?? ((uid, aid, since, signal, onWrite, onDeferred, batch) =>
    realReflectForAgent(uid, aid, since, signal, onWrite, undefined, onDeferred, batch));
  const idleBeforeMs = now - CONVERSATION_IDLE_MS;

  // Every configured candidate cooling down means no model call can succeed
  // this cycle: each eligible agent would burn a failed attempt (and its
  // backoff) for nothing, after paying the dirty scan and runner build. Skip
  // without touching any window; the next check comes in half an hour.
  // Nothing configured at all is left to `buildRunner`'s own gate.
  const isModelUsable = opts.isModelUsable ?? (() => {
    try { return !allConfiguredModelsCooledDown(); }
    catch (err) {
      log.warn('model availability probe failed; running the cycle anyway', { error: logErrorSummary(err, { closed: true }) });
      return true;
    }
  });
  if (!isModelUsable()) {
    log.info('cycle: every configured model candidate is cooling down, skipping');
    return 0;
  }

  let agents: Awaited<ReturnType<typeof listAgents>> = [];
  try { agents = await listAgents(); }
  catch (err) { log.warn('listAgents failed', { error: logErrorSummary(err, { closed: true }) }); }
  if (opts.signal?.aborted) return 0;

  // `_default` first so the most common bucket gets attention even if a
  // long agent list later in the loop hits issues.
  const agentIds = [DEFAULT_AGENT_ID, ...agents.filter((a) => a.runtime?.kind !== 'cli').map((a) => a.agent_id)];
  const agentNames = new Map(agents.map((a) => [a.agent_id, a.name]));
  const state = readReflectionState(uid);
  const dirtyFn = (u: string, a: string, since: number, cid?: string, progress?: MessageProgress) =>
    opts.isDirty?.(u, a, since, cid) ?? isAgentDirty(u, a, since, now, cid, progress ?? resumeProgress(state, a));
  const eligible = await pickAgentsForCycle(uid, agentIds, state, now, dirtyFn, opts.signal);

  if (eligible.length === 0) {
    log.debug(`cycle: nothing eligible (${agentIds.length} agents scanned)`);
    return 0;
  }
  log.info(`cycle start: ${eligible.length}/${agentIds.length} agent(s) eligible`);

  let completed = 0;
  let noChange = 0;
  let emptyAgents = 0;
  let remainingConversations = 0;
  const isIdle = opts.isIdle ?? (() => isBootAdmissionIdle(0));
  const perAgentTimeoutMs = opts.perAgentTimeoutMs ?? PER_AGENT_TIMEOUT_MS;
  const nowIso = new Date(now).toISOString();
  for (const { agentId, sinceMs, sinceCid, reason } of eligible) {
    if (opts.signal?.aborted) break;
    if (!isIdle()) {
      opts.onDeferred?.();
      break;
    }
    // Another desktop may have completed this actor while earlier actors ran.
    const latest = readReflectionState(uid);
    if (sharedCooldown(latest, agentId, (opts.now ?? Date.now)())) {
      emptyAgents += 1;
      continue;
    }
    let confirmedProgress = latest.messageProgress?.[agentId];
    let progress = resumeProgress(latest, agentId);
    let deferred = latest.deferred?.[agentId]?.filter(row => !row.exhausted);
    let cursor: TranscriptCursor = { ms: sinceMs, ...(sinceCid !== undefined ? { cid: sinceCid } : {}) };
    // The agent's verdict across its batches: the strongest finished outcome,
    // or a failure when a batch failed before any finished.
    let verdict: ReflectOutcome | undefined;
    let terminal: 'finished' | 'failed' | undefined;
    let agentRemaining = 0;
    let continuingConversation = false;
    for (let batch = 0; batch < MAX_BATCHES_PER_AGENT; batch++) {
      if (opts.signal?.aborted) break;
      if (batch > 0 && !isIdle()) { opts.onDeferred?.(); break; }
      if (batch > 0 && !continuingConversation) {
        // Use the committed cursor and prefixes. A small remainder stays unread
        // without starting another runner or recording a failed attempt.
        const ready = await dirtyFn(uid, agentId, cursor.ms, cursor.cid, progress);
        if (opts.signal?.aborted) break;
        if (!ready) { terminal = 'finished'; break; }
        if (!isIdle()) { opts.onDeferred?.(); break; }
      }
      let durableWrites = 0;
      let unresolved = 0;
      const notePartial = () => log.warn('reflection partially saved', {
        agent_id: maskId(agentId), write_count: durableWrites, unresolved_count: unresolved,
      });
      let writeDeferred = false;
      let selected: ReflectSelection | undefined;
      try {
        // Pin only after admission. A failed or deferred first batch must
        // survive restart without aging out while waiting for its next check.
        if (batch === 0 && reason === 'never_reflected' && state.initialSinceMs?.[agentId] !== sinceMs) {
          const next = readReflectionState(uid);
          next.initialSinceMs = { ...next.initialSinceMs, [agentId]: sinceMs };
          writeReflectionState(uid, next);
        }
        const raw = await withDeadline(
          opts.signal, perAgentTimeoutMs,
          (signal, pauseForCompression) => reflect(uid, agentId, cursor.ms, signal, () => { durableWrites += 1; }, pending => { writeDeferred = pending; },
            { progress, confirmedProgress, deferred, onUnresolved: count => { unresolved = count; },
              pauseForCompression, ...(cursor.cid !== undefined ? { afterCid: cursor.cid } : {}), idleBeforeMs,
              ...(agentNames.get(agentId) ? { agentName: agentNames.get(agentId) } : {}),
              onSelected: (selection) => { selected = selection; } }),
        );
        const result = asBatch(raw);
        // Outcome-only reflectors (test seams) predate the cursor and consume
        // the window up to the cycle time; a real batch that selected nothing
        // leaves the cursor where it is, so unsettled conversations stay unread.
        const outcomeOnly = !raw || typeof raw !== 'object';
        // Account switching cancels the old cycle. A provider/tool may resolve
        // after observing cancellation, but that stale work must never earn a
        // cooldown stamp or suppress the new account's next reflection.
        if (opts.signal?.aborted) break;
        if (result.outcome === 'superseded') {
          verdict ??= 'nothing_to_reflect';
          terminal = 'finished';
          break;
        }
        if (result.outcome === 'write_deferred' || writeDeferred) {
          // A retained, uncommitted candidate is neither success nor no-change.
          // Keep the activity window; a later check owns the next attempt.
          terminal = 'failed';
          break;
        }
        // Advance the cursor only to what this batch read — read fresh state
        // in case another writer touched it.
        cursor = result.through ?? selected?.through ?? (outcomeOnly ? { ms: now } : cursor);
        const next = readReflectionState(uid);
        setCursor(next, agentId, cursor);
        settleDeferred(next, agentId, selected);
        deferred = next.deferred?.[agentId]?.filter(row => !row.exhausted);
        progress = commitProgress(next, agentId, selected?.progress, now, selected?.ranges);
        confirmedProgress = next.messageProgress?.[agentId];
        recordAttempt(next, agentId, nowIso, true);
        writeReflectionState(uid, next);
        // Older reflectors return counts directly without the selection callback.
        selected ??= { read: result.read ?? 0, remaining: result.remaining ?? 0 };
        if (result.outcome === 'partial') notePartial();
        if (result.outcome === 'reflected' || result.outcome === 'partial') verdict = 'reflected';
        else if (result.outcome === 'nothing_to_save' && verdict !== 'reflected') verdict = 'nothing_to_save';
        else verdict ??= 'nothing_to_reflect';
        if (!selected.remaining || batch + 1 === MAX_BATCHES_PER_AGENT) {
          terminal = 'finished';
          break;
        }
        // A successful selection has a separate failure cursor only when
        // the budget split the conversation and its next page is still due.
        continuingConversation = selected.failureThrough !== undefined;
      } catch (err) {
        if (opts.signal?.aborted) break;
        if (writeDeferred) { terminal = 'failed'; break; }
        // The deadline abandons the run instead of waiting for it, so a
        // reflection that already saved lessons before it fired keeps them.
        // Retrying that window would write the same lessons again, which is the
        // reason loop exhaustion after a durable write also counts as reflected
        // (2026-08-28 review E1-6). Consume the batch and move on.
        if (reflectionErrorCode(err) === 'timeout' && durableWrites > 0) {
          const next = readReflectionState(uid);
          // Writes before any reported selection only come from outcome-only
          // reflectors, which consume the window up to the cycle time.
          cursor = failedThrough(err) ?? selected?.through ?? { ms: now };
          setCursor(next, agentId, cursor);
          settleDeferred(next, agentId, selected);
          commitProgress(next, agentId, selected?.progress, now, selected?.ranges);
          recordAttempt(next, agentId, nowIso, true);
          writeReflectionState(uid, next);
          verdict = 'reflected';
          terminal = 'finished';
          if (unresolved) notePartial();
          log.warn(`reflect ${maskId(agentId)}: deadline after ${durableWrites} durable write(s); batch consumed`);
          break;
        }
        terminal = 'failed';
        log.warn('reflection failed', { agent_id: maskId(agentId), reason, error_code: reflectionErrorCode(err), error: logErrorSummary(err, { closed: true }) });
        // A failure before any evidence was selected (no runner, no model)
        // has nothing to skip: the streak keeps growing the cooldown instead.
        const next = readReflectionState(uid);
        recordAttempt(next, agentId, nowIso, false);
        const skipTo = selected?.failureThrough ?? failedThrough(err) ?? selected?.through;
        if (skipTo) {
          const previous = next.failedBatch?.[agentId];
          const digest = selected?.ranges?.length
            ? createHash('sha256').update(JSON.stringify(selected.ranges)).digest('hex') : undefined;
          const count = previous && previous.through.ms === skipTo.ms && previous.through.cid === skipTo.cid
            && (!previous.digest || previous.digest === digest)
            ? previous.count + 1 : 1;
          settleDeferred(next, agentId, selected, count);
          if (count >= MAX_FAILURE_STREAK) {
            const cid = selected?.failureThrough?.cid;
            // Resume at the attempted page end, never at a sparse shared prefix.
            const page = cid && (selected?.ranges?.find(row => row.cid === cid)?.end ?? selected?.progress?.[cid]);
            if (cid && page) {
              next.skippedPage = { ...next.skippedPage, [agentId]: { cid, ...page } };
              setCursor(next, agentId, selected?.through ?? cursor);
            } else {
              setCursor(next, agentId, skipTo);
            }
            recordAttempt(next, agentId, nowIso, true);
            log.warn('Reflection standalone retry limit reached', { deferred_count: selected?.ranges?.length ?? 0 });
          } else {
            next.failedBatch = { ...next.failedBatch, [agentId]: { through: skipTo, count, digest } };
          }
        } else {
          clearFailedBatch(next, agentId);
        }
        writeReflectionState(uid, next);
        break;
      } finally {
        // Cursor advancement and retry eligibility are tracked separately.
        if (selected) {
          agentRemaining = selected.remaining;
        }
      }
    }
    remainingConversations += agentRemaining;
    if (verdict === 'reflected') {
      completed += 1;
      log.info(`reflect ${maskId(agentId)}: completed (${reason})`);
    } else if (verdict === 'nothing_to_save') noChange += 1;
    else if (verdict === 'nothing_to_reflect') emptyAgents += 1;
    if (!terminal) break;
  }
  const endDetail = [
    noChange ? `${noChange} with nothing to save` : '',
    emptyAgents ? `${emptyAgents} with no reflectable activity` : '',
    remainingConversations ? `${remainingConversations} conversation(s) left for later` : '',
  ].filter(Boolean).join(', ');
  log.info(`cycle end: ${completed}/${eligible.length} agent(s) wrote an update${endDetail ? `, ${endDetail}` : ''}`);
  return completed;
}

// ── Loop control ─────────────────────────────────────────────────────────

export interface LoopHandle {
  /** Cancel scheduled work and abort any in-flight cycle cooperatively. */
  stop(): void;
}

/** Create a raw per-account reflection loop. Lifecycle ownership lives in
 * `startReflectionLoop`, which replaces it when the active account changes. */
function createReflectionLoop(uid: string, opts: RunCycleOpts): LoopHandle {
  let scheduled: ScheduledBootBackgroundTask | null = null;
  let stopped = false;

  const scheduleCycle = (delayMs: number): void => {
    scheduled = scheduleBootBackground('reflection:cycle', async (signal) => {
      if (stopped || signal?.aborted) return;
      try { await runOneCycle(uid, { ...opts, signal }); }
      catch (err) { log.error('cycle threw', { error: logErrorSummary(err, { closed: true }) }); }
    }, delayMs, {
      resourceClass: 'model',
      // Inspect busy and away state once inside runOneCycle; do not wait in
      // boot admission, which would bypass the half-hourly check.
      preferIdle: false,
      // Hang net only. Throttling is `PER_AGENT_TIMEOUT_MS` per batch plus
      // the between-batches idle check: a cycle-wide slice aborts mid-write,
      // so the net must clear a full cycle of slow agents and batches.
      maxSliceMs: MAX_AGENTS_PER_CYCLE * MAX_BATCHES_PER_AGENT * (PER_AGENT_TIMEOUT_MS + COMPRESSION_TIMEOUT_MS) + 60 * 1000,
    });
    void scheduled.promise.finally(() => {
      scheduled = null;
      if (!stopped) scheduleCycle(CHECK_INTERVAL_MS);
    });
  };

  // First check after the startup window; then every half hour.
  scheduleCycle(0);

  return {
    stop() {
      stopped = true;
      scheduled?.cancel();
      scheduled = null;
    },
  };
}

interface ManagedLoop {
  uid: string;
  pendingUid: string | null;
  switchEpoch: number;
  opts: RunCycleOpts;
  raw: LoopHandle;
  stopped: boolean;
}

let activeLoop: ManagedLoop | null = null;

/** Start the reflection loop: check now, then every `CHECK_INTERVAL_MS`
 * until stopped. Starting again replaces the previous
 * loop. Account switches abort the old account's work and immediately arm a
 * loop for the new account with the same options. */
export function startReflectionLoop(uid: string, opts: RunCycleOpts = {}): LoopHandle {
  if (activeLoop) {
    activeLoop.stopped = true;
    activeLoop.raw.stop();
  }

  const managed: ManagedLoop = {
    uid,
    pendingUid: null,
    switchEpoch: 0,
    opts,
    raw: { stop() { /* replaced immediately below */ } },
    stopped: false,
  };
  managed.raw = createReflectionLoop(uid, opts);
  activeLoop = managed;

  return {
    stop() {
      if (managed.stopped) return;
      managed.stopped = true;
      managed.switchEpoch += 1;
      managed.pendingUid = null;
      managed.raw.stop();
      if (activeLoop === managed) activeLoop = null;
    },
  };
}

registerUserSwitchHook('reflection-orchestrator', (previousUid, nextUid) => {
  const managed = activeLoop;
  if (!managed
      || managed.stopped
      || (managed.uid !== previousUid && managed.pendingUid !== previousUid)) return;
  managed.raw.stop();
  managed.pendingUid = nextUid;
  managed.switchEpoch += 1;
  const switchEpoch = managed.switchEpoch;
  // Account activation can still be rejected by another safety hook. Arm the
  // next loop only after the synchronous switch commits; the epoch also
  // collapses rapid A→B→C switches into the final active account.
  queueMicrotask(() => {
    if (activeLoop !== managed
        || managed.stopped
        || managed.switchEpoch !== switchEpoch
        || managed.pendingUid !== nextUid) return;
    let activeUid = '';
    try { activeUid = getActiveUserId(); } catch { return; }
    if (activeUid !== nextUid) return;
    managed.uid = nextUid;
    managed.pendingUid = null;
    managed.raw = createReflectionLoop(nextUid, managed.opts);
  });
});
