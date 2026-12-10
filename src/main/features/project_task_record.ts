/** Shared compatibility reader for private task imports and local task reads. */
import type { ActivityNotificationStatus } from '../util/activity-notification-events';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readJson } from '../storage';
import { taskContent } from '../util/project-task-content';
import { taskNoteLimitEnd } from '../../core-agent/src/shared/task-note-limit';
import type { ProjectTask, TaskNoteKind, TaskStatus } from './project_tasks';

export const COMPLETED_TODO_VISIBLE_MS = 72 * 3_600_000;

function todoActivityState(task: Partial<ProjectTask>) {
  if ((task.status === 'todo' || task.status === 'progress') && task.note_kind === 'blocker' && task.note) return 'blocked';
  return task.status;
}

/** The comparison mirrors the state changes visible on the Activity feed. */
export function todoActivityNotificationStatus(
  next: ProjectTask, previous: Partial<ProjectTask> | null | undefined,
): ActivityNotificationStatus | undefined {
  const state = todoActivityState(next);
  if (previous && state === todoActivityState(previous)
      && (state !== 'blocked' || next.note === previous.note)) {
    return;
  }
  if (state === 'review') return 'todo_review';
  if (state === 'done') {
    const completedAt = Date.parse(next.status_changed_at || next.done_at || next.updated_at);
    return completedAt >= Date.now() - COMPLETED_TODO_VISIBLE_MS ? 'todo_completed' : undefined;
  }
  if (state === 'blocked') return 'todo_blocked';
  return previous ? 'todo_updated' : 'todo_added';
}

export const TASK_STATUSES: readonly TaskStatus[] = ['todo', 'progress', 'review', 'done'];
export const TASK_NOTE_KINDS: readonly TaskNoteKind[] = ['result', 'blocker'];

/** The to-do submitted for review by an automatic execution in this account. */
export interface AutomaticTodoTarget {
  readonly project_id: string;
  readonly task_id: string;
}

export function readAutomaticTodoTarget(value: unknown): AutomaticTodoTarget | undefined {
  if (!value || typeof value !== 'object' || !('project_id' in value) || !('task_id' in value)
      || typeof value.project_id !== 'string' || typeof value.task_id !== 'string'
      || !TASK_ID_RE.test(value.task_id)) return undefined;
  return { project_id: value.project_id, task_id: value.task_id };
}

const TASK_EDITOR_FIELDS = ['content', 'status', 'due_at', 'owner'] as const;
type TaskEditorField = typeof TASK_EDITOR_FIELDS[number];
export type TaskEditorBase = Partial<Record<TaskEditorField, string>>;

export function parseTaskEditorBase(value: unknown): TaskEditorBase | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid task editor base');
  const entries = Object.entries(value);
  if (entries.some(([key, text]) => !TASK_EDITOR_FIELDS.some(field => field === key)
      || typeof text !== 'string' || text.length > 4000)) throw new Error('invalid task editor base');
  return Object.fromEntries(entries);
}

export class TaskEditorConflict extends Error {
  constructor(readonly latest: TaskEditorBase, readonly ownerName?: string) {
    super('task_edit_conflict');
  }
}

/** Compare only the submitted fields. Repeating the current value is safe. */
export function checkTaskEditorBase(base: TaskEditorBase, current: ProjectTask, next: ProjectTask): void {
  const value = (task: ProjectTask, field: TaskEditorField) => field === 'owner'
    ? task.owner_agent_id || task.owner_agent || '' : task[field] || '';
  const latest: TaskEditorBase = {};
  for (const field of TASK_EDITOR_FIELDS) {
    if (base[field] === undefined) continue;
    const actual = value(current, field);
    if (actual !== base[field] && actual !== value(next, field)) latest[field] = actual;
  }
  if (Object.keys(latest).length) throw new TaskEditorConflict(latest, current.owner_agent);
}

