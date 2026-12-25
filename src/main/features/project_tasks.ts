/**
 * To-do tasks — project backlogs plus account-level global tasks.
 *
 * The third layer of a project's work-state (see
 * Common/docs/plans/project-work-state.md):
 *   - goal + rules   → ORKAS.md  (user-owned, agent read-only)   [projects.ts]
 *   - TASKS (here)   → tasks/<tid>.json  (user + agent, structured, shared)
 *   - decisions/notes→ MEMORY.md (agent freeform)                [memory.ts]
 *
 * Storage: ONE file per task under `<uid>/cloud/projects/<pid>/tasks/<tid>.json`
 * for project tasks or `<uid>/cloud/tasks/<tid>.json` for global tasks.
 * Per-task files — not a single array — so
 * multi-agent / multi-device concurrent edits of DIFFERENT tasks never
 * sync-conflict; listing is a directory scan (directory-is-truth, no aggregate
 * index — mirrors `projects.ts`). Files are plain + human-readable (owner stored
 * as NAME + id) so the user can open, review, and edit anything an agent wrote.
 *
 * Owner reference: `owner_agent` is a display NAME (LLM/user-facing; ids are
 * error-prone for an LLM to write). `owner_agent_id` is the resolved id, kept
 * for a stable link across agent rename. This layer only VALIDATES an
 * already-resolved `owner_agent_id` against project bindings or the available
 * account registry for global tasks; the name→id
 * resolution lives with the caller (P0 UI picks from bound agents; the P1
 * `todo_tasks` tool resolves before calling here).
 */

import { emitActivityNotification } from '../util/activity-notification-events';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { Mutex } from 'async-mutex';

import * as path from 'node:path';

import {
  projectTasksDir,
  projectTaskFile,
  projectTaskAttachmentsDir,
  userTasksDir,
  userTaskFile,
  userTaskAttachmentsDir,
  userCloudRoot,
  userLocalRoot,
  taskAttachmentEditDir,
} from '../paths';
import { readJson, writeBytesAtomic, writeJson } from '../storage';
import { commitTodoAttachmentEdit, editedAttachmentNames, requireTaskAttachmentDirectory,
  validateTodoAttachmentDraftId, type TodoAttachmentEdit } from './todo_attachment_edit';
import { nextRecordRevision, recordDefinition, recordRevision } from './record_revision';
import { FileSnapshotCache, mapFileSnapshots } from '../util/file-snapshot';
import { createLogger } from '../logger';
import { logErrorSummary, logPathRef, maskId } from '../util/log-redact';
import { taskContent } from '../util/project-task-content';
import { isTaskNoteWithinLimit } from '../../core-agent/src/shared/task-note-limit';
import { clampStr, isCommanderTaskOwner, isDueDate, orderTaskAttachments, normaliseTask as _normaliseTask, readTaskRecordStrict, sanitiseTaskAttachmentName as _sanitiseAttachmentName,
  matchesEditorTaskCreate, matchesTaskDeleteExpectation, type TaskDeleteExpectation, matchesTaskOwner, type TaskOwnerReference,
  matchesTaskRunExpectation, type TaskRunExpectation,
  checkTaskEditorBase, TaskEditorConflict, todoActivityNotificationStatus, type TaskEditorBase,
  COMPLETED_TODO_VISIBLE_MS, TASK_NOTE_KINDS, TASK_STATUSES as STATUSES } from './project_task_record';
import { ALLOWED_EXTENSIONS } from './chat_attachments';
import { isAgentEnabled } from './component_enabled';
import * as projects from './projects';
import * as agents from './agents';
import { getActiveUserId } from './users';

const log = createLogger('project-tasks');

export type TaskStatus = 'todo' | 'progress' | 'review' | 'done';
export type TaskNoteKind = 'result' | 'blocker';
// Review is unfinished work awaiting confirmation, so it counts as open.
const OPEN_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['todo', 'progress', 'review']);

export const TASK_CONTENT_MAX = 4000;

export interface ProjectTask {
  id: string;
  content: string;
  status: TaskStatus;
  /** Agent display NAME (user/LLM-facing). */
  owner_agent?: string;
  /** Resolved agent id (stable across rename); validated against its scope. */
  owner_agent_id?: string;
  /** 'user' or an agent display name. */
  created_by: string;
  depends_on?: string[];
  /** Latest successfully dispatched execution conversation; legacy field name. */
  origin_cid?: string;
  /** Filenames under `task_attachments/<id>/`, copied into the conversation the
   *  task starts (manual Run or the auto-advance driver), like the composer's. */
  attachments?: string[];
  created_at: string;
  updated_at: string;
  definition_updated_at?: string;
  done_at?: string;
  /** Local calendar day (`YYYY-MM-DD`) the user wants this done by. */
  due_at?: string;
  /** When the current status began. Set at creation and moved only by a status
   *  change; older records have none. */
  status_changed_at?: string;
  /** `user` when the user set the current status in the app; absent when a
   *  model or the host did. The user has already seen their own changes. */
  status_changed_by?: 'user';
  /** The conversation whose tool call created this to-do or last changed its
   *  status or note. Someone in that conversation has already seen it. */
  last_change_cid?: string;
  /** The latest result, or what the user must provide while it is stuck. */
  note?: string;
  note_kind?: TaskNoteKind;
}

export type ProjectTaskRead = ProjectTask;

export type TaskError =
  | 'project_not_found'
  | 'task_not_found'
  | 'due_invalid'
  | 'note_too_long'
  | 'note_invalid'
  | 'content_empty'
  | 'content_too_long'
  | 'content_invalid'
  | 'content_required_for_update'
  | 'bad_status'
  | 'status_conflict'
  | 'owner_not_bound'
  | 'agent_disabled'
  | 'dependency_not_found'
  | 'dependency_unavailable'
  | 'dependency_self'
  | 'dependency_cycle'
  | 'id_taken'
  | 'task_changed'
  | 'delete_failed';

const TASK_ID_RE = /^t_[a-f0-9]{12}$/;
const _taskScopeLocks = new Map<string, Mutex>();
const _taskUpdateLocks = new Map<string, Mutex>();

function _tasksDir(uid: string, pid: string): string {
  return pid ? projectTasksDir(uid, pid) : userTasksDir(uid);
}

function _taskFile(uid: string, pid: string, tid: string): string {
  return pid ? projectTaskFile(uid, pid, tid) : userTaskFile(uid, tid);
}

function _taskAttachmentsDir(uid: string, pid: string, tid: string): string {
  return pid ? projectTaskAttachmentsDir(uid, pid, tid) : userTaskAttachmentsDir(uid, tid);
}

