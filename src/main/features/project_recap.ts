/** Read-only project status for the Commander and the desktop recap query.
 * Current blockers, reviews, and run exceptions come from their source records.
 * Completed and newly added work uses a recent time window.
 */
import { localIsoAt } from '../storage';
import * as projectTasks from './project_tasks';
import { createLogger } from '../logger';
import { logErrorSummary, maskId } from '../util/log-redact';

const log = createLogger('project-recap');

const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Items listed per group and in all; counts stay exact. */
export const RECAP_GROUP_ITEMS = 3;
export const RECAP_TOTAL_ITEMS = 8;
const TITLE_CHARS = 40;
const NOTE_CHARS = 60;
/** Only confirmed failure or interruption is actionable in the recap and
 *  open-work summaries. An elapsed duration cannot establish either. */
export function automationRunIssue(status: import('./auto_tasks').AutoRunStatus): 'automation_failed' | 'automation_unfinished' | undefined {
  if (status === 'failed') return 'automation_failed';
  if (status === 'stopped') return 'automation_unfinished';
  return undefined;
}

/** Lines in priority order; the first two share the "stuck" group's budget. */
export type RecapLine = 'stuck' | 'started' | 'review' | 'done' | 'automation_failed' | 'automation_unfinished' | 'added';
const LINE_ORDER: readonly RecapLine[] = ['stuck', 'started', 'review', 'done', 'automation_failed', 'automation_unfinished', 'added'];
const LINE_GROUP: Record<RecapLine, string> = {
  stuck: 'stuck', started: 'stuck', review: 'review', done: 'done',
  automation_failed: 'automation', automation_unfinished: 'automation', added: 'added',
};

export interface RecapItem {
  kind: 'task' | 'automation';
  id: string;
  /** First line of the content or the automation title, unbounded here. */
  text: string;
  /** Result note to show with it, when there is one for this line. */
  note?: string;
  /** When the change happened: local ISO for to-dos, the run's own stamp for automations. */
  at: string;
  /** The conversation to open for it, when there is one. */
  cid?: string;
}

export interface ProjectRecap {
  /** Start of the recent-work window, or the caller's explicit cutoff. */
  since: string;
  /** Only fully elapsed seconds are included in this snapshot. */
  computed_at: string;
  /** A change in the current second waits for the next digest. */
  settling: boolean;
  /** Every item per line, newest first; `listed` says which ones are shown. */
  lines: Record<RecapLine, RecapItem[]>;
  /** The items within the per-group and total bounds, in priority order. */
  listed: Array<{ line: RecapLine; items: RecapItem[] }>;
  total: number;
}

function ms(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : NaN;
}

/** When the to-do's current status began. Records from before status times
 *  fall back to the closest stamp they have. */
function statusTime(task: projectTasks.ProjectTask): string {
  return task.status_changed_at || (task.status === 'done' ? task.done_at : undefined) || task.updated_at || task.created_at;
}

function newestFirst(items: RecapItem[]): RecapItem[] {
  return items.sort((a, b) => (ms(b.at) || 0) - (ms(a.at) || 0) || a.id.localeCompare(b.id));
}

export interface RecapCounts { stuck: number; review: number; done: number; automation: number; added: number }

export function recapCounts(recap: ProjectRecap): RecapCounts {
  const count = (...lines: RecapLine[]) => lines.reduce((sum, line) => sum + recap.lines[line].length, 0);
  return {
    stuck: count('stuck', 'started'),
    review: count('review'),
    done: count('done'),
    automation: count('automation_failed', 'automation_unfinished'),
    added: count('added'),
  };
}

export interface RecapOptions {
  /** The conversation the user is in: its own changes are already in front of them. */
  excludeCid?: string;
  /** Computation time; defaults to now. */
  now?: number;
  /** Lists the caller already read for this turn, so they are not read twice. */
  tasks?: projectTasks.ProjectTask[];
  automations?: import('./auto_tasks').AutoTask[];
  /** Optional lower bound for an explicitly requested time range. */
  since?: string;
  /** Whether a conversation still has a turn in flight; defaults to the conversation runtime. */
  isRunning?: (cid: string) => boolean;
}

/** Whether a conversation still has a turn in flight. In-memory only. */
function conversationRunning(uid: string, cid: string): boolean {
  try {
    // Lazy: the bus pulls in the whole conversation runtime.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const bus = require('./group_chat/bus') as typeof import('./group_chat/bus');
    return !bus.isQuiescent(uid, cid);
  } catch {
    return false;
  }
}

