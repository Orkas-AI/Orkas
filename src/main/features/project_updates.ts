import { appConversationOwner, userAutomationUpdateTerminalsFile, userUpdateTerminalsFile } from '../paths';
import { readJson, readJsonlPage, safeId, writeJson } from '../storage';
import { fileEditLock } from '../util/locks';
import { sanitizeLogTextForUpload } from '../util/log-sanitize';
import { redactPaths } from '../util/redact';
import { createLogger } from '../logger';
import { FileSnapshotCache, mapFileSnapshots } from '../util/file-snapshot';
import { conversationMessageReadFile } from '../util/project-layout';
import type { LiveCliQuestion } from '../util/cli-question-updates';
import * as chats from './chats';
import * as projects from './projects';
import { listTasksForUpdates, taskReadNote } from './project_tasks';
import { COMPLETED_TODO_VISIBLE_MS } from './project_task_record';
import { listAutomationRunsForUpdates, type AutoTaskRun, type LaunchFailureReason } from './auto_tasks';
import type { TaskTerminalEvent, TaskTerminalStatus } from './group_chat/bus';
import { listBlockedTasksForUpdates, listTasks } from './group_chat/task_board';
import { listLiveCliAsyncQuestions } from './group_chat/cli_async_input';
import { listLiveCliInputRequests } from './local_agents/cli_user_input';
import { activityFailureFor, taskUpdateFailureReason, type TaskUpdateFailureReason } from './task_update_failure';

type UpdateType = 'todo' | 'task' | 'automation' | 'connector';
type UpdateStatus = 'todo' | 'in_progress' | 'review' | 'blocked' | 'waiting_input' | 'failed' | 'stopped'
  | 'completed' | 'attention' | 'progress';
type UpdatePriority = -2 | -1 | 0 | 1;
export type UpdateGroup = 'attention' | 'recent';
export const UPDATE_PREVIEW_SIZE = 5;
const UPDATE_PAGE_SIZE = 15;
export type UpdatePage = { group: UpdateGroup; after: { at: number; key: string; priority?: UpdatePriority } };
interface Terminal {
  cid: string;
  automationId?: string;
  at: number;
  startedAt?: number;
  status: TaskTerminalStatus;
  failureCode?: string;
  failureNote?: string;
}
interface Update {
  id: string;
  launchFailure?: LaunchFailureReason;
  kind: UpdateType;
  status: UpdateStatus;
  projectId: string;
  projectName: string;
  title: string;
  note?: string;
  messageId?: string;
  queueTaskId?: string;
  connector?: string;
  connectorName?: string;
  failureReason?: TaskUpdateFailureReason;
  at: number;
}

interface RankedUpdate extends Update {
  priority: UpdatePriority;
}

const log = createLogger('project-updates');
let lastIncompleteWarning = 0;

const TERMINAL_LIMIT = 200;
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'waiting_input', 'failed', 'stopped', 'cancelled']);

function parseTerminals(data: unknown): Terminal[] {
  return Array.isArray(data) ? data.filter((row): row is Terminal =>
    safeId(row?.cid) && !appConversationOwner(row.cid) && Number.isFinite(row.at) && TERMINAL_STATUSES.has(row.status)
    && (row.automationId === undefined || safeId(row.automationId))) : [];
}