/** Cleanup deletes the version the user reviewed, never a later edit. */
export type TaskDeleteExpectation = Pick<ProjectTask, 'content' | 'status' | 'created_at' | 'updated_at'>;
export function matchesTaskDeleteExpectation(task: ProjectTask | null | undefined, expected: TaskDeleteExpectation): boolean {
  return !!task && !!expected && typeof expected.content === 'string' && TASK_STATUSES.includes(expected.status)
    && typeof expected.created_at === 'string' && typeof expected.updated_at === 'string'
    && task.content === expected.content && task.status === expected.status
    && task.created_at === expected.created_at && task.updated_at === expected.updated_at;
}
const TASK_ID_RE = /^t_[a-f0-9]{12}$/;

/** Reorder only validated members; an order hint cannot add or remove a file. */
export function orderTaskAttachments(available: string[], preferred?: string[]): string[] {
  const remaining = new Set(available);
  const ordered: string[] = [];
  for (const name of Array.isArray(preferred) ? preferred : []) {
    if (!remaining.delete(name)) continue;
    ordered.push(name);
  }
  return ordered.concat([...remaining]);
}

/** Commander is a reserved actor, including legacy name-only task records.
 * A stable id takes precedence over the display name. */
export function isCommanderTaskOwner(owner: { owner_agent_id?: string; owner_agent?: string }): boolean {
  return owner.owner_agent_id === 'commander' || (!owner.owner_agent_id
    && (owner.owner_agent === 'commander' || owner.owner_agent === 'Commander'));
}

export type TaskOwnerReference = Pick<ProjectTask, 'owner_agent_id' | 'owner_agent'>;

export function matchesTaskOwner(current: TaskOwnerReference, expected: TaskOwnerReference): boolean {
  if (isCommanderTaskOwner(current) && isCommanderTaskOwner(expected)) return true;
  if (current.owner_agent_id || expected.owner_agent_id) return current.owner_agent_id === expected.owner_agent_id;
  return (current.owner_agent || '') === (expected.owner_agent || '');
}

/** Host-only admission guard. The selected brief and its local attachment
 * versions must still be current when we claim the to-do for execution. */
export type TaskRunExpectation = {
  task: Pick<ProjectTask, 'created_at' | 'updated_at' | 'definition_updated_at' | 'content' | 'due_at' | 'depends_on' | 'attachments'>;
  verifyAttachments?: () => Promise<boolean>;
};

export async function matchesTaskRunExpectation(current: ProjectTask, expected: TaskRunExpectation): Promise<boolean> {
  const selected = expected.task;
  return current.created_at === selected.created_at
    && (current.definition_updated_at ?? current.updated_at) === (selected.definition_updated_at ?? selected.updated_at)
    && current.content === selected.content
    && current.due_at === selected.due_at
    && isDeepStrictEqual(current.depends_on || [], selected.depends_on || [])
    && isDeepStrictEqual(current.attachments || [], selected.attachments || [])
    && (!expected.verifyAttachments || await expected.verifyAttachments());
}

/** Check an existing ID against a validated editor create before returning it
 * as a replay. Different requests may have the same fields and distinct IDs. */
export function matchesEditorTaskCreate(current: ProjectTask, requested: ProjectTask): boolean {
  return current.id === requested.id && current.created_by === 'user'
    && current.content === requested.content && current.status === requested.status
    && current.due_at === requested.due_at
    && matchesTaskOwner(current, requested)
    && isDeepStrictEqual(current.depends_on || [], requested.depends_on || [])
    && isDeepStrictEqual(current.attachments || [], requested.attachments || []);
}

export function clampStr(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}

/** Coerce a persisted (possibly hand-edited / synced / older-shape) record into
 *  a valid ProjectTask, or null if unusable. Never throws on bad input. */
/** A due date is a local calendar day, `YYYY-MM-DD`, never a time: the user
 *  asks for "by Friday", and every device reads the same day. */
const DUE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export function isDueDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DUE_DATE_RE.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Accept Unix seconds and legacy ISO text in local to-do records. */
function taskTimeFromSeconds(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 8_640_000_000) {
    return new Date(value * 1000).toISOString();
  }
}

function taskTimeText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : taskTimeFromSeconds(value);
}