export async function computeProjectRecap(uid: string, pid: string, opts: RecapOptions): Promise<ProjectRecap> {
  const now = opts.now ?? Date.now();
  const second = (at: number) => Math.floor(at / 1000) * 1000;
  const coveredMs = second(now);
  const cutoff = ms(opts.since);
  const hasExplicitCutoff = Number.isFinite(cutoff);
  const sinceMs = hasExplicitCutoff ? Math.min(cutoff, coveredMs) : second(now - DEFAULT_WINDOW_MS);
  let settling = false;
  const include = (value: string | undefined, recentOnly = false): boolean => {
    const at = ms(value);
    if (!Number.isFinite(at) || ((hasExplicitCutoff || recentOnly) && at < sinceMs)) return false;
    if (at < coveredMs) return true;
    // Monotonic task revisions can be ahead of the wall clock within this second.
    if (second(at) === coveredMs) settling = true;
    return false;
  };
  const lines = Object.fromEntries(LINE_ORDER.map((line) => [line, [] as RecapItem[]])) as Record<RecapLine, RecapItem[]>;

  let tasks = opts.tasks;
  if (!tasks) {
    try { tasks = await projectTasks.listTasks(uid, pid); }
    catch (error) {
      log.warn('backlog unavailable for recap', { pid: maskId(pid), error: logErrorSummary(error) });
      tasks = [];
    }
  }
  for (const task of tasks) {
    // Its last change happened where the user is now: it runs there, or a tool
    // call there created it or set its status or note.
    if (opts.excludeCid && (task.origin_cid === opts.excludeCid || task.last_change_cid === opts.excludeCid)) continue;
    const item = (at: string, note?: string): RecapItem => ({
      kind: 'task', id: task.id, text: task.content, at,
      ...(note ? { note } : {}), ...(task.origin_cid ? { cid: task.origin_cid } : {}),
    });
    const resultNote = task.note && task.note_kind !== 'blocker' ? task.note : undefined;
    const open = task.status === 'todo' || task.status === 'progress';
    if (open && task.note && task.note_kind === 'blocker') {
      if (include(task.updated_at)) lines.stuck.push(item(task.updated_at, task.note));
      continue;
    }
    if (task.status_changed_by === 'user') continue;
    const changedAt = statusTime(task);
    if (task.status === 'progress') {
      // Still in hand while the conversation it is linked to runs, or the one that last
      // set its status: work picked up again elsewhere keeps its first link.
      const inHand = (cid?: string) => !!cid && (opts.isRunning ? opts.isRunning(cid) : conversationRunning(uid, cid));
      if (!task.note && task.origin_cid && include(changedAt) && !inHand(task.origin_cid) && !inHand(task.last_change_cid)) {
        lines.started.push(item(changedAt));
      }
      continue;
    }
    if (task.status === 'review') {
      if (include(changedAt)) lines.review.push(item(changedAt, resultNote));
      continue;
    }
    if (task.status === 'done') {
      if (include(changedAt, true)) lines.done.push(item(changedAt, resultNote));
      continue;
    }
    if (task.created_by !== 'user' && include(task.created_at, true)) lines.added.push(item(task.created_at));
  }

  try {
    const automations = opts.automations ?? await (await import('./auto_tasks')).listTasks(uid, { projectId: pid });
    for (const task of automations) {
      const run = task.last_run;
      if (!run || (opts.excludeCid && run.cid === opts.excludeCid) || !include(run.started_at)) continue;
      const item: RecapItem = { kind: 'automation', id: task.id, text: task.title || task.content, at: run.started_at, cid: run.cid };
      const issue = automationRunIssue(run.status);
      if (issue) lines[issue].push(item);
    }
  } catch (error) {
    log.warn('automations unavailable for recap', { pid: maskId(pid), error: logErrorSummary(error) });
  }

  for (const line of LINE_ORDER) newestFirst(lines[line]);
  const listed: ProjectRecap['listed'] = [];
  const usedByGroup = new Map<string, number>();
  let used = 0;
  for (const line of LINE_ORDER) {
    const group = LINE_GROUP[line];
    const room = Math.min(RECAP_GROUP_ITEMS - (usedByGroup.get(group) || 0), RECAP_TOTAL_ITEMS - used);
    const items = lines[line].slice(0, Math.max(0, room));
    usedByGroup.set(group, (usedByGroup.get(group) || 0) + items.length);
    used += items.length;
    if (lines[line].length) listed.push({ line, items });
  }
  return {
    since: localIsoAt(sinceMs),
    computed_at: localIsoAt(coveredMs),
    settling,
    lines,
    listed,
    total: LINE_ORDER.reduce((sum, line) => sum + lines[line].length, 0),
  };
}

// ── Model-facing lines (appendix A.1) ───────────────────────────────────────

/** One bounded line of untrusted text: first non-empty line, flattened, cut. */
function bounded(text: string | undefined, max: number, firstLine: boolean): string {
  const source = String(text || '');
  const picked = firstLine ? source.split(/\r?\n/).map((part) => part.trim()).find(Boolean) || '' : source;
  // eslint-disable-next-line no-control-regex
  const flat = picked.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').replace(/"/g, "'").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : flat;
}

function ago(at: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - ms(at)) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

const LINE_LABEL: Record<RecapLine, string> = {
  stuck: 'Stuck',
  started: 'Started but not finished',
  review: "Awaiting the user's review",
  done: 'Done',
  automation_failed: 'Automation failed on its last run',
  automation_unfinished: 'Automation did not finish its last run',
  added: 'Added',
};

function renderItem(line: RecapLine, item: RecapItem, now: number): string {
  if (line === 'added') return item.id;
  const title = bounded(item.text, TITLE_CHARS, true);
  const label = title ? `${item.id} "${title}"` : item.id;
  const note = item.note ? `, note: "${bounded(item.note, NOTE_CHARS, false)}"` : '';
  switch (line) {
    case 'started': return `${label} (its run ended without an update)`;
    case 'review': return `${label} (${ago(item.at, now)})${note}`;
    case 'automation_failed':
    case 'automation_unfinished': return `${label} (run started ${item.at.slice(0, 16).replace('T', ' ')}Z)`;
    default: return `${label}${note}`;
  }
}

/** The bounded facts for the current project updates block. */
export function formatRecapLines(recap: ProjectRecap): string {
  const now = ms(recap.computed_at);
  return recap.listed.map(({ line, items }) => {
    const count = `- ${LINE_LABEL[line]} (${recap.lines[line].length})`;
    return items.length ? `${count}: ${items.map((item) => renderItem(line, item, now)).join('; ')}` : count;
  }).join('\n');
}
