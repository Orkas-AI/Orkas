import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { activityFailureFor, setActivityFailure, taskUpdateFailureReason } from '../../../src/main/features/task_update_failure';

const uid = 'updates_account';
const limits = { attention: 5, recent: 5 };
let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'orkas-updates-'));
  vi.stubEnv('ORKAS_WORKSPACE_ROOT', workspace);
  vi.resetModules();
});

afterEach(async () => {
  await (await import('../../../src/main/features/search/indexer')).flushAll();
  vi.unstubAllEnvs();
  await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function workspaceSources() {
  const projects = await import('../../../src/main/features/projects');
  const tasks = await import('../../../src/main/features/project_tasks');
  const chats = await import('../../../src/main/features/chats');
  const updates = await import('../../../src/main/features/project_updates');
  const created = await projects.createProject(uid, 'Release project');
  if (!created.ok) throw new Error('Project fixture unavailable');
  return { tasks, chats, updates, pid: created.project.project_id };
}

describe('PC updates from committed work', () => {
  it('isolates an unreadable task receipt from healthy project and home activity and restores it on retry', async () => {
    const { tasks, chats, updates, pid } = await workspaceSources();
    const automations = await import('../../../src/main/features/auto_tasks');
    const { userUpdateTerminalsFile } = await import('../../../src/main/paths');
    const todo = await tasks.createTask(uid, pid, { content: 'Review the contract', status: 'review' });
    if (!todo.ok) throw new Error('to-do fixture unavailable');
    const conv = await chats.createConversation(uid, { title: 'Scheduled report', projectId: pid });
    const auto = await automations.createTask(uid, { title: 'Scheduled report', content: 'Prepare the report', project_id: pid, enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!auto.ok) throw new Error('automation fixture unavailable');
    const at = Date.now();
    await automations.recordRunStart(uid, auto.task.id, conv.conversation_id, new Date(at - 1000).toISOString());
    await automations.recordRunTerminal(uid, auto.task.id, conv.conversation_id, 'completed', new Date(at).toISOString());
    const ordinary = await chats.createConversation(uid, { title: 'Ordinary task', projectId: pid });
    await updates.recordUpdateTerminal({ user_id: uid, conversation_id: ordinary.conversation_id, kind: 'task',
      run_id: 'fixture_run', status: 'failed', started_at_ms: at - 1000, finished_at_ms: at });
    const unread = new Map([[conv.conversation_id, at]]);
    const file = userUpdateTerminalsFile(uid), original = await readFile(file);
    const scopes = [pid, undefined];
    const first = await Promise.all(scopes.map(scope => updates.listProjectUpdates(uid, scope, limits, unread)));
    const broken = '{"history":';
    try {
      await writeFile(file, broken);
      for (const scope of scopes) {
        const feed = await updates.listProjectUpdates(uid, scope, limits, unread);
        expect(feed).toMatchObject({ incomplete: true,
          attention: [expect.objectContaining({ id: todo.task.id, status: 'review' })],
          recent: [expect.objectContaining({ id: conv.conversation_id, kind: 'automation' })],
          totals: { attention: 1, recent: 1 } });
      }
      expect(await readFile(file, 'utf8')).toBe(broken);
    } finally { await writeFile(file, original); }
    expect(await Promise.all(scopes.map(scope => updates.listProjectUpdates(uid, scope, limits, unread)))).toEqual(first);
  });

  it('keeps healthy to-dos visible and recovers an unreadable local record', async () => {
    const { tasks, updates, pid } = await workspaceSources();
    const { projectTaskFile } = await import('../../../src/main/paths');
    const broken = await tasks.createTask(uid, pid, { content: 'Needs a retry', status: 'review' });
    const healthy = await tasks.createTask(uid, pid, { content: 'Ready to review', status: 'review' });
    if (!broken.ok || !healthy.ok) throw new Error('to-do fixtures unavailable');
    const file = projectTaskFile(uid, pid, broken.task.id);
    const original = await readFile(file);
    await writeFile(file, '{');
    try {
      const open = await tasks.listOpenTasks(uid);
      expect(open.incomplete).toBe(true);
      expect(open.tasks.map(task => task.id)).toContain(healthy.task.id);
      for (const scope of [pid, undefined]) {
        const feed = await updates.listProjectUpdates(uid, scope, limits);
        expect(feed.incomplete).toBe(true);
        expect(feed.attention.map(row => row.id)).toContain(healthy.task.id);
        expect(feed.attention.map(row => row.id)).not.toContain(broken.task.id);
      }
    } finally {
      await writeFile(file, original);
    }
    const restored = await updates.listProjectUpdates(uid, pid, limits);
    expect(restored.incomplete).toBeUndefined();
    expect(restored.attention.map(row => row.id)).toEqual(expect.arrayContaining([broken.task.id, healthy.task.id]));
    expect((await tasks.listOpenTasks(uid)).incomplete).toBeUndefined();
  });

  it('only rereads changed automation configurations across feed refreshes and pages', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const automations = await import('../../../src/main/features/auto_tasks');
    const { globalAutoTaskLocation } = await import('../../../src/main/util/project-layout');
    const storage = await import('../../../src/main/storage');
    const created = await automations.createTask(uid, { id: 'at_00000001', content: 'Fixture automation', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!created.ok) throw new Error('Automation fixture unavailable');
    const automationId = (number: number) => 'at_' + number.toString(16).padStart(8, '0');
    const location = (id: string) => globalAutoTaskLocation(uid, id).configFile;
    const seed = (number: number) => {
      const id = automationId(number);
      return storage.writeJson(location(id), { ...created.task, id });
    };
    for (let number = 2; number <= 200; number++) await seed(number);
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Automation result' });
    const readJson = vi.spyOn(storage, 'readJson');
    const files = () => readJson.mock.calls.map(([file]) => file).filter(file =>
      /[\\/]auto_tasks[\\/][^\\/]+[\\/]config\.json$/.test(file));
    try {
      const cold = await updates.listProjectUpdates(uid, undefined, limits);
      expect(cold.totals).toEqual({ attention: 0, recent: 0 });
      expect(files()).toHaveLength(200);
      readJson.mockClear();
      const warm = await updates.listProjectUpdates(uid, undefined, limits);
      const page = await updates.listProjectUpdates(uid, undefined, limits, new Map(),
        { group: 'attention', after: { at: Date.now(), key: 'fixture' } });
      expect([warm.totals, page.totals]).toEqual([cold.totals, cold.totals]);
      expect(files()).toEqual([]);

      const at = Date.now();
      await automations.recordRunStart(uid, created.task.id, cid, new Date(at - 1000).toISOString());
      await automations.recordRunTerminal(uid, created.task.id, cid, 'completed', new Date(at).toISOString());
      readJson.mockClear();
      const unread = new Map([[cid, at]]);
      const refreshed = await updates.listProjectUpdates(uid, undefined, limits, unread);
      expect(refreshed.recent).toMatchObject([{ id: cid, kind: 'automation' }]);
      expect(files()).toEqual([location(created.task.id)]);

      readJson.mockClear();
      expect((await updates.listProjectUpdates(uid, pid, limits, unread)).recent).toEqual([]);
      expect(files()).toEqual([]);
      await rm(location(created.task.id));
      await seed(201);
      readJson.mockClear();
      expect((await updates.listProjectUpdates(uid, undefined, limits, unread)).recent).toEqual([]);
      expect(files()).toEqual([location(automationId(201))]);
    } finally { readJson.mockRestore(); }
  });

  it('shares project updates with the account view and keeps an old review actionable until completion', async () => {
    const { tasks, updates, pid } = await workspaceSources();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 9 * 86_400_000);
    const pending = await tasks.createTask(uid, pid, { content: 'Approve release', status: 'review', created_by: 'agent' })
      .finally(() => vi.useRealTimers());
    if (!pending.ok) throw new Error('Review fixture unavailable');
    await tasks.createTask(uid, '', { content: 'Personal review', status: 'review', created_by: 'user' });

    const home = await updates.listProjectUpdates(uid, undefined, limits);
    const project = await updates.listProjectUpdates(uid, pid, limits);
    expect(home.attention.map(row => row.title).sort()).toEqual(['Approve release', 'Personal review']);
    expect(project.attention.map(row => row.title)).toEqual(['Approve release']);
    const done = await tasks.updateTask(uid, pid, pending.task.id, { status: 'done', note: 'Release approved' });
    expect(done.ok).toBe(true);
    const refreshed = await updates.listProjectUpdates(uid, pid, limits);
    expect(refreshed.attention).toEqual([]);
    expect(refreshed.recent).toMatchObject([{ title: 'Approve release', note: 'Release approved' }]);
  });

  it('ranks review and in-progress to-dos above newer pending to-dos in both feeds', async () => {
    const { tasks, updates, pid } = await workspaceSources();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 10, 23, 12));
      const old = await tasks.createTask(uid, pid, { content: 'Old assignment', created_by: 'agent' });
      await tasks.createTask(uid, pid, { content: 'Old review', status: 'review', created_by: 'agent' });
      await tasks.createTask(uid, pid, { content: 'Old work in progress', status: 'progress', created_by: 'agent' });
      vi.setSystemTime(new Date(2026, 11, 2, 12));
      const own = await tasks.createTask(uid, pid, { content: 'Self-created to-do', created_by: 'user' });
      if (!old.ok || !own.ok) throw new Error('To-do fixture unavailable');

      for (const scope of [pid, undefined]) {
        const feed = await updates.listProjectUpdates(uid, scope, limits);
        expect(feed.attention).toMatchObject([
          { title: 'Old review', status: 'review' },
          { title: 'Old work in progress', status: 'in_progress' },
          { id: own.task.id, status: 'todo' },
          { id: old.task.id, status: 'todo' },
        ]);
        expect(feed.recent).toEqual([]);
      }
      expect((await tasks.updateTask(uid, pid, own.task.id, { status: 'progress' })).ok).toBe(true);
      expect((await updates.listProjectUpdates(uid, pid, limits)).attention)
        .toMatchObject([
          { title: 'Old review', status: 'review' },
          { id: own.task.id, status: 'in_progress' },
          { title: 'Old work in progress', status: 'in_progress' },
          { id: old.task.id, status: 'todo' },
        ]);
      expect((await tasks.updateTask(uid, pid, old.task.id, { status: 'done' })).ok).toBe(true);
      const completed = await updates.listProjectUpdates(uid, pid, limits);
      expect(completed.attention.map(row => row.id)).not.toContain(old.task.id);
      expect(completed.recent).toMatchObject([{ id: old.task.id, status: 'completed' }]);

      const blocker = 'Waiting for the supplier to provide access';
      expect((await tasks.updateTask(uid, pid, old.task.id, { status: 'progress', note: blocker, note_kind: 'blocker' })).ok).toBe(true);
      const reopened = await updates.listProjectUpdates(uid, pid, limits);
      expect(reopened.attention).toMatchObject([
        { title: 'Old review', status: 'review' },
        { id: old.task.id, status: 'blocked', note: blocker },
        { id: own.task.id, status: 'in_progress' },
        { title: 'Old work in progress', status: 'in_progress' },
      ]);
      expect(reopened.recent).toEqual([]);
      expect((await tasks.updateTask(uid, pid, old.task.id, { note: '' })).ok).toBe(true);
      const unblocked = (await updates.listProjectUpdates(uid, pid, limits)).attention.find(row => row.id === old.task.id);
      expect(unblocked).toMatchObject({ status: 'in_progress' });
      expect(unblocked?.note).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires only completed to-dos after 72 hours, even after a new run is recorded', async () => {
    const { tasks, chats, updates, pid } = await workspaceSources();
    const automations = await import('../../../src/main/features/auto_tasks');
    const now = Math.floor(Date.now() / 1000) * 1000;
    const boundary = now - 72 * 3_600_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [at, label] of [[boundary, 'At the boundary'], [boundary - 1000, 'Past the boundary']] as const) {
        vi.setSystemTime(at);
        await tasks.createTask(uid, pid, { content: `${label} completed`, status: 'done' });
        await tasks.createTask(uid, pid, { content: `${label} assigned`, created_by: 'agent' });
      }
      vi.setSystemTime(now);
      const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Older unread task', projectId: pid });
      await updates.recordUpdateTerminal({ user_id: uid, conversation_id: cid,
        run_id: 'old_run', status: 'completed', started_at_ms: boundary - 2000, finished_at_ms: boundary - 1000 });
      const failed = await chats.createConversation(uid, { title: 'Still needs action', projectId: pid });
      await updates.recordUpdateTerminal({ user_id: uid, conversation_id: failed.conversation_id,
        run_id: 'failed_run', status: 'failed', started_at_ms: boundary - 2000, finished_at_ms: boundary - 1000 });
      const newer = await chats.createConversation(uid, { title: 'Already read task', projectId: pid });
      await updates.recordUpdateTerminal({ user_id: uid, conversation_id: newer.conversation_id,
        run_id: 'read_run', status: 'completed', started_at_ms: now - 1000, finished_at_ms: now });
      const automatic = await chats.createConversation(uid, { title: 'Older unread automation', projectId: pid });
      const auto = await automations.createTask(uid, { title: automatic.title, content: 'Prepare the report',
        project_id: pid, enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 } });
      if (auto.ok === false) throw new Error('Automation fixture unavailable');
      await automations.recordRunStart(uid, auto.task.id, automatic.conversation_id, new Date(boundary - 2000).toISOString());
      await automations.recordRunTerminal(uid, auto.task.id, automatic.conversation_id, 'completed', new Date(boundary - 1000).toISOString());
      const unread = new Map([[cid, boundary - 1000], [automatic.conversation_id, boundary - 1000]]);
      const readFeed = () => updates.listProjectUpdates(uid, pid, { attention: 10, recent: 10 }, unread);
      const otherRecent = ['Older unread automation', 'Older unread task'];
      const feed = await readFeed();
      expect(feed.attention.map(row => row.title).sort()).toEqual([
        'At the boundary assigned', 'Past the boundary assigned', 'Still needs action',
      ]);
      expect(feed.recent.map(row => row.title).sort()).toEqual(['At the boundary completed', ...otherRecent]);
      vi.setSystemTime(now + 1);
      const expired = await readFeed();
      expect(expired.attention.map(row => row.title).sort()).toEqual([
        'At the boundary assigned', 'Past the boundary assigned', 'Still needs action',
      ]);
      expect(expired.recent.map(row => row.title).sort()).toEqual(otherRecent);
      expect((await updates.listProjectUpdates(uid, pid, limits)).recent.map(row => row.title).sort())
        .toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps recorded runs scoped to their visible task and rejects an older failure after completion', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Release draft', projectId: pid });
    const { conversation_id: other } = await chats.createConversation(uid, { title: 'Personal draft' });
    const now = Date.now() - 10000;
    const event = { user_id: uid, conversation_id: cid, kind: 'task' as const,
      run_id: 'run_1', started_at_ms: now - 3000, finished_at_ms: now, status: 'failed' as const };
    const { userUpdateTerminalsFile } = await import('../../../src/main/paths');
    const { readJson } = await import('../../../src/main/storage');
    await updates.recordUpdateTerminal({ ...event, status: 'waiting_input', finished_at_ms: now - 1000 });
    setActivityFailure(event, { messageId: 'first_reply', note: 'Release unavailable' });
    await updates.recordUpdateTerminal(event);
    const receipts = await readJson<{ waits: unknown[] }>(userUpdateTerminalsFile(uid));
    expect(JSON.stringify(receipts.waits)).not.toContain('Release unavailable');
    await updates.recordUpdateTerminal({ ...event, conversation_id: other, status: 'waiting_input' });
    const aborted = await updates.listProjectUpdates(uid, undefined, limits);
    expect(aborted.attention).toMatchObject([{ title: 'Release draft', status: 'failed', projectName: 'Release project' }]);

    const terminal = { ...event, run_id: 'run_2', status: 'completed' as const, finished_at_ms: now + 500 };
    await updates.recordUpdateTerminal(terminal);
    expect(await updates.recordUpdateTerminal(event)).toBe(false);
    const unread = new Map([[cid, terminal.finished_at_ms]]);
    const project = await updates.listProjectUpdates(uid, pid, limits, unread);
    expect(project.attention).toEqual([]);
    expect(project.recent).toMatchObject([{ id: cid, title: 'Release draft', status: 'completed' }]);
    expect(project.recent[0].note).toBeUndefined();
    expect((await updates.listProjectUpdates(uid, pid, limits)).recent).toEqual([]);
    await updates.recordUpdateTerminal({ ...terminal, run_id: 'run_3', finished_at_ms: now + 1000 });
    expect((await updates.listProjectUpdates(uid, undefined, limits, unread)).recent).toEqual([]);
    unread.set(cid, now + 1000);
    expect((await updates.listProjectUpdates(uid, undefined, limits, unread)).recent)
      .toMatchObject([{ id: cid, at: now + 1000 }]);
    expect((await updates.listProjectUpdates('another_account', undefined, limits)).recent).toEqual([]);
    await chats.deleteConversation(uid, cid, pid);
    expect((await updates.listProjectUpdates(uid, undefined, limits, unread)).recent).toEqual([]);
  });

  it.each([0, 5])('keeps only the current same-second question visible after %i progress messages', async (progressCount) => {
    const { chats, updates, pid } = await workspaceSources();
    const { appendJsonl, localIsoAt } = await import('../../../src/main/storage');
    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Confirm files', projectId: pid });
    const file = conversationMessageFile(uid, cid, pid);
    const second = Math.floor(Date.now() / 1000) * 1000 - 2000;
    const ts = localIsoAt(second);
    const question = { from: 'commander', to: ['user'], text: 'Proceed?', ts,
      form: { form_id: 'confirm', agent_id: 'commander', fields: [], submitted: false } };
    const event = { user_id: uid, conversation_id: cid, kind: 'task' as const,
      run_id: 'current', started_at_ms: second + 400, finished_at_ms: second + 700, status: 'waiting_input' as const };
    await appendJsonl(file, { id: 'previous', from: 'user', to: ['commander'], text: 'Earlier', ts, received_at_ms: second + 10 });
    await appendJsonl(file, { ...question, id: 'previous_reply', source_message_id: 'previous' });
    await appendJsonl(file, { id: 'current', from: 'user', to: ['commander'], text: 'Check', ts, received_at_ms: second + 410 });
    await updates.recordUpdateTerminal(event);
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention).toEqual([]);
    for (let index = 0; index < progressCount; index++) {
      await appendJsonl(file, { id: 'progress_' + index, from: 'commander', to: ['user'], text: 'Working', ts });
    }
    await appendJsonl(file, { ...question, id: 'current_reply', source_message_id: 'current' });
    await appendJsonl(file, { ...question, id: 'internal_form', to: ['office_agent'], source_message_id: 'current' });
    for (const scope of [pid, undefined]) {
      expect((await updates.listProjectUpdates(uid, scope, limits)).attention)
        .toMatchObject([{ id: cid, status: 'waiting_input', messageId: 'current_reply' }]);
    }
  });

  it('links a waiting task to its original form after later explanations and a board reload', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const board = await import('../../../src/main/features/group_chat/task_board');
    const { appendJsonl, localIsoAt } = await import('../../../src/main/storage');
    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Confirm delivery', projectId: pid });
    const file = conversationMessageFile(uid, cid, pid);
    const assignee = 'office_agent';
    const { task_id: task } = await board.createTask(uid, cid, {
      assignee, instruction: 'Prepare the delivery', createdBy: 'user',
    });
    const start = Math.floor(Date.now() / 1000) * 1000 - 15_000;
    const event = { user_id: uid, conversation_id: cid, kind: 'task' as const };
    await board.claimTask(uid, cid, task);
    await appendJsonl(file, { id: 'delivery_form', from: assignee, to: ['user'], ts: localIsoAt(start + 1000),
      text: 'Which desk?', task_id: task,
      form: { form_id: 'desk_choice', agent_id: assignee, fields: [], submitted: false } });
    await board.finishTask(uid, cid, task, 'waiting_input', { resultMsgId: 'delivery_form', resume: { form_id: 'desk_choice' } });
    await updates.recordUpdateTerminal({ ...event, run_id: 'initial', status: 'waiting_input',
      started_at_ms: start, finished_at_ms: start + 2000 });
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention)
      .toMatchObject([{ id: cid, status: 'waiting_input', messageId: 'delivery_form' }]);

    await board.claimTask(uid, cid, task);
    await appendJsonl(file, { id: 'explain', from: 'user', to: [assignee], ts: localIsoAt(start + 3000),
      text: 'What are the desk options?', task_id: task });
    await appendJsonl(file, { id: 'explanation', from: assignee, to: ['user'], ts: localIsoAt(start + 4000),
      text: 'Choose a desk using the form above.', task_id: task, source_message_id: 'explain' });
    for (let index = 0; index < 6; index++) {
      await appendJsonl(file, { id: 'detail_' + index, from: assignee, to: ['user'],
        ts: localIsoAt(start + 4000), text: 'Additional detail', task_id: task });
    }
    await board.finishTask(uid, cid, task, 'waiting_input', { resultMsgId: 'explanation' });
    await updates.recordUpdateTerminal({ ...event, run_id: 'explanation', status: 'waiting_input',
      started_at_ms: start + 3000, finished_at_ms: start + 5000 });
    for (let index = 0; index < 205; index++) {
      await updates.recordUpdateTerminal({ ...event, conversation_id: 'completed_' + index, run_id: 'finished',
        status: 'completed', started_at_ms: start + 6000 + index, finished_at_ms: start + 7000 + index });
    }
    await board.flushBoards();
    board.dropBoard(uid, cid);
    expect(await board.listTasks(uid, cid)).toMatchObject([{ task_id: task, status: 'waiting_input', resume: { form_id: 'desk_choice' } }]);
    for (const scope of [pid, undefined]) {
      expect((await updates.listProjectUpdates(uid, scope, limits)).attention)
        .toMatchObject([{ id: cid, status: 'waiting_input', messageId: 'delivery_form' }]);
    }

    await board.claimTask(uid, cid, task);
    await board.finishTask(uid, cid, task, 'done');
    await updates.recordUpdateTerminal({ ...event, run_id: 'done', status: 'completed',
      started_at_ms: start + 8000, finished_at_ms: start + 9000 });
    for (let index = 0; index < 205; index++) {
      await updates.recordUpdateTerminal({ ...event, conversation_id: 'completed_' + index, run_id: 'finished',
        status: 'completed', started_at_ms: start + 9000 + index, finished_at_ms: start + 10000 + index });
    }
    expect(await updates.recordUpdateTerminal({ ...event, run_id: 'explanation', status: 'waiting_input',
      started_at_ms: start + 3000, finished_at_ms: start + 5000 })).toBe(false);
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention).toEqual([]);
    expect((await updates.listProjectUpdates(uid, undefined, limits)).attention).toEqual([]);
  });

  it('shows stopped runs and known failure reasons while keeping user cancellation out of attention', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const automations = await import('../../../src/main/features/auto_tasks');
    const now = Math.floor(Date.now() / 1000) * 1000;
    const run = async (title: string, status: 'stopped' | 'cancelled' | 'failed', errorCode?: string, note?: string) => {
      const { conversation_id: cid } = await chats.createConversation(uid, { title, projectId: pid });
      const event: Parameters<typeof updates.recordUpdateTerminal>[0] = { user_id: uid, conversation_id: cid, kind: 'task',
        run_id: title, status, started_at_ms: now - 2000, finished_at_ms: now - 1000,
        ...(errorCode ? { failure: { failure_kind: 'model', failure_reason: 'model_error', error_code: errorCode } } : {}) };
      if (note) setActivityFailure(event, { messageId: 'reply', note });
      await updates.recordUpdateTerminal(event);
      return cid;
    };
    const stopped = await run('Stopped task', 'stopped', undefined, 'Should not surface');
    const cancelled = await run('Cancelled task', 'cancelled');
    const failed = await run('Failed task', 'failed', 'provider_network');
    const outage = await run('Model outage', 'failed', 'provider_http_503');
    const fallback = await run('Fallback outage', 'failed', 'provider_http_500_after_quota');
    const generic = await run('Unknown failure', 'failed', 'custom_provider_error', 'Model unavailable\n  retry later api_key=private-value');
    const { conversation_id: automated } = await chats.createConversation(uid, { title: 'Automation run', projectId: pid });
    const auto = await automations.createTask(uid, { title: 'Daily check', content: 'Check orders', project_id: pid,
      enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!auto.ok) throw new Error('Automation fixture unavailable');
    await automations.recordRunStart(uid, auto.task.id, automated, new Date(now - 2000).toISOString());
    await automations.recordRunTerminal(uid, auto.task.id, automated, 'failed', new Date(now - 1000).toISOString(),
      undefined, undefined, 'either', 'provider_timeout', 'Request timed out ' + 'x'.repeat(300));
    const { attention } = await updates.listProjectUpdates(uid, pid, { ...limits, attention: 6 });
    expect(attention).toHaveLength(6);
    expect(attention.find(row => row.id === outage)?.failureReason).toBe('unavailable');
    expect(attention.find(row => row.id === fallback)?.failureReason).toBe('unavailable');
    expect(attention.find(row => row.id === stopped)).toMatchObject({ status: 'stopped' });
    expect(attention.find(row => row.id === failed)).toMatchObject({ status: 'failed', failureReason: 'network' });
    expect(attention.find(row => row.id === stopped)?.note).toBeUndefined();
    const scheduled = attention.find(row => row.id === automated);
    expect(scheduled).toMatchObject({ kind: 'automation', status: 'failed', note: expect.stringMatching(/^Request timed out .*…$/) });
    expect(scheduled?.note?.length).toBeLessThanOrEqual(180);
    expect(JSON.stringify(await automations.getTask(uid, auto.task.id))).not.toContain('Request timed out');
    expect(attention.find(row => row.id === generic)?.note).toBe('Model unavailable retry later api_key=***');
    expect(attention.find(row => row.id === generic)?.failureReason).toBeUndefined();
    expect(attention.find(row => row.id === cancelled)).toBeUndefined();
  });

  it('keeps automation run reminders on the executing installation when only cloud data is copied', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const automations = await import('../../../src/main/features/auto_tasks');
    const { projectAutoTaskConfigFile, userCloudRoot } = await import('../../../src/main/paths');
    const { writeJson, appendJsonl, localIsoAt } = await import('../../../src/main/storage');
    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    const at = Math.floor(Date.now() / 1000) * 1000;
    const runs = await Promise.all((['failed', 'stopped', 'waiting_input', 'completed'] as const).map(async (status, index) => {
      const { conversation_id: cid } = await chats.createConversation(uid, { title: status, projectId: pid });
      const auto = await automations.createTask(uid, { content: status, project_id: pid, enabled: false,
        schedule: { type: 'daily', hour: 9, minute: 0 } });
      if (!auto.ok) throw new Error('Automation fixture unavailable');
      const endedAt = at - index * 1000;
      if (status === 'waiting_input') {
        await appendJsonl(conversationMessageFile(uid, cid, pid), {
          id: 'confirm_message', from: 'commander', to: ['user'], text: 'Proceed?', ts: localIsoAt(endedAt - 1000),
          form: { form_id: 'confirm', agent_id: 'commander', fields: [], submitted: false },
        });
      }
      await automations.recordRunStart(uid, auto.task.id, cid, new Date(endedAt - 2000).toISOString());
      await automations.recordRunTerminal(uid, auto.task.id, cid, status, new Date(endedAt).toISOString());
      return { cid, id: auto.task.id, status, endedAt };
    }));
    const completed = runs.find(run => run.status === 'completed')!;
    const unread = new Map([[completed.cid, completed.endedAt]]);
    const cloud = userCloudRoot(uid);
    await (await import('../../../src/main/features/search/indexer')).flushAll();
    const receiver = await mkdtemp(join(workspace, 'receiver-'));
    vi.stubEnv('ORKAS_WORKSPACE_ROOT', receiver);
    vi.resetModules();
    try {
      const receivingPaths = await import('../../../src/main/paths');
      await cp(cloud, receivingPaths.userCloudRoot(uid), { recursive: true });
      const receivingAutomations = await import('../../../src/main/features/auto_tasks');
      const receivingUpdates = await import('../../../src/main/features/project_updates');
      for (const { id, status } of runs) {
        expect(await receivingAutomations.getTask(uid, id)).toMatchObject({ last_run: { status } });
      }
      for (const scope of [pid, undefined]) {
        expect(await receivingUpdates.listProjectUpdates(uid, scope, limits)).toMatchObject({
          attention: [], recent: [], totals: { attention: 0, recent: 0 }, byKind: { automations: 0 },
        });
      }
    } finally {
      vi.stubEnv('ORKAS_WORKSPACE_ROOT', workspace);
      vi.resetModules();
    }

    const reopened = await import('../../../src/main/features/project_updates');
    for (const scope of [pid, undefined]) {
      const feed = await reopened.listProjectUpdates(uid, scope, limits, unread);
      expect(feed.attention).toMatchObject(['waiting_input', 'failed', 'stopped'].map(status => ({ kind: 'automation', status })));
      expect(feed.recent).toMatchObject([{ id: completed.cid, kind: 'automation', status: 'completed' }]);
      expect(feed.byKind.automations).toBe(4);
    }
    expect((await reopened.listProjectUpdates(uid, pid, limits)).recent).toEqual([]);

    const failed = runs.find(run => run.status === 'failed')!;
    const task = await automations.getTask(uid, failed.id);
    if (!task?.last_run) throw new Error('Could not read the original automation run');
    await writeJson(projectAutoTaskConfigFile(uid, pid, failed.id), { ...task, last_run: {
      ...task.last_run, started_at: new Date(at + 1000).toISOString(), ended_at: new Date(at + 2000).toISOString(),
    } });
    expect((await reopened.listProjectUpdates(uid, pid, limits)).attention.map(row => row.status)).toEqual(['waiting_input', 'stopped']);
  });

  it('keeps a live dependent task in attention until the user resolves its block', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const board = await import('../../../src/main/features/group_chat/task_board');
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Publish release', projectId: pid });
    const predecessor = await board.createTask(uid, cid, { assignee: 'commander', instruction: 'Build release', createdBy: 'user' });
    const dependent = await board.createTask(uid, cid, { assignee: 'commander', instruction: 'Upload release', createdBy: 'user',
      after: [predecessor.task_id] });
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention).toEqual([]);
    await board.finishTask(uid, cid, predecessor.task_id, 'failed');
    await board.markBlocked(uid, cid, dependent.task_id);
    for (const scope of [pid, undefined]) {
      expect((await updates.listProjectUpdates(uid, scope, limits)).attention)
        .toMatchObject([{ id: cid, kind: 'task', status: 'blocked', queueTaskId: dependent.task_id }]);
    }
    await board.requeueBlocked(uid, cid, dependent.task_id);
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention).toEqual([]);
    await board.markBlocked(uid, cid, dependent.task_id);
    await board.flushBoards();
    board.dropBoard(uid, cid);
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention).toEqual([]);
  });

  it('shows live CLI questions in the right feeds until their owning requests close', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const blocking = await import('../../../src/main/features/local_agents/cli_user_input');
    const asyncInput = await import('../../../src/main/features/group_chat/cli_async_input');
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Choose a release channel', projectId: pid });
    const { conversation_id: personal } = await chats.createConversation(uid, { title: 'Confirm access' });
    const prompt = 'Which channel should go first?';
    const secretPrompt = 'Enter the temporary access code';
    let requestId = '';
    blocking._setBroadcastForTest((channel, payload) => {
      if (channel === 'local-agent:user-input') requestId = (payload as { request_id: string }).request_id;
      return true;
    });
    const withdraw = new AbortController();
    const response = blocking.requestUserInput({ uid, cid: personal, runId: 'secret-run', agentId: 'agent',
      agentName: 'CLI agent', cli: 'codex', request: { id: 'secret-request', signal: withdraw.signal,
        questions: [{ id: 'code', question: secretPrompt, isSecret: true }] } });
    const submit = vi.fn(async () => ({ mode: 'steered' as const }));
    const asyncQuestion = (messageId: string, title: string) => asyncInput.registerCliAsyncInput({ uid, cid,
      turnId: 'turn', messageId, inputId: `${messageId}-answer`, questions: [{ title }], ingress: () => ({ submit }),
      save: async () => ({ id: `${messageId}-answer`, from: 'user', to: ['agent'], ts: new Date().toISOString(), text: 'Current' }),
      saveCancelled: async () => ({ id: messageId, from: 'agent', to: ['user'], ts: new Date().toISOString(), text: title }),
    });
    asyncQuestion('first', prompt);
    asyncQuestion('second', 'Which products should we include?');
    try {
      const home = await updates.listProjectUpdates(uid, undefined, limits);
      expect(home.attention.map(({ id, status }) => ({ id, status }))).toEqual(expect.arrayContaining([
        { id: cid, status: 'waiting_input' }, { id: personal, status: 'waiting_input' },
      ]));
      expect(home.totals.attention).toBe(2);
      expect(JSON.stringify(home)).not.toContain(secretPrompt);
      expect((await updates.listProjectUpdates('other_account', undefined, limits)).attention).toEqual([]);
      const answer = await asyncInput.answerCliAsyncInput(uid, cid, 'second', ['Current']);
      expect(answer.ok).toBe(true);
      expect((await updates.listProjectUpdates(uid, pid, limits)).attention)
        .toMatchObject([{ id: cid, status: 'waiting_input', note: prompt }]);
      expect(await blocking.respond(requestId, 'other_account', { code: ['123'] })).toEqual({ handled: false });
      await asyncInput.finishCliAsyncInputs(uid, cid, 'turn');
      withdraw.abort();
      await expect(response).resolves.toMatchObject({ cancelled: true });
      expect((await updates.listProjectUpdates(uid, undefined, limits)).attention).toEqual([]);
    } finally {
      withdraw.abort();
      blocking._resetForTest();
      asyncInput.closeCliAsyncInputs(uid, cid);
    }
  });

  it('continues through all attention priorities when a cursor item changes status', async () => {
    const { tasks, updates, pid } = await workspaceSources();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let index = 1; index <= 6; index++) {
        vi.setSystemTime(now - (60 - index) * 60_000);
        const review = await tasks.createTask(uid, pid, { content: `Review ${index}`, status: 'review' });
        expect(review.ok).toBe(true);
        vi.setSystemTime(now - (10 - index) * 60_000);
        const assignment = await tasks.createTask(uid, pid, { content: `New assignment ${index}`, created_by: 'agent' });
        expect(assignment.ok).toBe(true);
      }
      for (let index = 1; index <= 12; index++) {
        vi.setSystemTime(now + index * 1000);
        expect((await tasks.createTask(uid, pid, { content: `In progress ${index}`, status: 'progress' })).ok).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }

    const preview = ['Review 6', 'Review 5', 'Review 4', 'Review 3', 'Review 2'];
    const home = await updates.listProjectUpdates(uid, undefined, limits);
    expect(home.attention.map(row => row.title)).toEqual(preview);
    const project = await updates.listProjectUpdates(uid, pid, limits);
    expect(project.attention.map(row => row.title)).toEqual(preview);

    const boundary = project.attention[4];
    const after = { at: boundary.at, key: JSON.stringify([boundary.kind, pid, boundary.id]), priority: 1 as const };
    expect((await tasks.updateTask(uid, pid, boundary.id, { status: 'done' })).ok).toBe(true);
    const next = await updates.listProjectUpdates(uid, pid, limits, new Map(), { group: 'attention', after });
    expect(next.attention.map(row => row.title)).toEqual([
      'Review 1',
      'In progress 12', 'In progress 11', 'In progress 10', 'In progress 9',
      'In progress 8', 'In progress 7', 'In progress 6', 'In progress 5',
      'In progress 4', 'In progress 3', 'In progress 2', 'In progress 1',
      'New assignment 6', 'New assignment 5',
    ]);
    expect(next.totals.attention).toBe(23);

    const pendingBoundary = next.attention.at(-1)!;
    expect((await tasks.updateTask(uid, pid, pendingBoundary.id, { status: 'review' })).ok).toBe(true);
    const remaining = await updates.listProjectUpdates(uid, pid, limits, new Map(), { group: 'attention', after: {
      at: pendingBoundary.at, key: JSON.stringify([pendingBoundary.kind, pid, pendingBoundary.id]), priority: pendingBoundary.priority,
    } });
    expect(remaining.attention.map(row => row.title)).toEqual([
      'New assignment 4', 'New assignment 3', 'New assignment 2', 'New assignment 1',
    ]);
    expect(remaining.totals.attention).toBe(23);
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention[0])
      .toMatchObject({ id: pendingBoundary.id, status: 'review' });
  });

  it('fetches just the next page after its boundary even if another newer item was added', async () => {
    const { tasks, updates, pid } = await workspaceSources();
    for (let index = 0; index < 23; index++) {
      await tasks.createTask(uid, pid, { content: `Review ${index}`, status: 'review' });
    }
    const first = await updates.listProjectUpdates(uid, pid, limits);
    expect(first.attention).toHaveLength(5);
    const last = first.attention.at(-1)!;
    const after = { at: last.at, key: JSON.stringify([last.kind, last.projectId, last.id]) };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(first.attention[0].at + 2000);
    const inserted = await tasks.createTask(uid, pid, { content: 'Added between pages', status: 'review' }).finally(() => vi.useRealTimers());
    const next = await updates.listProjectUpdates(uid, pid, limits, new Map(), { group: 'attention', after });
    expect(next.attention).toHaveLength(15);
    expect(next.totals.attention).toBe(24);
    expect(next.attention.some(row => first.attention.some(existing => existing.id === row.id))).toBe(false);
    expect(inserted.ok && next.attention.some(row => row.id === inserted.task.id)).toBe(false);
  });

  it('counts only automation runs with a matching local unread marker, alongside completed to-dos', async () => {
    const { tasks, chats, updates, pid } = await workspaceSources();
    const automations = await import('../../../src/main/features/auto_tasks');
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Daily report', projectId: pid });
    const automation = await automations.createTask(uid, {
      title: 'Daily report', content: 'Write the report', project_id: pid, enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!automation.ok) throw new Error('Automation fixture unavailable');
    const finishedAt = Date.now() - 100;
    await automations.recordRunStart(uid, automation.task.id, cid, new Date(finishedAt - 1000).toISOString());
    await automations.recordRunTerminal(uid, automation.task.id, cid, 'completed', new Date(finishedAt).toISOString());
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(finishedAt - 60_000);
    await tasks.createTask(uid, pid, { content: 'Sent the draft', status: 'done', created_by: 'agent' })
      .finally(() => vi.useRealTimers());

    expect((await updates.listProjectUpdates(uid, pid, { attention: 5, recent: 1 }, new Map([[cid, finishedAt]]))).recent)
      .toMatchObject([{ id: cid, kind: 'automation' }]);
    const feed = await updates.listProjectUpdates(uid, pid, { attention: 5, recent: 1 }, new Map([[cid, finishedAt - 1000]]));
    expect(feed.totals.recent).toBe(1);
    expect(feed.recent).toMatchObject([{ kind: 'todo', title: 'Sent the draft' }]);
  });
});

