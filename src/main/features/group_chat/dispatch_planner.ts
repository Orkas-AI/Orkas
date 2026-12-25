/**
 * dispatch_planner.ts — split a user-orchestrated message into board tasks (D29).
 *
 * When a user message orchestrates several actors (or names one anywhere but
 * at the very start), the router hands it here instead of cutting the text at
 * mention positions. ONE structured model call proposes the split — who does
 * which part, and which earlier tasks each part must wait for — and this
 * module validates the proposal deterministically before the bus creates any
 * row:
 *   - assignees are only the mentioned actors or Commander (no new actors);
 *   - every mentioned actor is either assigned or listed as a reference;
 *   - 1..MAX_PLANNED_TASKS tasks, each with a non-empty part;
 *   - `after` may only name EARLIER tasks, so the graph is acyclic.
 * Any failure (model unavailable, timeout, malformed JSON, a clarifying
 * question) returns a reason, and the bus falls back to Commander. The model
 * never writes the board itself (D12): it only returns data the host checks.
 */

import type { CompletionResult } from '../../../core-agent/src/providers/base';
import { providerCredentialFailure, providerErrorFacts } from '../../../core-agent/src/shared/provider-error-facts';

/** Shared by production and the dispatch specialty driver; only plan text leaves this boundary. */
export function dispatchPlanCompletionText(result: CompletionResult): string {
  if (result.stopReason !== 'end_turn' || result.content.some(part => part.type !== 'text' && part.type !== 'thinking')) {
    const kinds = new Set<string>(result.content.map(part =>
      ['text', 'thinking', 'tool_use'].includes(part.type) ? part.type : 'other'));
    throw Object.assign(new Error('Dispatch planning incomplete'), {
      code: 'dispatch_output_incomplete',
      completion: {
        stop_reason: ['end_turn', 'max_tokens', 'tool_use', 'stop_sequence'].includes(result.stopReason)
          ? result.stopReason : 'unknown',
        output_block_types: ['text', 'thinking', 'tool_use', 'other'].filter(kind => kinds.has(kind)).join('|') || 'empty',
      },
    });
  }
  return result.content.filter(part => part.type === 'text').map(part => (part as { text: string }).text).join('').trim();
}

export interface PlannerCandidate {
  /** Actor id (agent id, or 'commander'). */
  id: string;
  name: string;
  /** One-line role summary shown to the planner. */
  description: string;
  isCommander: boolean;
  /** The user @-mentioned this actor (Commander may be a candidate without it). */
  mentioned: boolean;
}

export interface PlannedTask {
  /** Actor id. */
  assignee: string;
  /** This owner's part, in the user's language. */
  part: string;
  /** Indices of EARLIER tasks this task waits for (and receives results from). */
  after: number[];
}

export interface DispatchPlan {
  tasks: PlannedTask[];
  /** Mentioned actors that only provide context (e.g. "@A's report"). */
  references: string[];
}

export type DispatchPlanFailure = 'unavailable' | 'failed' | 'timeout' | 'invalid' | 'question' | 'aborted';
type DispatchValidationCode = 'not_json' | 'task_count' | 'unknown_assignee' | 'empty_part' | 'duplicate_key'
  | 'after_not_array' | 'after_not_earlier' | 'mention_dropped';
type DispatchModelErrorCode = 'model_unavailable' | 'model_input_limit' | 'model_output_incomplete'
  | 'model_auth' | 'model_permission' | 'model_rate_limit' | 'model_balance'
  | 'model_transport_timeout' | 'model_transport_error' | 'model_http_error' | 'model_request_failed';

export interface DispatchCompletionDiagnostic {
  stop_reason?: string;
  output_block_types?: string;
}

/** Closed facts only; never propagate provider text, signatures or unknown fields. */
export function dispatchCompletionDiagnostic(value: unknown): DispatchCompletionDiagnostic {
  try {
    if (!value || typeof value !== 'object') return {};
    const raw = value as Record<string, unknown>;
    const out: DispatchCompletionDiagnostic = {};
    if ('stop_reason' in raw) {
      out.stop_reason = typeof raw.stop_reason === 'string'
        && ['end_turn', 'max_tokens', 'tool_use', 'stop_sequence', 'unknown'].includes(raw.stop_reason)
        ? raw.stop_reason : 'unknown';
    }
    if ('output_block_types' in raw) {
      const types = raw.output_block_types;
      const valid = typeof types === 'string' && types.length <= 40
        && /^(?:empty|(?:text|thinking|tool_use|other)(?:\|(?:text|thinking|tool_use|other)){0,3})$/.test(types);
      out.output_block_types = !valid ? 'unknown' : types === 'empty' ? 'empty'
        : ['text', 'thinking', 'tool_use', 'other'].filter(kind => (types as string).split('|').includes(kind)).join('|');
    }
    return out;
  } catch { return {}; }
}