async function readTerminals(file: string): Promise<{ history: Terminal[]; waits: Terminal[] }> {
  let data: unknown;
  try { data = await readJson(file, { strict: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { history: [], waits: [] };
    throw error;
  }
  if (Array.isArray(data)) {
    const legacy = parseTerminals(data);
    return { history: legacy.filter(row => row.status !== 'waiting_input').slice(0, TERMINAL_LIMIT),
      waits: legacy.filter(row => row.status === 'waiting_input') };
  }
  const stored = data as { history?: unknown; waits?: unknown } | null;
  return { history: parseTerminals(stored?.history).slice(0, TERMINAL_LIMIT), waits: parseTerminals(stored?.waits) };
}

/** Only the latest run of each task is relevant. Cancellation also supersedes
 * a prior wait. Persist the small receipt before notifying the desktop lists. */
export async function recordUpdateTerminal(event: TaskTerminalEvent): Promise<boolean> {
  const { user_id: uid, conversation_id: cid, finished_at_ms: at, started_at_ms: startedAt, status } = event;
  if (event.kind === 'automation') return false;
  return saveTerminal(userUpdateTerminalsFile(uid), { cid, at, startedAt, status,
    failureCode: event.failure?.error_code, failureNote: activityFailureFor(event)?.note });
}

export async function recordAutomationUpdateTerminal(uid: string, automationId: string, run: AutoTaskRun, failureNote?: string): Promise<void> {
  const { cid, status, started_at, ended_at, failure_code } = run;
  if (status === 'running' || status === 'unknown' || !ended_at) return;
  await saveTerminal(userAutomationUpdateTerminalsFile(uid), { cid, automationId, at: Date.parse(ended_at), startedAt: Date.parse(started_at),
    status, failureCode: failure_code, failureNote });
}

async function saveTerminal(file: string, input: Terminal): Promise<boolean> {
  const { cid, automationId, at, startedAt, status, failureCode } = input;
  if (!safeId(cid) || appConversationOwner(cid) || !Number.isFinite(at) || !TERMINAL_STATUSES.has(status)) return false;
  const sameTask = (row: Terminal) => automationId ? row.automationId === automationId : row.cid === cid;
  const note = status === 'failed' && input.failureNote
    ? redactPaths(sanitizeLogTextForUpload(input.failureNote)).replace(/\s+/g, ' ').trim() : '';
  const terminal = { cid, at, startedAt, status, ...(automationId ? { automationId } : {}),
    ...(status === 'failed' && taskUpdateFailureReason(failureCode) ? { failureCode } : {}) };
  return fileEditLock(file).runExclusive(async () => {
    const { history, waits } = await readTerminals(file);
    if (history.some(row => sameTask(row) && row.at >= at) || waits.some(row => sameTask(row) && row.at >= at)) return false;
    const rest = history.filter(row => !sameTask(row));
    // Only bounded history needs display text. Closed waits are replay guards.
    if (status !== 'waiting_input') rest.push(note
      ? { ...terminal, failureNote: note.length > 180 ? note.slice(0, 179) + '…' : note } : terminal);
    rest.sort((a, b) => b.at - a.at);
    const active = waits.filter(row => !sameTask(row));
    // Keep the last version of a wait even after it closes to reject delayed replays.
    if (status === 'waiting_input' || active.length < waits.length) active.push(terminal);
    await writeJson(file, { history: rest.slice(0, TERMINAL_LIMIT), waits: active });
    return true;
  });
}

function line(value: string | undefined, limit: number): string {
  return String(value || '').split('\n', 1)[0].trim().slice(0, limit);
}

function groupFor(row: Update): UpdateGroup {
  return row.status === 'completed' || row.status === 'progress' ? 'recent' : 'attention';
}

function updateRowKey(row: Update): string {
  return JSON.stringify([row.kind, row.projectId, row.queueTaskId ? row.id + ':' + row.queueTaskId : row.id]);
}

type UpdateOrder = Pick<RankedUpdate, 'priority' | 'at'>;

function compareUpdateOrder(a: UpdateOrder, b: UpdateOrder): number {
  return b.priority - a.priority || b.at - a.at;
}

function isPendingUserForm(message: chats.MessageRecord): boolean {
  return !message.deleted_at && message.form?.submitted === false && Array.isArray(message.to) && message.to.includes('user');
}

async function currentQuestion(
  uid: string, cid: string, projectId: string | null, history: chats.MessageRecord[], startedAt: number, endedAt: number,
): Promise<chats.MessageRecord | undefined> {
  for (const message of [...history].reverse()) {
    if (!isPendingUserForm(message)) continue;
    const at = Date.parse(message.ts);
    if (at >= startedAt && at <= endedAt) return message;
    // Messages are stored to the second. At the boundary, the original
    // request's receipt can distinguish two runs within the same second.
    const sourceId = message.source_message_id;
    if (!sourceId || at !== Math.floor(startedAt / 1000) * 1000) continue;
    let source = history.find(row => row.id === sourceId);
    if (!source) {
      const page = await chats.getMessagesPageAtMessageId(uid, cid, sourceId, 1, projectId);
      source = page?.history.find(row => row.id === sourceId);
    }
    if (source?.from === 'user' && typeof source.received_at_ms === 'number' &&
        source.received_at_ms >= startedAt && source.received_at_ms <= endedAt) return message;
  }
}

type FormAnchor = { messageId?: string; note?: string };
function formAnchor(message: chats.MessageRecord): FormAnchor {
  return { ...(safeId(message.id) ? { messageId: message.id } : {}), note: line(message.text, 180) };
}

const olderFormAnchors = new FileSnapshotCache<{ key: string; anchor?: FormAnchor; submitted: boolean }>(() => 640);

/** Resolve exact parked forms by id, using bounded-size reverse reads and
 * retaining only the small anchor while the message file is unchanged. */
async function parkedFormAnchor(uid: string, cid: string, pid: string | null, forms: string[]) {
  const file = conversationMessageReadFile(uid, cid, pid);
  const key = JSON.stringify(forms);
  const lookup = async () => {
    const remaining = new Set(forms);
    let before: number | null = null;
    do {
      const page = await readJsonlPage<chats.MessageRecord>(file, 64, before);
      for (const message of page.records.reverse()) {
        if (!message.form || !Array.isArray(message.to) || !message.to.includes('user')
            || !remaining.delete(message.form.form_id)) continue;
        if (isPendingUserForm(message)) {
          return { key, anchor: formAnchor(message), submitted: false };
        }
      }
      before = page.nextCursor;
    } while (remaining.size && before !== null);
    return { key, submitted: remaining.size === 0 };
  };
  const found = await olderFormAnchors.read(file, lookup);
  return found?.key === key ? found : lookup();
}

export async function listProjectUpdates(
  uid: string, projectId: string | undefined, limits: Record<UpdateGroup, number>,
  unreadAtByCid: ReadonlyMap<string, number> = new Map(), page?: UpdatePage,
) {
  const completedTodoCutoff = Date.now() - COMPLETED_TODO_VISIBLE_MS;
  // A source can be unavailable without invalidating the other independent
  // observations. The project catalog remains required for visibility checks.
  const failedSources = new Set<string>();
  const readSource = async <T>(source: string, read: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await read(); }
    catch { failedSources.add(source); return fallback; }
  };
  const projectNames = projects.listProjectNameRows(uid);
  const activity = () => import('./connector_activity').then(async feature => {
    const cards = await feature.listActivityCards(uid);
    return cards.map(card => ({ card, connectorName: feature.activityConnectorName(card.source.id) }));
  });
  const [catalog, todos, automations, terminals, automationTerminals, cards, blocked] = await Promise.all([
    projectNames,
    readSource('todos', async () => listTasksForUpdates(uid, projectId, await projectNames, () => { failedSources.add('todos'); }), []),
    readSource('automations', () => listAutomationRunsForUpdates(uid, projectId), []),
    readSource('task_results', () => readTerminals(userUpdateTerminalsFile(uid)), { history: [], waits: [] }),
    readSource('automation_results', () => readTerminals(userAutomationUpdateTerminalsFile(uid)), { history: [], waits: [] }),
    readSource('connectors', activity, []),
    readSource('blocked_tasks', () => listBlockedTasksForUpdates(uid), []),
  ]);
  const names = new Map(catalog.map(project => [project.project_id, project.name]));
  const visible = (pid: string) => (!pid || names.has(pid)) && (projectId === undefined || pid === projectId);
  const rows: RankedUpdate[] = [];
  const append = (row: Update) => {
    if (!visible(row.projectId)) return;
    if (!Number.isFinite(row.at)) return;
    const priority = row.status === 'waiting_input' || row.status === 'review' ? 1
      : row.status === 'in_progress' ? -1 : row.status === 'todo' ? -2 : 0;
    rows.push({ ...row, priority });
  };

  for (const { card, connectorName } of cards) {
    const pid = card.projectId || '';
    append({ id: card.id, kind: 'connector', status: card.group === 'attention' ? 'attention' : 'progress',
      projectId: pid, projectName: names.get(pid) || '', connector: card.source.id, connectorName,
      title: card.title, at: card.at });
  }

  for (const todo of todos) {
    const { note, note_kind } = taskReadNote(todo);
    const blocker = (todo.status === 'todo' || todo.status === 'progress') && note_kind === 'blocker';
    const status = blocker ? 'blocked' : todo.status === 'progress' ? 'in_progress'
      : todo.status === 'done' ? 'completed' : todo.status;
    const at = Date.parse(status === 'todo' ? todo.created_at
      : blocker ? todo.updated_at : todo.status_changed_at || todo.done_at || todo.updated_at);
    if (status === 'completed' && at < completedTodoCutoff) continue;
    append({ id: todo.id, kind: 'todo', status, projectId: todo.project_id, projectName: todo.project_name,
      title: line(todo.content, 160), note: status === 'todo' ? undefined : line(note, 180), at,
    });
  }

  const localAutomations = new Map<string, Terminal>();
  for (const row of [...automationTerminals.history, ...automationTerminals.waits.filter(row => row.status === 'waiting_input')]) {
    if (row.automationId) localAutomations.set(row.automationId, row);
  }
  const runs = new Map<string, { status: string; at: number; startedAt: number; automation: boolean;
    local: boolean; title?: string; failureCode?: string; failureNote?: string }>();
  for (const auto of automations) {
    const run = auto.last_run;
    const pid = auto.project_id || '';
    if (!visible(pid)) continue;
    const launch = auto.launchFailures?.[0];
    if (launch && (!run || launch.atMs > Date.parse(run.started_at))) {
      append({ id: auto.id, kind: 'automation', status: 'failed', launchFailure: launch.reason,
        projectId: pid, projectName: names.get(pid) || '', title: line(auto.title, 160), at: launch.atMs });
      // Preserve any outstanding interaction with the actual conversation.
      if (run?.status === 'failed' || run?.status === 'stopped') continue;
    }
    if (!run || !safeId(run.cid)) continue;

    const at = Date.parse(run.ended_at || run.started_at);
    if (!Number.isFinite(at)) continue;
    const prev = runs.get(run.cid);
    if (prev && prev.at >= at) continue;
    const startedAt = Date.parse(run.started_at);
    const receipt = localAutomations.get(auto.id);
    const local = receipt?.cid === run.cid && receipt.startedAt === startedAt && receipt.at === at && receipt.status === run.status;
    runs.set(run.cid, { status: run.status, at, startedAt, automation: true, local,
      title: line(auto.title, 160), failureCode: run.failure_code, failureNote: local ? receipt.failureNote : undefined });
  }
  for (const { cid, at, startedAt, status, failureCode, failureNote } of [
    ...terminals.history, ...terminals.waits.filter(row => row.status === 'waiting_input'),
  ]) {
    if ((runs.get(cid)?.at ?? 0) >= at) continue;
    runs.set(cid, { status, at, startedAt: startedAt ?? at, automation: false, local: true, failureCode, failureNote });
  }
  const liveQuestions = new Map<string, LiveCliQuestion>();
  for (const question of [...listLiveCliInputRequests(uid), ...listLiveCliAsyncQuestions(uid)]) {
    if (!safeId(question.cid) || appConversationOwner(question.cid)) continue;
    const previous = liveQuestions.get(question.cid);
    if (!previous || question.at >= previous.at) liveQuestions.set(question.cid, question);
  }
  // Sync can deliver a newer run in the same conversation without creating a
  // desktop red dot. Match the exact run, not merely a locally unread cid.
  const candidates = Array.from(runs).filter(([cid, run]) => !liveQuestions.has(cid) && (run.status === 'completed'
    ? run.at === unreadAtByCid.get(cid)
    : run.local && (run.status === 'waiting_input' || run.status === 'stopped' || run.status === 'failed')));
  const conversationRows = candidates.length || blocked.length || liveQuestions.size
    ? await readSource('conversation_display', () => chats.listConversationDisplayRows(uid), []) : [];
  const conversations = new Map(conversationRows.map(row => [row.conversation_id, row]));
  // Live questions open the conversation's input dock. Terminal form rows
  // below can instead target their original message in the transcript.
  for (const { cid, at, question } of liveQuestions.values()) {
    const task = conversations.get(cid);
    if (!task || !visible(task.project_id)) continue;
    const run = runs.get(cid);
    append({ id: cid, kind: run?.automation ? 'automation' : 'task', status: 'waiting_input',
      projectId: task.project_id, projectName: names.get(task.project_id) || '',
      title: run?.title || line(task.title, 160), note: line(question, 180), at });
  }
  for (const task of blocked) {
    const conversation = conversations.get(task.cid);
    if (!conversation || appConversationOwner(task.cid)) continue;
    const pid = conversation.project_id || '';
    const run = runs.get(task.cid);
    append({ id: task.cid, kind: run?.automation ? 'automation' : 'task', status: 'blocked', queueTaskId: task.task_id,
      projectId: pid, projectName: names.get(pid) || '', title: run?.title || line(conversation.title, 160),
      note: line(task.instruction, 180), at: Date.parse(task.updated_at || task.created_at) });
  }
  const { isQuiescent } = await import('./group_chat/bus');
  for (const row of await mapFileSnapshots(candidates, ([cid, run]) => readSource('task_detail', async (): Promise<Update | null> => {
    if (run.status !== 'completed' && !isQuiescent(uid, cid)) return null;
    const task = conversations.get(cid);
    if (!task || !visible(task.project_id || '') || appConversationOwner(cid)) return null;
    let anchor: FormAnchor | undefined;
    if (run.status === 'waiting_input') {
      const pid = task.project_id || null;
      const { history } = await chats.getMessagesPage(uid, cid, 5, null, pid);
      const question = await currentQuestion(uid, cid, pid, history, run.startedAt, run.at);
      if (question) anchor = formAnchor(question);
      // An explanation can leave the same form pending without emitting a new
      // form message. The durable task retains the exact form in that case.
      if (!question) {
        const forms = (await listTasks(uid, cid))
          .flatMap(row => row.status === 'waiting_input' && row.resume?.form_id ? [row.resume.form_id] : []);
        if (!forms.length) return null;
        const parked = await parkedFormAnchor(uid, cid, pid, forms);
        if (parked.submitted) return null;
        anchor = parked.anchor;
      }
    }
    const pid = task.project_id || '';
    const note = run.status === 'failed' ? line(run.failureNote, 180) : '';
    const failureReason = run.status === 'failed' && !note ? taskUpdateFailureReason(run.failureCode) : undefined;
    return { id: cid, kind: run.automation ? 'automation' : 'task', status: run.status as UpdateStatus,
      projectId: pid, projectName: names.get(pid) || '',
      title: run.title || line(task.title, 160), at: run.at, ...anchor,
      ...(note ? { note } : {}),
      ...(failureReason ? { failureReason } : {}) };
  }, null))) {
    if (row) append(row);
  }

  rows.sort((a, b) => compareUpdateOrder(a, b) || updateRowKey(a).localeCompare(updateRowKey(b)));
  const attention = rows.filter(row => groupFor(row) === 'attention');
  const recent = rows.filter(row => groupFor(row) === 'recent');
  const totals = { attention: attention.length, recent: recent.length };
  const byKind = { todos: 0, tasks: 0, automations: 0 };
  for (const row of rows) {
    if (row.kind === 'connector') continue;
    byKind[row.kind === 'todo' ? 'todos' : row.kind === 'automation' ? 'automations' : 'tasks'] += 1;
  }
  const pageRows = (group: UpdateGroup, ranked: RankedUpdate[]) => {
    if (!page) return ranked.slice(0, limits[group]);
    if (page.group !== group) return [];
    const { at, key, priority } = page.after;
    // A legacy cursor can recover its priority while the original row is present.
    const after = { at, priority: priority ?? ranked.find(row => row.at === at && updateRowKey(row) === key)?.priority ?? 0 };
    return ranked.filter(row => (compareUpdateOrder(row, after) || updateRowKey(row).localeCompare(key)) > 0)
      .slice(0, UPDATE_PAGE_SIZE);
  };
  if (failedSources.size && Date.now() - lastIncompleteWarning >= 60_000) {
    lastIncompleteWarning = Date.now();
    log.warn('activity sources unavailable', { sources: [...failedSources].sort() });
  }
  return {
    ...(failedSources.size ? { incomplete: true as const } : {}),
    attention: pageRows('attention', attention),
    recent: pageRows('recent', recent),
    totals, byKind,
  };
}
