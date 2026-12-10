/**
 * Per-conversation cumulative token meter — a coarse cost BACKSTOP, not a
 * budget allocator.
 *
 * The turn-count guards (`MAX_WORKER_TURNS`, the identical-turn hard stop) bound
 * how many turns a runtime takes, but not the COST of a task: one user request
 * can fan out to many nested agent turns, each burning a large context, and a
 * near-duplicate spin can churn turns that each cost real tokens. This meter
 * counts fresh input, output and cache writes for the current task so the
 * worker loop can hard-stop a task that has burned an unreasonable amount before
 * starting the next turn. It deliberately does NOT allocate per-agent budgets or
 * price by model; it only catches the pathological "this single task burned a
 * huge amount" case.
 *
 * Each native provider request records usage when it settles, and subsequent
 * requests check this same meter (including retries and nested workers with a
 * cid). The group-chat admission gate also stops queued runs. New USER messages
 * reset the allowance; CLI usage is outside this backstop. Pure in-memory, with
 * no task identity, per-agent allocation or persistence.
 */

/** Default per-task ceiling (fresh input, output and cache writes). Generous on purpose — far
 *  above any normal heavy task (deep research, video), so it only trips on a
 *  runaway. Override with ORKAS_MAX_TASK_TOKENS (0 or negative disables). */
const DEFAULT_MAX_TASK_TOKENS = 25_000_000;

function resolveMaxTaskTokens(): number {
  const raw = process.env.ORKAS_MAX_TASK_TOKENS;
  if (raw === undefined || raw === '') return DEFAULT_MAX_TASK_TOKENS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_TASK_TOKENS;
  return n; // <= 0 disables the backstop (checked in isOverTaskBudget)
}

// cid → cumulative metered tokens for the current task.
const _taskTokens = new Map<string, number>();

type MeteredUsage = { inputTokens?: number; outputTokens?: number; cacheWriteTokens?: number; totalTokens?: number };

function meteredTokens(usage: MeteredUsage): number {
  const cacheWrites = Number.isFinite(usage.cacheWriteTokens)
    ? Math.max(0, Number(usage.cacheWriteTokens)) : 0;
  const total = Number.isFinite(usage.totalTokens)
    ? Number(usage.totalTokens)
    : (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0) + cacheWrites;
  return total > 0 ? total : 0;
}


export function recordUsageTokens(cid: string | undefined, usage: MeteredUsage | undefined): void {
  if (!cid || !usage) return;
  const total = meteredTokens(usage);
  if (!total) return;
  _taskTokens.set(cid, (_taskTokens.get(cid) || 0) + total);
}

/** Cumulative metered tokens for a conversation's current task. */
export function taskTokens(cid: string): number {
  return _taskTokens.get(cid) || 0;
}

/** Clear a conversation's task meter — call when a new user message starts a
 *  fresh task, and when the conversation is torn down. */
export function resetTaskTokens(cid: string): void {
  _taskTokens.delete(cid);
}

/** True iff the conversation's current task has burned past the backstop
 *  ceiling. Always false when the ceiling is disabled (<= 0). */
export function isOverTaskBudget(cid: string): boolean {
  const max = resolveMaxTaskTokens();
  if (max <= 0) return false;
  return taskTokens(cid) >= max;
}

/** Current ceiling (for logging / tests). */
export function maxTaskTokens(): number {
  return resolveMaxTaskTokens();
}

/** A short-lived host operation can use the same accounting without a chat
 * identity or sharing the conversation's allowance. */
export function createScopedTaskBudget(limit: number) {
  let used = 0;
  return {
    recordUsage(usage: MeteredUsage) { used += meteredTokens(usage); },
    isExhausted() { return used >= limit; },
  };
}
export type ScopedTaskBudget = ReturnType<typeof createScopedTaskBudget>;