export type DispatchPlanResult =
  | { ok: true; plan: DispatchPlan }
  | { ok: false; reason: DispatchPlanFailure; question?: string; detail?: DispatchValidationCode;
      requestError?: { code: DispatchModelErrorCode; status?: number; completion?: DispatchCompletionDiagnostic } };

export const MAX_PLANNED_TASKS = 8;
const MAX_PART_CHARS = 1000;
export const PLANNER_TIMEOUT_MS = 60_000;

/** Keep the existing fallback reason and derive diagnostics from closed machine fields. */
export function dispatchModelFailure(error: unknown, reason: 'unavailable' | 'failed'): Extract<DispatchPlanResult, { ok: false }> {
  try {
    const { codes, status } = providerErrorFacts(error, false);
    const credential = providerCredentialFailure(error, false);
    const code: DispatchModelErrorCode = credential ? `model_${credential}`
      : codes.includes('dispatch_model_unavailable') ? 'model_unavailable'
      : codes.includes('dispatch_input_limit') ? 'model_input_limit'
      : codes.includes('dispatch_output_incomplete') ? 'model_output_incomplete'
      : codes.some(code => ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code))
        ? 'model_transport_timeout'
      : status !== undefined ? 'model_http_error'
      : codes.some(code => ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET'].includes(code))
        ? 'model_transport_error' : 'model_request_failed';
    const completion = code === 'model_output_incomplete'
      ? dispatchCompletionDiagnostic((error as { completion?: unknown } | null)?.completion) : {};
    return { ok: false, reason, requestError: { code, ...(status === undefined ? {} : { status }),
      ...(Object.keys(completion).length ? { completion } : {}) } };
  } catch { return { ok: false, reason }; }
}

type PlannerModel = (input: {
  userId: string;
  cid: string;
  turnId: string;
  /** The rendered planning prompt (what the real model reads). */
  message: string;
  signal: AbortSignal;
  /** Structured view of the same request, for deterministic test stubs. */
  request?: { text: string; candidates: Array<PlannerCandidate & { key: string }> };
}) => Promise<string>;

let _modelForTest: PlannerModel | null = null;

/** Test-only: replace the model call with a deterministic stub (null restores). */
export function _setDispatchPlannerModelForTest(fn: PlannerModel | null): void {
  _modelForTest = fn;
}

/** Stable short keys the model sees instead of opaque actor ids. */
function candidateKeys(candidates: readonly PlannerCandidate[]): string[] {
  let n = 0;
  return candidates.map((c) => (c.isCommander ? 'commander' : `a${++n}`));
}

export async function planUserDispatch(input: {
  uid: string;
  cid: string;
  turnId: string;
  text: string;
  candidates: readonly PlannerCandidate[];
  recentHistory: string;
  signal: AbortSignal;
}): Promise<DispatchPlanResult> {
  const keys = candidateKeys(input.candidates);
  const keyToId = new Map(keys.map((key, i) => [key, input.candidates[i].id]));
  const { prompts } = await import('../../prompts/loader');
  const message = prompts.load('dispatch_planner', {
    candidates: input.candidates.map((c, i) => JSON.stringify({
      key: keys[i],
      name: c.name,
      role: c.description,
      mentioned: c.mentioned,
    })).join('\n'),
    recent_history: input.recentHistory.trim() || '(none)',
    message: input.text,
  });
  const timeout = AbortSignal.timeout(PLANNER_TIMEOUT_MS);
  const signal = AbortSignal.any([input.signal, timeout]);
  let raw: string;
  try {
    const model: PlannerModel = _modelForTest
      || (await import('../../model/core-agent/runner')).completeDispatchPlan;
    raw = await model({
      userId: input.uid, cid: input.cid, turnId: input.turnId, message, signal,
      request: { text: input.text, candidates: input.candidates.map((c, i) => ({ ...c, key: keys[i] })) },
    });
  } catch (err) {
    if (input.signal.aborted) return { ok: false, reason: 'aborted' };
    if (timeout.aborted) return { ok: false, reason: 'timeout' };
    const message = String((err as Error)?.message || err).slice(0, 160);
    return dispatchModelFailure(err, /unavailable/i.test(message) ? 'unavailable' : 'failed');
  }
  if (input.signal.aborted) return { ok: false, reason: 'aborted' };
  return validateDispatchPlan(raw, {
    keyToId,
    mentioned: input.candidates.filter((c) => c.mentioned).map((c) => c.id),
  });
}