async function _scopeExists(uid: string, pid: string): Promise<boolean> {
  return !pid || projects.projectExists(uid, pid);
}

function _scopeLog(pid: string): string {
  return pid ? 'project' : 'global';
}

function genTaskId(): string {
  return 't_' + crypto.randomBytes(6).toString('hex');
}

function canonicalOpenTaskContent(content: string): string {
  let normalized = content.normalize('NFKC').trim();
  const wrappingQuotes: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'],
  ];
  for (const [open, close] of wrappingQuotes) {
    if (normalized.startsWith(open) && normalized.endsWith(close)) {
      normalized = normalized.slice(open.length, -close.length).trim();
      break;
    }
  }
  return normalized.replace(/\s+/g, ' ').toLowerCase();
}

/** Input-only compatibility for older clients; never persisted or returned. */
export interface TaskContentInput {
  content?: string;
  title?: string;
  detail?: string;
}

function validateTaskContent(input: TaskContentInput): TaskError | null {
  const fields = input.content !== undefined ? [input.content] : [input.title, input.detail];
  if (fields.some((value) => value !== undefined && typeof value !== 'string')) return 'content_invalid';
  const content = taskContent(input);
  if (!content) return 'content_empty';
  return content.length > TASK_CONTENT_MAX ? 'content_too_long' : null;
}

async function withTaskScopeLock<T>(uid: string, pid: string, fn: () => Promise<T>): Promise<T> {
  const key = `${uid}\0${pid}`;
  const lock = _taskScopeLocks.get(key) || new Mutex();
  _taskScopeLocks.set(key, lock);
  try {
    return await lock.runExclusive(fn);
  } finally {
    if (_taskScopeLocks.get(key) === lock && !lock.isLocked()) _taskScopeLocks.delete(key);
  }
}

async function withTaskUpdateLock<T>(uid: string, pid: string, tid: string, fn: () => Promise<T>): Promise<T> {
  const key = `${uid}\0${pid}\0${tid}`;
  const lock = _taskUpdateLocks.get(key) || new Mutex();
  _taskUpdateLocks.set(key, lock);
  try {
    return await lock.runExclusive(fn);
  } finally {
    if (_taskUpdateLocks.get(key) === lock && !lock.isLocked()) _taskUpdateLocks.delete(key);
  }
}

function _attachmentExtOk(name: string): boolean {
  const i = name.lastIndexOf('.');
  const ext = i >= 0 ? name.slice(i).toLowerCase() : '';
  return ALLOWED_EXTENSIONS.has(ext);
}

async function _readTask(uid: string, pid: string, tid: string): Promise<ProjectTask | null> {
  const f = _taskFile(uid, pid, tid);
  try {
    const task = _normaliseTask(await readJson(f));
    return task;
  } catch (err) {
    log.warn('read task', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), error: logErrorSummary(err) });
    return null;
  }
}

async function _writeTask(uid: string, pid: string, t: ProjectTask): Promise<void> {
  fs.mkdirSync(_tasksDir(uid, pid), { recursive: true });
  await writeJson(_taskFile(uid, pid, t.id), t);

  _notifyTasksChanged(uid, pid);
}

// Local, in-process change notification — index.ts wires it to a renderer
// broadcast so an open project's to-do list refreshes live when a task is
// created/updated/deleted from anywhere (the auto-advance driver, the model's
// todo_tasks tool), not only after a view reload.
export interface TasksChangedEvent { uid: string; pid: string }
type TasksChangedListener = (e: TasksChangedEvent) => void;
const _tasksChangedListeners: TasksChangedListener[] = [];
export function onTasksChanged(cb: TasksChangedListener): void {
  if (typeof cb === 'function') _tasksChangedListeners.push(cb);
}
function _notifyTasksChanged(uid: string, pid: string): void {
  for (const cb of _tasksChangedListeners) {
    try { cb({ uid, pid }); } catch { /* a listener must never break a task write */ }
  }
}


/** Validate a project-bound owner or an available account-global owner.
 * Returns the fields to persist, or 'owner_not_bound'. */
async function _resolveOwner(
  uid: string,
  pid: string,
  input: { owner_agent?: string; owner_agent_id?: string },
): Promise<{ owner_agent?: string; owner_agent_id?: string } | 'owner_not_bound'> {
  const id = typeof input.owner_agent_id === 'string' ? input.owner_agent_id.trim() : '';
  const name = clampStr(input.owner_agent, 200);
  if (!id && !name) return {};
  if (isCommanderTaskOwner({ owner_agent_id: id, owner_agent: name })) {
    if (getActiveUserId() !== uid) return 'owner_not_bound';
    return { owner_agent: 'Commander', owner_agent_id: 'commander' };
  }
  if (!pid) {
    // The registry is scoped to the active account. Never resolve an owner
    // for a different account through that registry.
    if (!id || getActiveUserId() !== uid) return 'owner_not_bound';
    const agent = (await agents.listAgentSummaries()).find((a) => a.agent_id === id && a.enabled !== false);
    if (!agent || getActiveUserId() !== uid) return 'owner_not_bound';
    return { owner_agent: agent.name, owner_agent_id: agent.agent_id };
  }
  if (id && !await projects.isAgentAvailableInProject(uid, pid, id)) return 'owner_not_bound';
  const out: { owner_agent?: string; owner_agent_id?: string } = {};
  if (name) out.owner_agent = name;
  if (id) out.owner_agent_id = id;
  return out;
}

function _isTaskOwnerEnabled(uid: string, owner: TaskOwnerReference): boolean {
  const id = owner.owner_agent_id;
  return !id || isCommanderTaskOwner(owner) || isAgentEnabled(uid, id);
}

// ── Public API ────────────────────────────────────────────────────────────

/** List one scope's tasks (directory scan). Empty pid selects the global scope.
 *  Backlog order = created_at asc. Missing project / tasks dir → []. */
export async function listTasks(uid: string, pid: string): Promise<ProjectTaskRead[]> {
  return listLocalTasksForMigration(uid, pid);
}

/** Distinguish unreadable local tasks from tasks that were removed. */
export async function listTaskSnapshot(uid: string, pid: string): Promise<{
  tasks: ProjectTaskRead[]; unavailable: ReadonlySet<string>;
}> {
  const unavailable = new Set<string>();
  const tasks = await listLocalTasksForMigration(uid, pid, unavailable);
  return { tasks, unavailable };
}

type TaskSearchRow = Pick<ProjectTask, 'id' | 'content' | 'status' | 'origin_cid'>;
const _searchSnapshots = new FileSnapshotCache<TaskSearchRow>(row => 128 + 2 * row.content.length);