describe('local Activity failure receipts', () => {
  it('keeps the public explanation on the original event only and forgets it on reset', () => {
    const event = { status: 'failed' };
    const detail = { messageId: 'reply', note: 'Connection failed.' };
    setActivityFailure(event, detail);
    expect(activityFailureFor(event)).toEqual(detail);
    expect(activityFailureFor({ ...event })).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain(detail.note);
    setActivityFailure(event, undefined);
    expect(activityFailureFor(event)).toBeUndefined();
  });

  it.each(['provider_http_500', 'provider_http_503_after_quota', 'provider_http_599'])('recognizes service errors (%s)', code => {
    expect(taskUpdateFailureReason(code)).toBe('unavailable');
  });

  it.each(['provider_http_429', 'provider_http_600', 'provider_http_503_private', 'provider_http_5030'])('does not guess the reason for %s', code => {
    expect(taskUpdateFailureReason(code)).toBeUndefined();
  });
  it('keeps launch history local to this task and replaces its reminder with the next admitted run', async () => {
    const { chats, updates, pid } = await workspaceSources();
    const auto = await import('../../../src/main/features/auto_tasks');
    const { userAutomationLaunchFailuresFile } = await import('../../../src/main/paths');
    const { writeJson } = await import('../../../src/main/storage');
    const created = await auto.createTask(uid, { content: 'Check orders', project_id: pid, enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!created.ok) throw new Error('Automation fixture unavailable');
    const id = created.task.id;
    const createdAtMs = Date.parse(created.task.created_at);
    const atMs = Date.now();
    const latest = { taskId: id, createdAtMs, atMs, reason: 'create_failed' };
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention).toEqual([]);
    await writeJson(userAutomationLaunchFailuresFile(uid), [
      { ...latest, createdAtMs: createdAtMs - 1000 }, { ...latest, reason: 'private exception' },
      latest, { ...latest, atMs: atMs - 1, reason: 'not_sent' },
    ]);
    for (const scope of [pid, undefined]) {
      const feed = await updates.listProjectUpdates(uid, scope, limits);
      expect(feed.attention).toMatchObject([{ id, projectId: pid, kind: 'automation', status: 'failed', at: atMs,
        launchFailure: 'create_failed' }]);
    }
    expect((await updates.listProjectUpdates('other_account', undefined, limits)).attention).toEqual([]);
    const { conversation_id: cid } = await chats.createConversation(uid, { title: 'Check orders', projectId: pid });
    await auto.recordRunStart(uid, id, cid, new Date(atMs + 1000).toISOString());
    expect((await updates.listProjectUpdates(uid, pid, limits)).attention).toEqual([]);
    expect((await auto.listTasksForDisplay(uid)).tasks[0].launchFailures).toEqual([
      { atMs, reason: 'create_failed' }, { atMs: atMs - 1, reason: 'not_sent' },
    ]);
    expect(await auto.getTask(uid, id)).not.toHaveProperty('launchFailures');
    await auto.recordRunTerminal(uid, id, cid, 'failed', new Date(atMs + 2000).toISOString());
    const { attention } = await updates.listProjectUpdates(uid, pid, limits);
    expect(attention).toMatchObject([{ id: cid, status: 'failed', kind: 'automation' }]);
    expect(attention[0]).not.toHaveProperty('launchFailure');
  });

});