/** Parse and check a planner reply. Pure — unit-testable without a model. */
export function validateDispatchPlan(
  raw: string,
  ctx: { keyToId: ReadonlyMap<string, string>; mentioned: readonly string[] },
): DispatchPlanResult {
  const invalid = (detail: DispatchValidationCode): DispatchPlanResult => ({ ok: false, reason: 'invalid', detail });
  const parsed = parsePlannerJson(raw);
  if (!parsed) return invalid('not_json');
  const question = typeof parsed.question === 'string' ? parsed.question.trim() : '';
  if (question) return { ok: false, reason: 'question', question: question.slice(0, 500) };
  const rawTasks: unknown[] = Array.isArray(parsed.tasks) ? parsed.tasks : [];
  if (!rawTasks.length || rawTasks.length > MAX_PLANNED_TASKS) return invalid('task_count');
  const keyIndex = new Map<string, number>();
  const tasks: PlannedTask[] = [];
  for (let i = 0; i < rawTasks.length; i += 1) {
    const task = (rawTasks[i] && typeof rawTasks[i] === 'object' ? rawTasks[i] : {}) as Record<string, unknown>;
    const assignee = ctx.keyToId.get(String(task.assignee ?? ''));
    if (!assignee) return invalid('unknown_assignee');
    const part = typeof task.part === 'string' ? task.part.trim().slice(0, MAX_PART_CHARS) : '';
    if (!part) return invalid('empty_part');
    const key = typeof task.key === 'string' && task.key.trim() ? task.key.trim() : `t${i + 1}`;
    if (keyIndex.has(key)) return invalid('duplicate_key');
    if (task.after !== undefined && !Array.isArray(task.after)) return invalid('after_not_array');
    const after: number[] = [];
    for (const dep of Array.isArray(task.after) ? task.after : []) {
      const index = keyIndex.get(String(dep));
      // Only earlier tasks: forward or self references could form a cycle.
      if (index === undefined) return invalid('after_not_earlier');
      if (!after.includes(index)) after.push(index);
    }
    keyIndex.set(key, i);
    tasks.push({ assignee, part, after });
  }
  const references = [...new Set((Array.isArray(parsed.references) ? parsed.references : [])
    .map((key: unknown) => ctx.keyToId.get(String(key)))
    .filter((id: string | undefined): id is string => !!id))];
  const covered = new Set<string>([...tasks.map((t) => t.assignee), ...references]);
  if (ctx.mentioned.some((id) => !covered.has(id))) return invalid('mention_dropped');
  return { ok: true, plan: { tasks, references } };
}

/** The first JSON object in the reply, tolerating a code fence or stray prose. */
function parsePlannerJson(raw: string): Record<string, unknown> | null {
  const text = String(raw || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Model-facing split note for one planned task (consume-time prepend). It
 * names the whole plan so the owner does only its part, and who receives its
 * result so it writes that result for its consumer. */
export function buildAssignmentContext(
  plan: DispatchPlan,
  index: number,
  nameOf: (actorId: string) => string,
  /** Worded for a later turn of the same task (a user reply that continues
   * it), whose input no longer carries the split message. */
  continuing = false,
): string {
  const clean = (s: string) => s.replace(/<\/?task-assignment\b[^>]*>/gi, '').replace(/\s+/g, ' ').trim();
  const lines = plan.tasks.map((task, i) => {
    const waits = task.after.length ? ` (after ${task.after.map((j) => j + 1).join(', ')})` : '';
    return `${i + 1}. ${nameOf(task.assignee)} — ${clean(task.part)}${waits}`;
  });
  const consumers = plan.tasks
    .map((task, i) => ({ task, i }))
    .filter(({ task }) => task.after.includes(index))
    .map(({ task, i }) => `${i + 1} (${nameOf(task.assignee)})`);
  return [
    '<task-assignment>',
    continuing
      ? 'This message continues your task from an earlier user message that the host split into tasks for named actors. Do only your own task; the other tasks belong to their owners.'
      : 'The host split the user message below into tasks for named actors. Do only your own task; the other tasks belong to their owners. A task listed with "after" waits for the listed tasks to finish and submit their results.',
    'Plan:',
    ...lines,
    `Your task: ${index + 1}. ${clean(plan.tasks[index].part)}`,
    `Your result goes to: ${consumers.length ? consumers.join(', ') : 'the user'}`,
    '</task-assignment>',
  ].join('\n');
}