/** A cached read-only projection within the resolved local task scope. */
export async function listTaskSearchRows(
  uid: string, pid: string, _project?: { project_id: string; name: string }, onIncomplete?: () => void,
): Promise<TaskSearchRow[]> {
  if (!(await _scopeExists(uid, pid))) return [];
  let entries: fs.Dirent[];
  try { entries = await fsp.readdir(_tasksDir(uid, pid), { withFileTypes: true }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') onIncomplete?.();
    return [];
  }
  const ids = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => entry.name.slice(0, -5)).filter(id => TASK_ID_RE.test(id));
  const rows = await mapFileSnapshots(ids, id => _searchSnapshots.read(_taskFile(uid, pid, id), async () => {
    const task = await _readTask(uid, pid, id);
    return task ? { id: task.id, content: task.content, status: task.status, origin_cid: task.origin_cid } : null;
  }));
  if (rows.some(row => row === null)) onIncomplete?.();
  return rows.filter((row): row is TaskSearchRow => row !== null);
}

export interface OpenTaskRow extends ProjectTaskRead {
  project_id: string;
  project_name: string;
}

/** Earlier due date first; a dated task before an undated one; equal
 *  otherwise, so a caller's own order decides among them. */
export function compareDueFirst(a: Pick<ProjectTask, 'due_at'>, b: Pick<ProjectTask, 'due_at'>): number {
  const dueA = a.due_at || '';
  const dueB = b.due_at || '';
  if (dueA && dueB) return dueA.localeCompare(dueB);
  if (dueA) return -1;
  if (dueB) return 1;
  return 0;
}

// The home page repeats the open to-do listing on every visit and, while
// visible, on task events; to-dos only accumulate. Each file's parsed task is
// kept against its identity, size and change times, so a listing re-reads
// only files that changed, whoever wrote them (to-do edits, a synced copy by
// rename, an in-place conflict rewrite). Recently completed rows also feed news.
// Per account, only the scopes and files seen by the latest listing are kept.
type OpenTaskFile = { signature: string; task: ProjectTask | null; unreadable: boolean };
const _openTaskFiles = new Map<string, Map<string, Map<string, OpenTaskFile>>>();

