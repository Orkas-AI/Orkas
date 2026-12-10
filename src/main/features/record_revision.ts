/** Read an existing record clock without manufacturing a date for legacy data. */
export function recordRevision(value: unknown): number {
  if (typeof value !== 'string') return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** New cross-device edits use an unambiguous UTC clock and advance past the record they edit. */
export function nextRecordRevision(...previous: unknown[]): string {
  const ms = Math.max(0, ...previous.map(recordRevision));
  return new Date(Math.max(Date.now(), Math.min(ms + 1, 8.64e15))).toISOString();
}

export const TASK_STATUS_FIELDS = ['status', 'status_changed_at', 'status_changed_by', 'done_at'] as const;
const TODO_INDEPENDENT_FIELDS = [...TASK_STATUS_FIELDS, 'last_change_cid'];
const AUTOMATION_INDEPENDENT_FIELDS = [
  'last_run_at', 'run_count', 'last_run', 'previous_run', 'conversation_id', 'scheduled_run_count', 'enabled', 'enabled_change',
];

/** Fields outside the definition can advance while another device edits it. */
export function recordDefinition<T extends object>(record: T, kind: 'todo' | 'automation'): Partial<T> {
  const definition = { ...record } as Record<string, unknown>;
  delete definition.updated_at;
  delete definition.definition_updated_at;
  const independentFields = kind === 'todo' ? TODO_INDEPENDENT_FIELDS : AUTOMATION_INDEPENDENT_FIELDS;
  for (const field of independentFields) delete definition[field];
  return definition as Partial<T>;
}

/** A run of an earlier schedule does not consume a newly selected one-time date. */
export function oneTimeOccurrenceCovered(
  schedule: { type: string; at?: unknown }, lastRun: string | Date | null | undefined,
): boolean {
  if (schedule.type !== 'one_time' || typeof schedule.at !== 'string') return false;
  const boundary = Date.parse(schedule.at);
  const coveredThrough = lastRun instanceof Date ? lastRun.getTime()
    : typeof lastRun === 'string' ? Date.parse(lastRun) : NaN;
  return Number.isFinite(boundary) && Number.isFinite(coveredThrough) && coveredThrough >= boundary;
}

/** A scheduled one-time disable changes the effective state, while preserving the user's choice. */
export function automationEnableChoice(task: {
  enabled: boolean;
  updated_at: string;
  last_run_at?: string;
  schedule: { type: string; at?: unknown };
  enabled_change?: { at: string; enabled: boolean };
}): { at: string; enabled: boolean } {
  const change = task.enabled_change;
  const consumed = !task.enabled && oneTimeOccurrenceCovered(task.schedule, task.last_run_at)
    ? recordRevision(task.last_run_at) : 0;
  if (change && typeof change.enabled === 'boolean' && recordRevision(change.at)) {
    if (change.enabled === task.enabled || (consumed && consumed >= recordRevision(change.at))) return change;
  }
  return { at: task.updated_at, enabled: task.enabled || (!!consumed && consumed >= recordRevision(task.updated_at)) };
}