export function normaliseTask(raw: any): ProjectTask | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!TASK_ID_RE.test(id)) return null;
  const content = taskContent(raw);
  if (!content) return null;
  // Older names retain their stage; retired blocked/cancelled tasks reopen as
  // todo. Reads preserve the source file; an ordinary edit persists the mapping.
  const storedStatus = raw.status === 'in_progress' ? 'progress'
    : raw.status === 'in_review' ? 'review' : raw.status;
  const status: TaskStatus = TASK_STATUSES.includes(storedStatus) ? storedStatus : 'todo';
  const createdAt = taskTimeText(raw.created_at);
  const updatedAt = taskTimeText(raw.updated_at);
  const now = new Date().toISOString();
  const t: ProjectTask = {
    id,
    content,
    status,
    created_by: typeof raw.created_by === 'string' && raw.created_by ? raw.created_by : 'user',
    created_at: createdAt ?? now,
    updated_at: updatedAt ?? now,
  };
  const owner = clampStr(raw.owner_agent, 200);
  if (owner) t.owner_agent = owner;
  if (typeof raw.owner_agent_id === 'string' && raw.owner_agent_id) t.owner_agent_id = raw.owner_agent_id;
  if (Array.isArray(raw.depends_on)) {
    const depCandidates: string[] = raw.depends_on.filter(
      (d: unknown): d is string => typeof d === 'string' && TASK_ID_RE.test(d),
    );
    const deps = [...new Set(depCandidates)];
    if (deps.length) t.depends_on = deps;
  }
  if (typeof raw.origin_cid === 'string' && raw.origin_cid) t.origin_cid = raw.origin_cid;
  if (Array.isArray(raw.attachments)) {
    const names = [...new Set(
      raw.attachments.map((n: unknown) => sanitiseTaskAttachmentName(n)).filter((n: string): n is string => !!n),
    )] as string[];
    if (names.length) t.attachments = names;
  }
  const doneAt = taskTimeText(raw.done_at);
  if (status === 'done' && doneAt) t.done_at = doneAt;
  if (isDueDate(raw.due_at)) t.due_at = raw.due_at;
  const statusChangedAt = taskTimeText(raw.status_changed_at);
  const definitionUpdatedAt = taskTimeText(raw.definition_updated_at);
  if (statusChangedAt) t.status_changed_at = statusChangedAt;
  if (definitionUpdatedAt) t.definition_updated_at = definitionUpdatedAt;
  if (raw.status_changed_by === 'user') t.status_changed_by = 'user';
  if (typeof raw.last_change_cid === 'string' && raw.last_change_cid) t.last_change_cid = raw.last_change_cid;
  // A synced or hand-edited note past the bound is clipped, never dropped.
  const rawNote = typeof raw.note === 'string' ? raw.note.trim() : '';
  const note = rawNote.slice(0, taskNoteLimitEnd(rawNote));
  if (note) {
    t.note = note;
    t.note_kind = TASK_NOTE_KINDS.includes(raw.note_kind) ? raw.note_kind : 'result';
  }
  return t;
}

/** Authoritative lookup for a dependency omitted from the tolerant backlog.
 * Only a missing file is absence; malformed/unreadable records are unknown. */
export async function readTaskRecordStrict(file: string, id: string): Promise<ProjectTask | null> {
  try {
    const task = normaliseTask(await readJson(file, { strict: true }));
    if (!task || task.id !== id) throw new Error('invalid task record');
    return task;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

// Attachment names cross OS boundaries via IPC and cloud-synced task JSON. Treat
// both separator styles as directory boundaries, take the basename, and reject
// traversal / dotfiles — host-independent, mirroring auto_tasks._sanitiseFilename.
export function sanitiseTaskAttachmentName(name: unknown): string {
  if (typeof name !== 'string') return '';
  const base = path.posix.basename(name.replace(/\\/g, '/')).trim();
  if (!base || base === '.' || base === '..' || base.startsWith('.')) return '';
  return base.length > 200 ? base.slice(0, 200) : base;
}