async function _openTasksInScope(
  uid: string, pid: string, previous: Map<string, OpenTaskFile> | undefined, kept: Map<string, OpenTaskFile>,
  onIncomplete?: () => void,
): Promise<ProjectTask[]> {
  if (!(await _scopeExists(uid, pid))) return [];
  let entries: fs.Dirent[];
  try { entries = await fsp.readdir(_tasksDir(uid, pid), { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onIncomplete?.();
    return [];
  }
  const files = entries.filter(e => e.isFile() && e.name.endsWith('.json')
    && TASK_ID_RE.test(e.name.slice(0, -'.json'.length)));
  const rows = new Array<ProjectTask | null>(files.length).fill(null);
  let next = 0;
  // A fixed worker set bounds both stat and cold JSON reads. Display limits
  // still apply after the complete, correctly ordered responsibility view.
  await Promise.all(Array.from({ length: Math.min(8, files.length) }, async () => {
    while (next < files.length) {
      const index = next++;
      const tid = files[index].name.slice(0, -'.json'.length);
      const file = _taskFile(uid, pid, tid);
      let st: fs.Stats;
      try { st = await fsp.stat(file); } catch { onIncomplete?.(); continue; }
      const signature = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      const cached = previous?.get(file);
      let entry = cached;
      if (cached?.signature !== signature) {
        const task = await _readTask(uid, pid, tid);
        entry = { signature, unreadable: !task, task: task && (task.status !== 'done' ||
          Date.parse(task.status_changed_at || task.done_at || task.updated_at) >= Date.now() - COMPLETED_TODO_VISIBLE_MS)
          ? task : null };
      }
      if (entry?.unreadable) onIncomplete?.();
      else if (entry) kept.set(file, entry);
      rows[index] = entry?.task ?? null;
    }
  }));
  return rows.filter((task): task is ProjectTask => task !== null);
}

/** Unfinished local to-dos across global and project scopes, newest first. */
export async function listOpenTasks(
  uid: string,
  limit?: number,
): Promise<{ tasks: OpenTaskRow[]; total: number; project_count: number; incomplete?: true }> {
  const { rows, projectCount, incomplete } = await _listAccountTaskRows(uid);
  const touched = (task: ProjectTask) => recordRevision(task.updated_at) || recordRevision(task.created_at);
  rows.sort((a, b) => compareDueFirst(a, b) || touched(b) - touched(a) || a.id.localeCompare(b.id));
  return {
    tasks: limit === undefined ? rows : rows.slice(0, Math.max(0, limit)),
    total: rows.length,
    project_count: projectCount,
    ...(incomplete ? { incomplete: true } : {}),
  };
}

/** The news feed uses the same responsibility and file-snapshot boundaries. */
type ProjectNameRows = Awaited<ReturnType<typeof projects.listProjectNameRows>>;
export async function listTasksForUpdates(
  uid: string, pid: string | undefined, projectNames: ProjectNameRows, onIncomplete?: () => void,
): Promise<OpenTaskRow[]> {
  const { rows, incomplete } = await _listAccountTaskRows(uid, { pid, projectNames });
  if (incomplete) onIncomplete?.();
  return rows;
}

async function _listAccountTaskRows(uid: string, updates?: { pid?: string; projectNames: ProjectNameRows }) {
  const scopes: Array<{ pid: string; name: string }> = [
    { pid: '', name: '' },
    ...(updates?.projectNames ?? await projects.listProjectNameRows(uid)).map((project) => ({
      pid: project.project_id,
      name: project.name || '',
    })),
  ];
  const rows: OpenTaskRow[] = [];
  let incomplete = false;
  const previousFiles = _openTaskFiles.get(uid);
  const keptFiles = updates?.pid ? new Map(previousFiles) : new Map<string, Map<string, OpenTaskFile>>();
  for (const scope of scopes) {
    if (updates?.pid && updates.pid !== scope.pid) continue;
    let tasks: ProjectTaskRead[];
    try {
      const kept = new Map<string, OpenTaskFile>();
      tasks = await _openTasksInScope(uid, scope.pid, previousFiles?.get(scope.pid), kept, () => { incomplete = true; });
      keptFiles.set(scope.pid, kept);
    } catch (err) {
      log.warn(`open to-do scope skipped user=${maskId(uid)} scope=${_scopeLog(scope.pid)}`, { error: logErrorSummary(err) });
      incomplete = true;
      continue;
    }
    for (const task of tasks) {
      if (!updates && task.status === 'done') continue;
      rows.push({ ...task, project_id: scope.pid, project_name: scope.name });
    }
  }
  _openTaskFiles.set(uid, keptFiles);
  return { rows, projectCount: scopes.length - 1, incomplete };
}

/** Local snapshot for the initial owner import; never pulls from Server. */
export async function listLocalTasksForMigration(uid: string, pid: string, unavailable?: Set<string>): Promise<ProjectTask[]> {
  if (!(await _scopeExists(uid, pid))) return [];
  const dir = _tasksDir(uid, pid);
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if (unavailable && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return [];
  }
  const ids: string[] = [];
  for (const e of entries) {
    if (!e.name.endsWith('.json')) continue;
    const tid = e.name.slice(0, -'.json'.length);
    if (!TASK_ID_RE.test(tid)) continue;
    if (e.isFile()) ids.push(tid);
    else unavailable?.add(tid);
  }
  const tasks = (await Promise.all(ids.map(async (tid) => {
    if (!unavailable) return _readTask(uid, pid, tid);
    try { return await readTaskRecordStrict(_taskFile(uid, pid, tid), tid); }
    catch { unavailable.add(tid); return null; }
  })))
    .filter((t): t is ProjectTask => t !== null);
  // created_at asc, id asc as a tiebreaker so ordering is DETERMINISTIC across
  // reloads (same-ms tasks won't jump around the list on refresh).
  tasks.sort((a, b) => recordRevision(a.created_at) - recordRevision(b.created_at) || a.id.localeCompare(b.id));
  return tasks;
}


/** Read a single task (normalised) or null if missing/malformed. */
export async function getTask(uid: string, pid: string, tid: string): Promise<ProjectTaskRead | null> {
  if (!TASK_ID_RE.test(tid)) return null;
  if (!(await _scopeExists(uid, pid))) return null;
  return _readTask(uid, pid, tid);
}

export interface TaskProgress {
  total: number;
  done: number;
  open: number;
  by_status: Record<TaskStatus, number>;
}

/** Derived progress — never stored (avoids drift). */
export function computeProgress(tasks: readonly ProjectTask[]): TaskProgress {
  const by_status = { todo: 0, progress: 0, review: 0, done: 0 } as Record<TaskStatus, number>;
  for (const t of tasks) by_status[t.status] = (by_status[t.status] || 0) + 1;
  const open = tasks.filter((t) => OPEN_STATUSES.has(t.status)).length;
  return { total: tasks.length, done: by_status.done, open, by_status };
}

/** User/LLM-facing projection. Keeps the full human-readable task record while
 *  excluding the internal stable owner id. Tool-result capping bounds large
 *  backlogs retrieved on demand. */
export interface ProjectTaskView {
  id: string;
  content: string;
  status: TaskStatus;
  owner_agent?: string;
  depends_on?: string[];
  attachments?: string[];
  origin_cid?: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  done_at?: string;
  due_at?: string;
  note?: string;
  note_kind?: TaskNoteKind;
  /** The user set the current status in the app, as their own decision. */
  status_changed_by?: 'user';
}
export function taskReadNote(t: ProjectTaskRead): Pick<ProjectTask, 'note' | 'note_kind'> {
  const { note, note_kind } = t;
  return note ? { note, note_kind: note_kind || 'result' } : {};
}

export function taskView(t: ProjectTaskRead): ProjectTaskView {
  return {
    id: t.id,
    content: t.content,
    status: t.status,
    ...(t.owner_agent ? { owner_agent: t.owner_agent } : {}),
    ...(t.depends_on?.length ? { depends_on: [...t.depends_on] } : {}),
    ...(t.attachments?.length ? { attachments: [...t.attachments] } : {}),
    ...(t.origin_cid ? { origin_cid: t.origin_cid } : {}),
    ...(t.due_at ? { due_at: t.due_at } : {}),
    created_by: t.created_by,
    created_at: t.created_at,
    updated_at: t.updated_at,
    ...(t.done_at ? { done_at: t.done_at } : {}),
    ...taskReadNote(t),
    ...(t.status_changed_by === 'user' ? { status_changed_by: 'user' as const } : {}),
  };
}

export interface CreateTaskInput extends TaskContentInput {
  status?: TaskStatus;
  owner_agent?: string;
  owner_agent_id?: string;
  depends_on?: string[];
  /** `YYYY-MM-DD`; empty means none. */
  due_at?: string;
  origin_cid?: string;
  /** 'user' or an agent display name. */
  created_by?: string;
  /** Host-only: the conversation of the tool call creating it. */
  change_cid?: string;
  /** A fresh `t_<12hex>` for a new editor submission. Draft attachments and
   *  retries of the same submission use this ID. */
  id?: string;
  /** Renderer selection order; directory membership remains authoritative. */
  attachment_order?: string[];
}

/** To-dos this one waits for that are not done yet. A dependency that no
 *  longer exists counts as resolved, as it does for auto-advance. */
export function openDependencies(task: Pick<ProjectTask, 'depends_on'>, tasks: readonly ProjectTask[]): ProjectTask[] {
  const deps = Array.isArray(task.depends_on) ? task.depends_on : [];
  if (!deps.length) return [];
  const byId = new Map(tasks.map((item) => [item.id, item]));
  return deps.map((id) => byId.get(id)).filter((dep): dep is ProjectTask => !!dep && dep.status !== 'done');
}

/** Admission uses the existing snapshot for known dependencies and verifies
 * only missing ids. Share the results within one selection pass so multiple
 * candidates waiting for the same omitted task incur just one local lookup. */
export function createTaskDependencyCheck(uid: string, pid: string, tasks: readonly ProjectTask[]) {
  let byId: Map<string, ProjectTask> | undefined;
  const missing = new Map<string, boolean>();
  let project: ReturnType<typeof projects.getProject> | undefined;
  let warned = false;
  return async (task: Pick<ProjectTask, 'depends_on'>): Promise<boolean> => {
    if (!task.depends_on?.length) return true;
    byId ??= new Map(tasks.map(item => [item.id, item]));
    for (const id of task.depends_on) {
      const known = byId.get(id);
      if (known) {
        if (known.status !== 'done') return false;
        continue;
      }
      if (!missing.has(id)) {
        let resolved = false;
        try {
          if (!TASK_ID_RE.test(id)) throw new Error('invalid dependency id');
          const scope = pid ? await (project ??= projects.getProject(uid, pid)) : null;
          if (pid && !scope) throw new Error('task scope unavailable');
          const dependency = await readTaskRecordStrict(_taskFile(uid, pid, id), id);
          resolved = !dependency || dependency.status === 'done';
        } catch (error) {
          // A damaged backlog should not emit one warning per missing id on
          // every automatic tick.
          if (!warned) {
            warned = true;
            log.warn('task dependency unavailable', { scope: _scopeLog(pid), error: logErrorSummary(error) });
          }
        }
        missing.set(id, resolved);
      }
      if (!missing.get(id)) return false;
    }
    return true;
  };
}

/** Dependencies a tool sets explicitly on create or update: unique ids of
 *  existing to-dos in the same scope, never the to-do itself, and never a
 *  cycle. A cycle would keep every member waiting, because auto-advance and
 *  Process now run a to-do only after its dependencies are done. The store
 *  itself keeps its legacy sanitizing (createTask drops malformed ids). */
export async function validateDependencies(
  uid: string, pid: string, tid: string | undefined, raw: unknown,
): Promise<{ ok: true; ids: string[] } | { ok: false; error: TaskError }> {
  if (!Array.isArray(raw)) return { ok: false, error: 'dependency_not_found' };
  const ids = [...new Set(raw.map((id) => (typeof id === 'string' ? id.trim() : '')))];
  if (!ids.length) return { ok: true, ids: [] };
  if (tid && ids.includes(tid)) return { ok: false, error: 'dependency_self' };
  const { tasks, unavailable } = await listTaskSnapshot(uid, pid);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const unreadable = (id: string) => unavailable.has(id) && !byId.has(id);
  if (ids.some(unreadable)) return { ok: false, error: 'dependency_unavailable' };
  if (ids.some((id) => !TASK_ID_RE.test(id) || !byId.has(id))) return { ok: false, error: 'dependency_not_found' };
  if (tid) {
    const seen = new Set<string>();
    const stack = [...ids];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === tid) return { ok: false, error: 'dependency_cycle' };
      if (seen.has(id)) continue;
      if (unreadable(id)) return { ok: false, error: 'dependency_unavailable' };
      seen.add(id);
      for (const next of byId.get(id)?.depends_on || []) stack.push(next);
    }
  }
  return { ok: true, ids };
}

/** The app's own editor creates as the user; tools pass their own `created_by`. */
function _createdByUser(input: CreateTaskInput): boolean {
  return (clampStr(input.created_by, 200) || 'user') === 'user';
}

export async function createTask(
  uid: string, pid: string, input: CreateTaskInput,
  options: { beforeWrite?: () => void; editorCreate?: boolean } = {},
): Promise<{ ok: true; task: ProjectTask; alreadyExists: boolean } | { ok: false; error: TaskError }> {
  if (!(await _scopeExists(uid, pid))) return { ok: false, error: 'project_not_found' };
  options.beforeWrite?.();
  const contentError = validateTaskContent(input);
  if (contentError) return { ok: false, error: contentError };
  const content = taskContent(input)!;
  if (input.status && !STATUSES.includes(input.status)) return { ok: false, error: 'bad_status' };
  if (input.due_at !== undefined && input.due_at !== '' && !isDueDate(input.due_at)) return { ok: false, error: 'due_invalid' };
  const owner = await _resolveOwner(uid, pid, input);
  if (owner === 'owner_not_bound') return { ok: false, error: 'owner_not_bound' };
  const dependsOn = Array.isArray(input.depends_on)
    ? [...new Set(input.depends_on.filter((dependency) => TASK_ID_RE.test(dependency)))]
    : [];

  const requestedStatus = input.status || 'todo';
  const { editorCreate = false } = options;
  return withTaskScopeLock(uid, pid, async () => {
    options.beforeWrite?.();
    // The editor uses the same id for staged attachments and creation retries.
    const suppliedId = typeof input.id === 'string' && TASK_ID_RE.test(input.id) ? input.id : '';
    if (!editorCreate && !suppliedId && OPEN_STATUSES.has(requestedStatus)) {
      const canonicalContent = canonicalOpenTaskContent(content);
      const existing = (await listTasks(uid, pid)).find((task) => (
        OPEN_STATUSES.has(task.status)
        && canonicalOpenTaskContent(task.content) === canonicalContent
      ));
      if (existing) {
        log.info('reused open task', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(existing.id) });
        return { ok: true, task: existing, alreadyExists: true };
      }
    }

    const id = suppliedId || genTaskId();
    return withTaskUpdateLock(uid, pid, id, async () => {
      options.beforeWrite?.();
      const attachments = suppliedId ? orderTaskAttachments(_scanAttachmentsDir(uid, pid, id), input.attachment_order) : [];
      const now = nextRecordRevision();
      const task: ProjectTask = {
        id,
        content,
        status: requestedStatus,
        created_by: clampStr(input.created_by, 200) || 'user',
        created_at: now,
        updated_at: now,
        definition_updated_at: now,
        status_changed_at: now,
        ...(_createdByUser(input) ? { status_changed_by: 'user' as const } : {}),
        ...(typeof input.change_cid === 'string' && input.change_cid ? { last_change_cid: input.change_cid } : {}),
        ...owner,
        ...(dependsOn.length ? { depends_on: dependsOn } : {}),
        ...(typeof input.origin_cid === 'string' && input.origin_cid ? { origin_cid: input.origin_cid } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(input.due_at ? { due_at: input.due_at } : {}),
      };
      if (suppliedId && fs.existsSync(_taskFile(uid, pid, suppliedId))) {
        const existing = editorCreate ? await _readTask(uid, pid, suppliedId) : null;
        return existing && matchesEditorTaskCreate(existing, task)
          ? { ok: true, task: existing, alreadyExists: true }
          : { ok: false, error: 'id_taken' };
      }
      // An identical retry can return the committed task after its owner is disabled.
      if (pid && !_isTaskOwnerEnabled(uid, owner)) return { ok: false, error: 'agent_disabled' };
      await _writeTask(uid, pid, task);
      const status = todoActivityNotificationStatus(task, null);
      if (status) emitActivityNotification({ user_id: uid, status });
      log.info('created', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(task.id), status: task.status });
      return { ok: true, task, alreadyExists: false };
    });
  });
}

export interface UpdateTaskPatch extends TaskContentInput {
  attachment_order?: string[];
  /** Replaces the to-dos this one waits for; an empty list clears them. */
  depends_on?: string[];
  status?: TaskStatus;
  owner_agent?: string;
  owner_agent_id?: string;
  /** `YYYY-MM-DD`; null or empty clears the due date. */
  due_at?: string | null;
  /** Replaces the result note; null or empty clears it and its kind. Shared
   *  projects do not keep notes yet, so their saves ignore both. */
  note?: string | null;
  /** Defaults to `result`; only valid together with a nonempty note. */
  note_kind?: TaskNoteKind;
  /** Host-only: the app's own editor sets `user`; models and the host omit it. */
  status_actor?: 'user';
  /** Host-only: the conversation of the tool call making this change. */
  change_cid?: string;
  /** Execution conversation, replaced only by a successful host dispatch.
   *  Never exposed as a model or renderer input field. Ordinary edits omit it. */
  origin_cid?: string;
}

/** Dependency edits from tools share one project graph. Keep its cycle check
 * and write together even when two calls edit different tasks. */
export async function updateTaskFromTool(
  uid: string, pid: string, tid: string, patch: UpdateTaskPatch, beforeWrite: () => void,
): ReturnType<typeof updateTask> {
  if (patch.depends_on === undefined) {
    beforeWrite();
    return updateTask(uid, pid, tid, patch, { beforeWrite });
  }
  return withTaskScopeLock(uid, pid, async () => {
    const deps = await validateDependencies(uid, pid, tid, patch.depends_on);
    if (deps.ok === false) return deps;
    beforeWrite();
    return updateTask(uid, pid, tid, { ...patch, depends_on: deps.ids }, { beforeWrite });
  });
}

export async function updateTask(
  uid: string, pid: string, tid: string, patch: UpdateTaskPatch,
  // Host-only optimistic guard: compare and write under the same task lock.
  options: { expectedStatus?: TaskStatus; expectedOwner?: TaskOwnerReference; expectedRun?: TaskRunExpectation; beforeWrite?: () => void;
    editorBase?: TaskEditorBase; attachmentEdit?: TodoAttachmentEdit } = {},
): Promise<{ ok: true; task: ProjectTask } | { ok: false; error: TaskError }> {
  if (!TASK_ID_RE.test(tid)) return { ok: false, error: 'task_not_found' };
  if (patch.depends_on !== undefined) {
    // Same sanitizing as createTask; tool input is validated by validateDependencies first.
    const ids = Array.isArray(patch.depends_on) ? patch.depends_on : [];
    patch = { ...patch, depends_on: [...new Set(ids.filter((id) => typeof id === 'string' && TASK_ID_RE.test(id)))] };
  }
  return withTaskUpdateLock(uid, pid, tid, async () => {
    if (!(await _scopeExists(uid, pid))) return { ok: false, error: 'project_not_found' };
    const cur = await _readTask(uid, pid, tid);
    if (!cur) return { ok: false, error: 'task_not_found' };
    if ((options.expectedStatus !== undefined && cur.status !== options.expectedStatus)
        || (options.expectedOwner !== undefined && !matchesTaskOwner(cur, options.expectedOwner))
        || (options.expectedRun && !await matchesTaskRunExpectation(cur, options.expectedRun))) {
      return { ok: false, error: 'status_conflict' };
    }

    const next: ProjectTask = { ...cur };
    if (patch.content !== undefined || patch.title !== undefined || patch.detail !== undefined) {
      let fields: TaskContentInput = patch;
      if (patch.content === undefined) {
        const raw = await readJson(_taskFile(uid, pid, tid));
        if (raw.content === undefined) {
          fields = {
            title: patch.title !== undefined ? patch.title : raw.title,
            detail: patch.detail !== undefined ? patch.detail : raw.detail,
          };
        } else if (patch.title === undefined || patch.detail === undefined) {
          // The old split cannot be recovered from canonical content safely.
          return { ok: false, error: 'content_required_for_update' };
        }
      }
      const contentError = validateTaskContent(fields);
      if (contentError) return { ok: false, error: contentError };
      next.content = taskContent(fields)!;
    }
    if (patch.status !== undefined) {
      if (!STATUSES.includes(patch.status)) return { ok: false, error: 'bad_status' };
      next.status = patch.status;
    }
    if (patch.owner_agent !== undefined || patch.owner_agent_id !== undefined) {
      const owner = await _resolveOwner(uid, pid, patch);
      if (owner === 'owner_not_bound') return { ok: false, error: 'owner_not_bound' };
      if (pid && !matchesTaskOwner(cur, owner) && !_isTaskOwnerEnabled(uid, owner)) {
        return { ok: false, error: 'agent_disabled' };
      }
      delete next.owner_agent; delete next.owner_agent_id;
      if (owner.owner_agent) next.owner_agent = owner.owner_agent;
      if (owner.owner_agent_id) next.owner_agent_id = owner.owner_agent_id;
    }
    if (typeof patch.origin_cid === 'string' && patch.origin_cid.trim()) {
      next.origin_cid = patch.origin_cid.trim();
    }
    if (patch.due_at !== undefined) {
      if (patch.due_at === null || patch.due_at === '') delete next.due_at;
      else if (!isDueDate(patch.due_at)) return { ok: false, error: 'due_invalid' };
      else next.due_at = patch.due_at;
    }
    if (patch.note !== undefined || patch.note_kind !== undefined) {
      if (patch.note !== undefined && patch.note !== null && typeof patch.note !== 'string') return { ok: false, error: 'note_invalid' };
      const note = typeof patch.note === 'string' ? patch.note.trim() : '';
      if (!note) {
        // An empty note clears both fields; a kind alone describes nothing.
        if (patch.note === undefined) return { ok: false, error: 'note_invalid' };
        delete next.note; delete next.note_kind;
      } else {
        if (!isTaskNoteWithinLimit(note)) return { ok: false, error: 'note_too_long' };
        const kind = patch.note_kind ?? 'result';
        if (!TASK_NOTE_KINDS.includes(kind)) return { ok: false, error: 'note_invalid' };
        next.note = note;
        next.note_kind = kind;
      }
    }
    if (patch.depends_on !== undefined) {
      if (patch.depends_on.length) next.depends_on = patch.depends_on;
      else delete next.depends_on;
    }
    if (options.attachmentEdit || patch.attachment_order !== undefined) {
      const names = options.attachmentEdit
        ? editedAttachmentNames(cur.attachments || [], patch.attachment_order, options.attachmentEdit)
        : orderTaskAttachments(cur.attachments || [], patch.attachment_order);
      if (names.length) next.attachments = names; else delete next.attachments;
    }
    if (options.editorBase) checkTaskEditorBase(options.editorBase, cur, next);
    // Validate the whole patch under the task lock before treating it as a
    // no-op. Reapplying state must not rewrite timestamps or trigger sync.
    if (!options.attachmentEdit && isDeepStrictEqual(next, cur)) return { ok: true, task: cur };
    const updatedAt = nextRecordRevision(cur.updated_at, cur.definition_updated_at, cur.status_changed_at, cur.done_at);
    next.definition_updated_at = !options.attachmentEdit && isDeepStrictEqual(recordDefinition(cur, 'todo'), recordDefinition(next, 'todo'))
      ? cur.definition_updated_at ?? cur.updated_at : updatedAt;
    if (next.status !== cur.status) {
      if (next.status === 'done') next.done_at = updatedAt;
      else delete next.done_at;
      next.status_changed_at = updatedAt;
      if (patch.status_actor === 'user') next.status_changed_by = 'user';
      else delete next.status_changed_by;
    }
    if (next.status !== cur.status || next.note !== cur.note || next.note_kind !== cur.note_kind) {
      if (typeof patch.change_cid === 'string' && patch.change_cid) next.last_change_cid = patch.change_cid;
      else delete next.last_change_cid;
    }
    next.updated_at = updatedAt;
    const write = () => {
      options.beforeWrite?.();
      return _writeTask(uid, pid, next);
    };
    if (options.attachmentEdit) await commitTodoAttachmentEdit(uid, pid, tid, options.attachmentEdit, write);
    else await write();
    const status = todoActivityNotificationStatus(next, cur);
    if (status) emitActivityNotification({ user_id: uid, status });
    log.info('updated', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), status: next.status });
    return { ok: true, task: next };
  });
}

/** Record the execution conversation after admission. A failed backlink
 *  cannot roll back an accepted run. Ordinary saves and edits never call this. */
export async function recordTaskExecution(uid: string, pid: string, tid: string, cid: string): Promise<void> {
  try {
    if (!TASK_ID_RE.test(tid) || !cid.trim()) {
      log.error('task execution association rejected');
      return;
    }
    const linked = await updateTask(uid, pid, tid, { origin_cid: cid });
    if (!linked.ok) log.error('task execution association rejected');
  } catch {
    log.error('task execution association failed');
  }
}

/** Shortcut: mark done. */
export async function completeTask(
  uid: string, pid: string, tid: string, actor?: 'user',
): Promise<{ ok: true; task: ProjectTask } | { ok: false; error: TaskError }> {
  return updateTask(uid, pid, tid, { status: 'done', ...(actor ? { status_actor: actor } : {}) });
}

/** Human review decision on a task that is awaiting review. `approved` → done,
 *  `changes_requested` → progress. Rejects with `not_in_review` when the task
 *  is not currently `review`. The decider is always the user (single-user
 *  app), so no reviewer/note fields are stored — change-request feedback travels
 *  through the project conversation, Orkas's native feedback channel. */
export async function decideReview(
  uid: string, pid: string, tid: string, decision: 'approved' | 'changes_requested',
): Promise<{ ok: true; task: ProjectTask } | { ok: false; error: TaskError | 'not_in_review' }> {
  if (!(await _scopeExists(uid, pid))) return { ok: false, error: 'project_not_found' };
  const result = await updateTask(uid, pid, tid,
    { status: decision === 'approved' ? 'done' : 'progress', status_actor: 'user' },
    { expectedStatus: 'review' });
  return result.ok === false && result.error === 'status_conflict'
    ? { ok: false, error: 'not_in_review' }
    : result;
}

export async function deleteTask(
  uid: string, pid: string, tid: string,
  options: { expectedTask?: TaskDeleteExpectation; beforeWrite?: () => void } = {},
): Promise<{ ok: true } | { ok: false; error: TaskError }> {
  if (!TASK_ID_RE.test(tid)) return { ok: false, error: 'task_not_found' };
  return withTaskUpdateLock(uid, pid, tid, async () => {
    if (options.expectedTask !== undefined) {
      const project = pid ? await projects.getProject(uid, pid) : null;
      if (getActiveUserId() !== uid || (pid && !project)
          || !matchesTaskDeleteExpectation(await _readTask(uid, pid, tid), options.expectedTask)
          || getActiveUserId() !== uid) return { ok: false, error: 'task_changed' };
    }
    const f = _taskFile(uid, pid, tid);
    if (!fs.existsSync(f)) return { ok: false, error: 'task_not_found' };
    options.beforeWrite?.();
    try { await fsp.unlink(f); }
    catch (err) {
      log.warn('delete task', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), error: logErrorSummary(err) });
      return { ok: false, error: 'delete_failed' };
    }
    // Drop the task's attachments too so its files don't linger in the scope.
    try { fs.rmSync(_taskAttachmentsDir(uid, pid, tid), { recursive: true, force: true }); }
    catch (err) { log.warn('delete task attachments', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), error: logErrorSummary(err) }); }

    _notifyTasksChanged(uid, pid);
    log.info('deleted', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid) });
    return { ok: true };
  });
}

// ── Attachments ─────────────────────────────────────────────────────────────
// Files a task carries into the conversation it starts (manual Run / the driver),
// A saved task owns its attachment list. On a receiving device the JSON and
// file bytes can arrive separately. Only draft creation adopts a directory
// inventory because an unsaved task has no attachment list yet.

// Reject anything that would blow up local disk on a single write. Per-kind caps
// are re-checked by the composer's manifest builder when the files are read back
// at LLM turn time, so this is only a coarse abuse guard.
export const TASK_ATTACHMENT_MAX_BYTES = 200 * 1024 * 1024;

function _scanAttachmentsDir(uid: string, pid: string, tid: string): string[] {
  if (!TASK_ID_RE.test(tid)) return [];
  const dir = _taskAttachmentsDir(uid, pid, tid);
  let names: string[];
  try { names = fs.readdirSync(dir); }
  catch { return []; }
  const out: string[] = [];
  for (const n of names) {
    const safe = _sanitiseAttachmentName(n);
    if (!safe) continue;
    try { if (!fs.statSync(path.join(dir, safe)).isFile()) continue; }
    catch { continue; }
    out.push(safe);
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

// Apply only the explicit file edit under the task update lock.
async function _updateAttachmentList(uid: string, pid: string, tid: string, name: string, add: boolean): Promise<void> {
  const cur = await _readTask(uid, pid, tid);
  if (!cur) return;
  const names = new Set(cur.attachments);
  if (add) names.add(name); else names.delete(name);
  if (names.size) cur.attachments = [...names]; else delete cur.attachments;
  cur.updated_at = nextRecordRevision(cur.updated_at, cur.definition_updated_at, cur.status_changed_at);
  cur.definition_updated_at = cur.updated_at;
  await _writeTask(uid, pid, cur);
}

/** List a task's attachment filenames (directory scan). */
export async function listTaskAttachments(uid: string, pid: string, tid: string): Promise<string[]> {
  if (!(await _scopeExists(uid, pid))) return [];
  return orderTaskAttachments(_scanAttachmentsDir(uid, pid, tid), (await _readTask(uid, pid, tid))?.attachments);
}

/** Resolve an existing local file for preview, including unsaved task drafts.
 * No copy/download is needed; reject redirects outside its exact account scope. */
export async function resolveTaskAttachmentPath(uid: string, pid: string, tid: string, name: string, draftId?: string): Promise<string | null> {
  if (!TASK_ID_RE.test(tid) || !name || _sanitiseAttachmentName(name) !== name || !(await _scopeExists(uid, pid))) return null;
  const dir = draftId === undefined ? _taskAttachmentsDir(uid, pid, tid)
    : taskAttachmentEditDir(uid, pid, tid, validateTodoAttachmentDraftId(draftId));
  const file = path.join(dir, name);
  try {
    const root = draftId === undefined ? userCloudRoot(uid) : userLocalRoot(uid);
    const expected = path.join(await fsp.realpath(root), path.relative(root, file));
    if (await fsp.realpath(file) !== expected || !(await fsp.lstat(file)).isFile()) return null;
    return file;
  } catch { return null; }
}

/** Stage one attachment under the task (draft-safe: the task JSON need not exist
 *  yet). Validates the name + type against the composer's whitelist. */
export async function uploadTaskAttachment(
  uid: string, pid: string, tid: string, name: string, buf: Buffer,
  options: { overwrite?: boolean; requireTask?: boolean; beforeWrite?: () => void } = {},
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  if (!TASK_ID_RE.test(tid)) return { ok: false, error: 'invalid_task_id' };
  return withTaskUpdateLock(uid, pid, tid, async () => {
    // A saved-task copy must not become a draft upload after a concurrent
    // deletion. Keep existence, bytes and metadata in the deletion's lock.
    if (options.requireTask && !await getTask(uid, pid, tid)) return { ok: false as const, error: 'task_not_found' };
    return _uploadTaskAttachment(uid, pid, tid, name, buf, options);
  });
}

/** Files selected while editing a saved task stay outside the task and sync. */
export async function stageTaskAttachment(uid: string, pid: string, tid: string, draftId: string, name: string, buf: Buffer) {
  validateTodoAttachmentDraftId(draftId);
  if (!TASK_ID_RE.test(tid)) throw new Error('invalid taskId');
  return withTaskUpdateLock(uid, pid, tid, async () => {
    if (!await getTask(uid, pid, tid)) throw new Error('task_not_found');
    const safe = _sanitiseAttachmentName(name);
    if (!safe) throw new Error('invalid_name');
    if (!_attachmentExtOk(safe)) throw new Error('unsupported_type');
    if (!Buffer.isBuffer(buf) || buf.length > TASK_ATTACHMENT_MAX_BYTES) throw new Error('too_large');
    const dir = taskAttachmentEditDir(uid, pid, tid, draftId);
    requireTaskAttachmentDirectory(dir, userLocalRoot(uid));
    await writeBytesAtomic(path.join(dir, safe), buf);
    return { name: safe };
  });
}

async function _uploadTaskAttachment(
  uid: string, pid: string, tid: string, name: string, buf: Buffer,
  options: { overwrite?: boolean; beforeWrite?: () => void },
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  if (!(await _scopeExists(uid, pid))) return { ok: false, error: 'project_not_found' };
  const safe = _sanitiseAttachmentName(name);
  if (!safe) return { ok: false, error: 'invalid_name' };
  if (!_attachmentExtOk(safe)) return { ok: false, error: 'unsupported_type' };
  if (!Buffer.isBuffer(buf) || buf.length > TASK_ATTACHMENT_MAX_BYTES) return { ok: false, error: 'too_large' };
  options.beforeWrite?.();
  const dir = _taskAttachmentsDir(uid, pid, tid);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (options.overwrite === false) {
      const temp = path.join(dir, `.pending-${crypto.randomBytes(16).toString('hex')}`);
      try {
        await fsp.writeFile(temp, buf, { flag: 'wx' });
        await fsp.link(temp, path.join(dir, safe));
      } finally { await fsp.rm(temp, { force: true }); }
    } else fs.writeFileSync(path.join(dir, safe), buf);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return { ok: false, error: 'attachment_already_exists' };
    log.warn('attachment upload', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), attachment: logPathRef(safe), error: logErrorSummary(err) });
    return { ok: false, error: 'write_failed' };
  }
  await _updateAttachmentList(uid, pid, tid, safe, true);
  log.info('attachment uploaded', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), attachment: logPathRef(safe), bytes: buf.length });
  return { ok: true, name: safe };
}

/** Remove one attachment from a task (or its draft dir). */
export async function deleteTaskAttachment(
  uid: string, pid: string, tid: string, name: string,
): Promise<{ ok: boolean }> {
  if (!TASK_ID_RE.test(tid)) return { ok: false };
  return withTaskUpdateLock(uid, pid, tid, () => _deleteTaskAttachment(uid, pid, tid, name));
}

async function _deleteTaskAttachment(
  uid: string, pid: string, tid: string, name: string,
): Promise<{ ok: boolean }> {
  const safe = _sanitiseAttachmentName(name);
  if (!safe) return { ok: false };
  const target = path.join(_taskAttachmentsDir(uid, pid, tid), safe);
  try { if (fs.existsSync(target)) fs.unlinkSync(target); }
  catch (err) {
    log.warn('attachment delete', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), attachment: logPathRef(safe), error: logErrorSummary(err) });
    return { ok: false };
  }
  await _updateAttachmentList(uid, pid, tid, safe, false);
  return { ok: true };
}

/** Discard the editor's draft. The legacy create draft must still be unclaimed. */
export async function discardTaskAttachmentDraft(uid: string, pid: string, tid: string, draftId?: string): Promise<{ ok: boolean }> {
  if (!TASK_ID_RE.test(tid)) return { ok: false };
  if (draftId !== undefined) {
    const dir = taskAttachmentEditDir(uid, pid, tid, validateTodoAttachmentDraftId(draftId));
    return withTaskUpdateLock(uid, pid, tid, async () => {
      requireTaskAttachmentDirectory(dir, userLocalRoot(uid));
      // Leave a failed rollback's backups intact for recovery.
      const files = await fsp.readdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      if (files.some(name => name.startsWith('.save-'))) return { ok: false };
      await fsp.rm(dir, { recursive: true, force: true });
      return { ok: true };
    });
  }
  return withTaskUpdateLock(uid, pid, tid, async () => {
    if (fs.existsSync(_taskFile(uid, pid, tid))) return { ok: false };
    try { fs.rmSync(_taskAttachmentsDir(uid, pid, tid), { recursive: true, force: true }); }
    catch (err) { log.warn('attachment draft discard', { user: maskId(uid), scope: _scopeLog(pid), tid: maskId(tid), error: logErrorSummary(err) }); return { ok: false }; }
  
    return { ok: true };
  });
}
