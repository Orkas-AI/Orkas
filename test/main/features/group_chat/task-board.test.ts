import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: loggerMocks.info,
    warn: loggerMocks.warn,
    error: vi.fn(),
  }),
}));

/**
 * Unit coverage for the conversation task board (task_board.ts).
 *
 * Scenario value: the board is the user's answer to "who is working on what
 * and who is queued" — a row that never terminates, a ghost row after
 * restart, or a lost row after a corrupt write all mislead the user about
 * live work. Oracle: the persisted tasks.json snapshot (independent of the
 * in-memory map), plus returned state transitions.
 */

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';
const TEST_CID = 'cid01';

async function board() {
  return import('../../../../src/main/features/group_chat/task_board');
}

function tasksFilePath(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'chats', TEST_CID, 'tasks.json');
}

/** The persisted snapshot after the board's pending end-of-tick write. */
async function readSnapshot(): Promise<any[]> {
  await (await board()).flushBoards();
  return JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8'));
}

beforeEach(async () => {
  loggerMocks.info.mockReset();
  loggerMocks.warn.mockReset();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-taskboard-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
  (await board())._resetForTest();
});

afterEach(async () => {
  await (await board()).flushBoards();
  (await board())._resetForTest();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('task_board › planned split note (D29)', () => {
  it.each(['failed', 'done', 'running'] as const)(
    'assigns delivery responsibility only to a matching retry of a failed dependency (%s)', async status => {
      const tb = await board();
      const uid = TEST_UID, cid = TEST_CID;
      const original = await tb.createTask(uid, cid, { assignee: 'commander', instruction: 'Research',
        createdBy: 'user', running: true });
      const downstream = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Summarize',
        createdBy: 'user', after: [original.task_id] });
      if (status !== 'running') await tb.finishTask(uid, cid, original.task_id, status);
      const same = await tb.createTask(uid, cid, { assignee: original.assignee, instruction: 'Retry research',
        createdBy: 'user', running: true, retryOfTaskId: original.task_id });
      const other = await tb.createTask(uid, cid, { assignee: 'other', instruction: 'Research',
        createdBy: 'user', running: true, retryOfTaskId: original.task_id });
      const independent = await tb.createTask(uid, cid, { assignee: original.assignee, instruction: 'Research',
        createdBy: 'user', running: true });
      const rows = await tb.listTasks(uid, cid);
      expect(tb.hasDependencyConsumer(original.task_id, rows)).toBe(true);
      expect(tb.hasDependencyConsumer(other.task_id, rows)).toBe(false);
      expect(tb.hasDependencyConsumer(independent.task_id, rows)).toBe(false);
      expect(tb.hasDependencyConsumer(same.task_id, rows)).toBe(status === 'failed');
      expect(rows.find(row => row.task_id === downstream.task_id)?.after).toEqual([original.task_id]);
    });

  it('follows alternating retries and transfers without accepting a stray or unsubmitted result', async () => {
    const tb = await board();
    const uid = TEST_UID, cid = TEST_CID;
    const create = (assignee: string, retryOfTaskId?: string) => tb.createTask(uid, cid, {
      assignee, instruction: 'Verify the total', createdBy: 'user', retryOfTaskId,
    });
    const root = await create('commander');
    const child = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Summarize',
      createdBy: 'user', after: [root.task_id] });
    const manual = await tb.createTask(uid, cid, { assignee: 'designer', instruction: 'Prepare slides',
      createdBy: 'user', after: [root.task_id] });
    const blocked = [child.task_id, manual.task_id];
    const release = (completed: string) => tb.releaseBlockedTasks(uid, cid, { completed, blocked });
    await tb.claimTask(uid, cid, root.task_id);
    await tb.finishTask(uid, cid, root.task_id, 'failed');
    for (const id of blocked) await tb.markBlocked(uid, cid, id);
    let owner = root;
    for (const assignee of ['researcher', 'analyst']) {
      const retry = await create(owner.assignee, owner.task_id);
      expect((await tb.claimTask(uid, cid, retry.task_id)).running?.handoff_required).toBe(true);
      owner = await tb.createTask(uid, cid, { assignee, instruction: 'Check the figures',
        createdBy: 'commander', parentTaskId: retry.task_id });
      await tb.bindDependencyCompletion(uid, cid, retry.task_id, owner.task_id);
      await tb.finishTask(uid, cid, retry.task_id, 'done');
      await tb.claimTask(uid, cid, owner.task_id);
      await tb.finishTask(uid, cid, owner.task_id, 'failed');
    }
    const unrelated = await create('other', owner.task_id);
    expect((await tb.claimTask(uid, cid, unrelated.task_id)).running?.handoff_required).toBeUndefined();
    await tb.finishTask(uid, cid, unrelated.task_id, 'done', { resultMsgId: 'unrelated' });
    const omitted = await create(owner.assignee, owner.task_id);
    await tb.claimTask(uid, cid, omitted.task_id);
    await tb.finishTask(uid, cid, omitted.task_id, 'done', { resultMsgId: 'no-receipt' });
    expect(tb.completedDependencyIds(child, await tb.listTasks(uid, cid))).toBeNull();
    expect(await tb.releaseBlockedTasks(uid, cid, { manual: manual.task_id })).toMatchObject([
      { predecessors: [], skipped: [root.task_id] },
    ]);
    const last = await create(owner.assignee, owner.task_id);
    expect((await tb.claimTask(uid, cid, last.task_id)).running?.handoff_required).toBe(true);
    await tb.finishTask(uid, cid, last.task_id, 'done', { resultMsgId: 'verified', handoff: { summary: '731', files: [] } });
    const rows = await tb.listTasks(uid, cid);
    // Older builds could finish the nested retry without ever offering the tool.
    expect(tb.completedDependencyIds(child, rows.map(row => row.task_id === last.task_id
      ? { ...row, handoff_required: undefined, handoff: undefined } : row))).toBeNull();
    // A pending Commander continuation still owns the outcome, even after a worker retry.
    const pending = rows.map(row => row.dependency_completion?.task_id === owner.task_id
      ? { ...row, dependency_completion: { task_id: owner.task_id, resume_id: 'pending' } } : row);
    expect(tb.hasDependencyConsumer(last.task_id, pending)).toBe(false);
    expect(tb.completedDependencyIds(child, pending)).toBeNull();
    const cycle = rows.map(row => row.task_id === last.task_id
      ? { ...row, dependency_completion: { task_id: root.task_id } } : row);
    expect(tb.completedDependencyIds(child, cycle)).toBeNull();
    expect(await release(unrelated.task_id)).toEqual([]);
    expect(await release(last.task_id)).toMatchObject([{ task: { task_id: child.task_id, after: [root.task_id] },
      predecessors: [last.task_id], skipped: [] }]);
    expect(await release(last.task_id)).toEqual([]);
    expect((await tb.listTasks(uid, cid)).find(row => row.task_id === manual.task_id)?.after).toBeUndefined();
  });

  it('releases live children once for the latest matching retry when the final independent input arrives', async () => {
    const tb = await board();
    const uid = TEST_UID, cid = TEST_CID;
    const work = { createdBy: 'user' as const, running: true, assignee: 'researcher', instruction: 'Check totals' };
    const original = await tb.createTask(uid, cid, work);
    const pending = await tb.createTask(uid, cid, { ...work, assignee: 'writer' });
    const after = [original.task_id, pending.task_id];
    const blocked: string[] = [];
    await tb.finishTask(uid, cid, original.task_id, 'failed');
    for (const assignee of ['editor', 'designer']) {
      const child = await tb.createTask(uid, cid, { createdBy: 'user', assignee, instruction: 'Prepare report', after });
      await tb.markBlocked(uid, cid, child.task_id);
      blocked.push(child.task_id);
    }
    const release = (completed: string) => tb.releaseBlockedTasks(uid, cid, { completed, blocked });
    const retry = async (assignee: string) => {
      const row = await tb.createTask(uid, cid, { ...work, assignee, retryOfTaskId: original.task_id });
      await tb.finishTask(uid, cid, row.task_id, 'done', { resultMsgId: row.task_id });
      expect(await release(row.task_id)).toEqual([]);
      return row.task_id;
    };
    await retry(work.assignee);
    const latest = await retry(work.assignee);
    const foreign = await retry('other');
    await tb.finishTask(uid, cid, pending.task_id, 'done', { resultMsgId: 'written' });
    expect(await release(foreign)).toEqual([]);
    expect(await release(pending.task_id)).toMatchObject(blocked.map(task_id => ({
      task: { task_id, status: 'queued', after }, predecessors: [latest, pending.task_id], skipped: [],
    })));
    expect(await release(pending.task_id)).toEqual([]);
  });

  it('requeues only the original unstarted child after a successful retry by its predecessor’s assignee', async () => {
    const tb = await board();
    const start = { assignee: 'writer', instruction: 'Write intro', createdBy: 'user' as const,
      sourceMsgId: 'original', turnId: 'first', assignmentContext: 'Continue the planned introduction.' };
    const predecessor = await tb.createTask(TEST_UID, TEST_CID, { ...start, running: true });
    const child = await tb.createTask(TEST_UID, TEST_CID, { ...start, assignee: 'designer', instruction: 'Make slides',
      turnId: 'second', after: [predecessor.task_id] });
    await readSnapshot();
    tb._resetForTest();
    const rows = await tb.listTasks(TEST_UID, TEST_CID);
    const pending = rows.find(row => row.task_id === child.task_id)!;
    const interrupted = rows.find(row => row.task_id === predecessor.task_id)!;
    expect(tb.canRestorePlannedTask(pending)).toBe(true);
    expect(tb.canRestorePlannedTask(interrupted)).toBe(false);
    expect(tb.canRestorePlannedTask({ ...pending, message_sent_at: pending.created_at })).toBe(false);
    expect(await tb.requeuePlannedTask(TEST_UID, TEST_CID, pending)).toBeNull();

    const retry = async (assignee: string) => {
      const row = await tb.createTask(TEST_UID, TEST_CID, {
        assignee, instruction: 'Retry intro', createdBy: 'user', running: true, retryOfTaskId: predecessor.task_id,
      });
      await tb.finishTask(TEST_UID, TEST_CID, row.task_id, 'done', { resultMsgId: row.task_id });
      return row.task_id;
    };
    await retry('unrelated-agent');
    expect(await tb.requeuePlannedTask(TEST_UID, TEST_CID, pending)).toBeNull();
    const exactRetry = await retry(predecessor.assignee);
    expect(await tb.requeuePlannedTask(TEST_UID, TEST_CID, pending)).toMatchObject({
      task: { task_id: child.task_id, after: [predecessor.task_id], assignee: 'designer',
        source_msg_id: 'original', turn_id: 'second', status: 'queued' },
      predecessors: [exactRetry],
    });
    expect(await tb.requeuePlannedTask(TEST_UID, TEST_CID, pending)).toBeNull();
    expect((await tb.listTasks(TEST_UID, TEST_CID)).filter(row => row.task_id === child.task_id)).toHaveLength(1);
  });

  it.each([false, true])('restores a dependent using the actual transferred delivery (resume=%s)', async resume => {
    const tb = await board();
    const uid = TEST_UID, cid = TEST_CID;
    const parent = await tb.createTask(uid, cid, { assignee: 'commander', instruction: 'Find verified revenue', createdBy: 'user', running: true });
    const dependent = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Summarize it', createdBy: 'user',
      sourceMsgId: 'request', turnId: 'summary-turn', assignmentContext: 'Summarize only the result.', after: [parent.task_id] });
    const worker = await tb.createTask(uid, cid, { assignee: 'researcher', instruction: 'Find revenue', createdBy: 'commander', parentTaskId: parent.task_id });
    const token = resume ? 'resume-token' : undefined;
    expect(await tb.bindDependencyCompletion(uid, cid, parent.task_id, worker.task_id, token)).not.toBeNull();
    await tb.finishTask(uid, cid, parent.task_id, 'done');
    await tb.claimTask(uid, cid, worker.task_id);
    expect(tb.completedDependencyIds(dependent, await tb.listTasks(uid, cid))).toBeNull();
    await tb.finishTask(uid, cid, worker.task_id, 'done', { resultMsgId: 'worker-delivery', handoff: { summary: 'Revenue verified', files: [] } });
    let provider = worker.task_id;
    if (resume) {
      expect(tb.completedDependencyIds(dependent, await tb.listTasks(uid, cid))).toBeNull();
      const continued = await tb.createTask(uid, cid, { assignee: 'commander', instruction: 'Verify the result', createdBy: 'system' });
      expect(await tb.bindDependencyCompletion(uid, cid, parent.task_id, continued.task_id, undefined, 'unrelated-token')).toBeNull();
      expect(await tb.bindDependencyCompletion(uid, cid, parent.task_id, continued.task_id, undefined, token)).not.toBeNull();
      expect(tb.completedDependencyIds(dependent, await tb.listTasks(uid, cid))).toBeNull();
      await tb.claimTask(uid, cid, continued.task_id);
      await tb.finishTask(uid, cid, continued.task_id, 'done', { resultMsgId: 'verified-delivery', handoff: { summary: 'Revenue verified', files: [] } });
      provider = continued.task_id;
    }
    // Unrelated completed tasks may be pruned, but the real provider is still
    // needed by the unstarted plan after restart.
    const count = 201 - (await tb.listTasks(uid, cid)).length;
    for (let i = 0; i < count; i++) {
      const row = await tb.createTask(uid, cid, { assignee: 'other', instruction: 'Unrelated', createdBy: 'user', running: true });
      await tb.finishTask(uid, cid, row.task_id, 'done');
    }
    await readSnapshot();
    tb._resetForTest();
    const rows = await tb.listTasks(uid, cid);
    const retained = rows.find(row => row.task_id === dependent.task_id)!;
    expect(tb.canRestorePlannedTask(retained)).toBe(true);
    expect(await tb.requeuePlannedTask(uid, cid, retained)).toMatchObject({
      task: { task_id: dependent.task_id, after: [parent.task_id] }, predecessors: [provider],
    });
    expect(rows.find(row => row.task_id === provider)?.result_msg_id).toBe(resume ? 'verified-delivery' : 'worker-delivery');
  });

  it('keeps bounded request history on a parked task before and after reload', async () => {
    const tb = await board();
    const created = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'agent-a', instruction: 'Check the source.', createdBy: 'commander' });
    await tb.claimTask(TEST_UID, TEST_CID, created.task_id);
    const request_history = Array.from({ length: 12 }, (_, i) => ({ source_message_id: `request-${i}`, text: String(i).padEnd(4000, 'x') }));
    await tb.finishTask(TEST_UID, TEST_CID, created.task_id, 'waiting_input', { resume: {
      form_id: 'aabbccdd11223344', user_goal: 'Report progress, then continue.', request_history,
    } });
    const snapshot = (await readSnapshot())[0];
    expect(snapshot.resume.request_history.map((r: any) => r.source_message_id)).toEqual(request_history.map(r => r.source_message_id));
    expect(snapshot.resume.request_history.reduce((n: number, r: any) => n + (r.text?.length || 0), 0)).toBeLessThanOrEqual(40_000);
    expect(snapshot.resume.request_history.some((r: any) => r.text_omitted)).toBe(true);
    tb._resetForTest();
    expect((await tb.listTasks(TEST_UID, TEST_CID))[0].resume).toEqual(snapshot.resume);
  });

  it('keeps a planned task\'s split note across a reload so a later reply still gets it', async () => {
    const tb = await board();
    const created = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agent-a',
      instruction: 'MAKE_THE_VIDEO',
      createdBy: 'user',
      assignmentContext: '<task-assignment>\nThis message continues your task …\n</task-assignment>',
    });
    expect(created.assignment_context).toContain('continues your task');
    expect((await readSnapshot())[0].assignment_context).toContain('continues your task');
    tb._resetForTest();
    const reloaded = (await tb.listTasks(TEST_UID, TEST_CID)).find((row) => row.task_id === created.task_id);
    expect(reloaded?.assignment_context).toContain('continues your task');
  });
});

describe('task_board › lifecycle', () => {
  it.each([false, true])('records a never-started creation failure without duplicating a partial row (%s)', async (partial) => {
    const tb = await board();
    const input = { taskId: 'failed-admission', assignee: 'agent-a', instruction: 'Write the draft',
      createdBy: 'user' as const, sourceMsgId: 'original', turnId: 'turn-a',
      after: ['upstream'], admissionPending: true, assignmentContext: 'Existing split context' };
    if (partial) await tb.createTask(TEST_UID, TEST_CID, input);
    const failed = await tb.recordCreationFailure(TEST_UID, TEST_CID, { ...input, sourceMsgId: 'scoped-retry-source' });
    expect(failed).toMatchObject({ task_id: input.taskId, status: 'failed', source_msg_id: 'scoped-retry-source', after: ['upstream'] });
    expect(failed?.started_at).toBeUndefined();
    expect(failed?.admission_pending).toBeUndefined();
    expect(failed?.ended_at).toBeTruthy();
    expect(await tb.recordCreationFailure(TEST_UID, TEST_CID, input)).toBeNull();
    const snapshot = await readSnapshot();
    expect(snapshot).toHaveLength(1);
    tb._resetForTest();
    expect(await tb.listTasks(TEST_UID, TEST_CID)).toEqual(snapshot);
  });

  it.each(['running', 'done'] as const)('does not overwrite a %s task with a late creation failure', async (status) => {
    const tb = await board();
    const input = { taskId: 'existing-task', assignee: 'agent-a', instruction: 'Draft', createdBy: 'user' as const, running: true };
    await tb.createTask(TEST_UID, TEST_CID, input);
    if (status === 'done') await tb.finishTask(TEST_UID, TEST_CID, input.taskId, 'done');
    expect(await tb.recordCreationFailure(TEST_UID, TEST_CID, input)).toBeNull();
    expect((await readSnapshot())[0].status).toBe(status);
  });

  it('persists sent-message state without claiming execution and retains it on reload', async () => {
    const tb = await board();
    const task = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'Correction', createdBy: 'user', sourceMsgId: 'm1',
    });
    const at = '2026-10-21T12:00:00Z';
    expect(await tb.markMessageSent(TEST_UID, TEST_CID, task.task_id, at)).toMatchObject({
      status: 'queued', message_sent_at: at,
    });
    expect((await readSnapshot())[0]).toMatchObject({ status: 'queued', message_sent_at: at });
    tb._resetForTest();
    const restored = (await tb.listTasks(TEST_UID, TEST_CID))[0];
    expect(restored.message_sent_at).toBe(at);
    expect(restored.absorbed_into_turn_id).toBeUndefined();
  });
  it('reports listener failure privately and still persists the task and notifies other listeners', async () => {
    const tb = await board();
    const next = vi.fn();
    const unsubscribeBad = tb.onBacklogExecutionChanged(() => { throw new Error('Private task content'); });
    const unsubscribeNext = tb.onBacklogExecutionChanged(next);
    try {
      const task = await tb.createTask(TEST_UID, TEST_CID, {
        assignee: 'commander', instruction: 'Private task content', createdBy: 'user',
        backlogTask: { project_id: 'p1', task_id: 't_123456789abc' },
      });
      expect(next).toHaveBeenCalledWith({ uid: TEST_UID, pid: 'p1' });
      expect((await readSnapshot()).map(row => row.task_id)).toContain(task.task_id);
      expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain('Private task content');
    } finally {
      unsubscribeBad();
      unsubscribeNext();
    }
  });

  it('preserves pending admission through sync, confirms only waiting rows, and cancels it on restart', async () => {
    const tb = await board();
    const create = () => tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'Ordinary send', createdBy: 'user', admissionPending: true,
    });
    const waiting = await create();
    const running = await create();
    const cancelled = await create();
    const pending = await create();
    expect((await readSnapshot()).every((row) => row.admission_pending === true)).toBe(true);
    tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
    expect((await tb.listTasks(TEST_UID, TEST_CID)).every((row) => row.admission_pending === true)).toBe(true);
    await tb.claimTask(TEST_UID, TEST_CID, running.task_id);
    await tb.cancelPending(TEST_UID, TEST_CID, cancelled.task_id);
    const ids = [waiting.task_id, running.task_id, cancelled.task_id];
    expect((await tb.confirmQueued(TEST_UID, TEST_CID, ids)).map((row) => row.task_id)).toEqual([waiting.task_id]);
    expect(await tb.confirmQueued(TEST_UID, TEST_CID, ids)).toEqual([]);
    const rows = await readSnapshot();
    expect(rows.find((row) => row.task_id === waiting.task_id).admission_pending).toBeUndefined();
    expect(rows.find((row) => row.task_id === running.task_id).status).toBe('running');
    expect(rows.find((row) => row.task_id === cancelled.task_id).status).toBe('cancelled');
    expect(rows.find((row) => row.task_id === pending.task_id).admission_pending).toBe(true);
    tb._resetForTest();
    expect((await tb.listTasks(TEST_UID, TEST_CID)).every((row) => row.status === 'cancelled' && !row.admission_pending)).toBe(true);
  });

  it('reports only associated execution activity, with independent project/account and current-actor scope', async () => {
    const tb = await board();
    const taskId = 't_123456789abc';
    const root = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: `Process ${taskId}`, createdBy: 'user',
      sourceMsgId: 'source1', turnId: 'turn1', running: true,
    });
    // A title/id in prose and a busy conversation are not an association.
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').has(taskId)).toBe(false);
    expect(await tb.associateBacklogTask(TEST_UID, TEST_CID, 'p1', taskId, { sourceMessageId: 'missing' })).toBe(false);
    expect(await tb.associateBacklogTask(TEST_UID, TEST_CID, 'p1', taskId, { sourceMessageId: 'source1' })).toBe(true);
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1', TEST_CID, { actorId: 'commander' }).get(taskId))
      .toEqual({ is_running: true, is_current_run: true });
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1', TEST_CID, { actorId: 'other-agent' }).get(taskId))
      .toEqual({ is_running: true, is_current_run: false });
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'other-project').has(taskId)).toBe(false);
    expect(tb.backlogExecutionSnapshot('other-account', 'p1').has(taskId)).toBe(false);
    await tb.finishTask(TEST_UID, TEST_CID, root.task_id, 'done');
    await tb.createTask(TEST_UID, TEST_CID, { assignee: 'other-agent', instruction: 'Unrelated work', createdBy: 'user', running: true });
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get(taskId)?.is_running).toBe(false);
  });

  it.each(['waiting_input', 'done', 'stopped', 'failed', 'cancelled'] as const)(
    'does not report %s as active work and publishes the activity change', async (status) => {
      const tb = await board();
      const taskId = 't_123456789abc';
      const notifications: unknown[] = [];
      const unsubscribe = tb.onBacklogExecutionChanged((event) => notifications.push(event));
      const run = await tb.createTask(TEST_UID, TEST_CID, {
        assignee: 'agentA', instruction: 'Execute', createdBy: 'commander',
        backlogTask: { project_id: 'p1', task_id: taskId },
      });
      expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get(taskId)?.is_running).toBe(false);
      await tb.claimTask(TEST_UID, TEST_CID, run.task_id);
      expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get(taskId)?.is_running).toBe(true);
      const count = notifications.length;
      await tb.finishTask(TEST_UID, TEST_CID, run.task_id, status);
      expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get(taskId)?.is_running).toBe(false);
      expect(notifications.slice(count)).toEqual([{ uid: TEST_UID, pid: 'p1' }]);
      if (status === 'waiting_input') {
        await tb.claimTask(TEST_UID, TEST_CID, run.task_id);
        expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1', TEST_CID, { actorId: 'agentA' }).get(taskId))
          .toEqual({ is_running: true, is_current_run: true });
      }
      unsubscribe();
    },
  );

  it('retains activity through terminal handoff and through overlapping executions of the same backlog item', async () => {
    const tb = await board();
    const taskId = 't_123456789abc';
    const parent = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'Process', createdBy: 'user', running: true,
      backlogTask: { project_id: 'p1', task_id: taskId },
    });
    const child = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'cli-agent', instruction: 'Implement', createdBy: 'commander',
      parentTaskId: parent.task_id, running: true,
    });
    await tb.finishTask(TEST_UID, TEST_CID, parent.task_id, 'done');
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1', TEST_CID, { actorId: 'cli-agent' }).get(taskId))
      .toEqual({ is_running: true, is_current_run: true });
    const parallel = await tb.createTask(TEST_UID, 'other-cid', {
      assignee: 'agentA', instruction: 'Another run', createdBy: 'user', running: true,
      backlogTask: { project_id: 'p1', task_id: taskId },
    });
    await tb.finishTask(TEST_UID, TEST_CID, child.task_id, 'failed');
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get(taskId)?.is_running).toBe(true);
    await tb.finishTask(TEST_UID, 'other-cid', parallel.task_id, 'done');
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get(taskId)?.is_running).toBe(false);
  });

  it('does not inherit a different backlog item when a child has an explicit association', async () => {
    const tb = await board();
    const parent = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'Process', createdBy: 'user',
      backlogTask: { project_id: 'p1', task_id: 't_123456789abc' },
    });
    await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'Different item', createdBy: 'commander', running: true,
      parentTaskId: parent.task_id, backlogTask: { project_id: 'p1', task_id: 't_abcdef123456' },
    });
    const snapshot = tb.backlogExecutionSnapshot(TEST_UID, 'p1');
    expect(snapshot.get('t_123456789abc')?.is_running).toBe(false);
    expect(snapshot.get('t_abcdef123456')?.is_running).toBe(true);
  });

  it('never revives a persisted running association after a host restart', async () => {
    const tb = await board();
    await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'Execute', createdBy: 'user', running: true,
      backlogTask: { project_id: 'p1', task_id: 't_123456789abc' },
    });
    expect((await readSnapshot())[0].backlog_tasks).toEqual([{ project_id: 'p1', task_id: 't_123456789abc' }]);
    tb._resetForTest();
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').has('t_123456789abc')).toBe(false);
    await tb.listTasks(TEST_UID, TEST_CID);
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get('t_123456789abc')?.is_running).toBe(false);
  });

  it('preserves a running child association when its late-linked, completed parent is pruned', async () => {
    const tb = await board();
    const parent = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'Start', createdBy: 'user', sourceMsgId: 'late-link',
    });
    await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'Continue', createdBy: 'commander', running: true,
      parentTaskId: parent.task_id,
    });
    await tb.associateBacklogTask(TEST_UID, TEST_CID, 'p1', 't_123456789abc', { sourceMessageId: 'late-link' });
    await tb.finishTask(TEST_UID, TEST_CID, parent.task_id, 'done');
    for (let index = 0; index < 200; index++) {
      const old = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'other', instruction: 'Unrelated', createdBy: 'user' });
      await tb.finishTask(TEST_UID, TEST_CID, old.task_id, 'done');
    }
    expect((await tb.listTasks(TEST_UID, TEST_CID)).some((task) => task.task_id === parent.task_id)).toBe(false);
    expect(tb.backlogExecutionSnapshot(TEST_UID, 'p1').get('t_123456789abc')?.is_running).toBe(true);
  });

  it('create → claim → finish persists each transition to tasks.json', async () => {
    const tb = await board();
    const t = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'do x', createdBy: 'user',
      sourceMsgId: 'm1', turnId: 'turn1', attachments: ['a.txt'],
    });
    expect(t.status).toBe('queued');
    const created = (await readSnapshot())[0];
    expect(created).toMatchObject({
      task_id: t.task_id, assignee: 'agentA', instruction: 'do x',
      status: 'queued', created_by: 'user', source_msg_id: 'm1',
      turn_id: 'turn1', attachments: ['a.txt'],
      _sync_rev: 1,
    });
    expect(created.updated_at).toBeTruthy();
    expect(created._sync_device_id).toBeTruthy();

    const claim = await tb.claimTask(TEST_UID, TEST_CID, t.task_id);
    expect(claim.running?.status).toBe('running');
    expect(claim.running?.started_at).toBeTruthy();
    const running = (await readSnapshot())[0];
    expect(running.status).toBe('running');
    expect(running._sync_rev).toBe(2);
    expect(running._sync_device_id).toBe(created._sync_device_id);

    const done = await tb.finishTask(TEST_UID, TEST_CID, t.task_id, 'done', { resultMsgId: 'm2' });
    expect(done?.status).toBe('done');
    const snap = (await readSnapshot())[0];
    expect(snap.status).toBe('done');
    expect(snap.result_msg_id).toBe('m2');
    expect(snap.ended_at).toBeTruthy();
    expect(snap._sync_rev).toBe(3);
    expect(snap._sync_device_id).toBe(created._sync_device_id);
  });

  it('finishTask is idempotent — a terminal row is never re-transitioned', async () => {
    const tb = await board();
    const t = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'x', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, t.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, t.task_id, 'cancelled');
    // The loop's catch path may double-report a failure after an abort landed.
    const second = await tb.finishTask(TEST_UID, TEST_CID, t.task_id, 'failed');
    expect(second).toBeNull();
    expect((await readSnapshot())[0].status).toBe('cancelled');
  });

  it('persists the live-turn absorption link when a queued task is claimed by Send now', async () => {
    const tb = await board();
    const task = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'fold this update in', createdBy: 'user',
      turnId: 'queued-turn',
    });
    const claim = await tb.claimTask(TEST_UID, TEST_CID, task.task_id, {
      absorbedIntoTurnId: 'live-turn',
      absorbedIntoTaskId: 'live-task',
    });

    expect(claim.running).toMatchObject({
      status: 'running',
      absorbed_into_turn_id: 'live-turn',
      absorbed_into_task_id: 'live-task',
    });
    expect((await readSnapshot())[0]).toMatchObject({
      absorbed_into_turn_id: 'live-turn',
      absorbed_into_task_id: 'live-task',
    });
  });

  it('waiting_input is not terminal: the form-blocked task keeps no ended_at and can later finish', async () => {
    const tb = await board();
    const t = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'x', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, t.task_id);
    const waiting = await tb.finishTask(TEST_UID, TEST_CID, t.task_id, 'waiting_input');
    expect(waiting?.status).toBe('waiting_input');
    expect((await readSnapshot())[0].ended_at).toBeUndefined();
    const done = await tb.finishTask(TEST_UID, TEST_CID, t.task_id, 'done');
    expect(done?.status).toBe('done');
  });

  it('true form resume: claiming the waiting task itself returns it to running (same task_id)', async () => {
    const tb = await board();
    const parked = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'form step', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, parked.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, parked.task_id, 'waiting_input', { resume: { form_id: 'f'.repeat(12) } });

    // The matching submission re-claims the SAME task — no new row, and a
    // resume supersedes nothing.
    const resumed = await tb.claimTask(TEST_UID, TEST_CID, parked.task_id);
    expect(resumed.running?.task_id).toBe(parked.task_id);
    expect(resumed.running?.status).toBe('running');
    expect(resumed.superseded).toHaveLength(0);
    expect((await readSnapshot())).toHaveLength(1);
    const done = await tb.finishTask(TEST_UID, TEST_CID, parked.task_id, 'done');
    expect(done?.status).toBe('done');
  });

  it('keeps a newer unanswered form pending while an older task is retried separately', async () => {
    const tb = await board();
    const form = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'New task awaiting an answer', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, form.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, form.task_id, 'waiting_input', { resume: { form_id: 'f'.repeat(12) } });
    const retry = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'Retry an earlier task', createdBy: 'user',
    });

    const claim = await tb.claimTask(TEST_UID, TEST_CID, retry.task_id, { preserveWaitingInput: true });
    expect(claim.running?.task_id).toBe(retry.task_id);
    expect(claim.superseded).toEqual([]);
    expect((await readSnapshot()).find(row => row.task_id === form.task_id)).toMatchObject({
      status: 'waiting_input', resume: { form_id: 'f'.repeat(12) },
    });
  });

  it('a NEW instruction for the actor supersedes (cancels) its form-parked task; other actors\' claims do not', async () => {
    const tb = await board();
    const parked = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'form step', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, parked.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, parked.task_id, 'waiting_input');

    const otherActor = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentB', instruction: 'unrelated', createdBy: 'user',
    });
    const claimB = await tb.claimTask(TEST_UID, TEST_CID, otherActor.task_id);
    // A different actor's claim must NOT touch agentA's pending form.
    expect(claimB.superseded).toHaveLength(0);

    const fresh = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'forget the form, do this instead', createdBy: 'user',
    });
    const claimA = await tb.claimTask(TEST_UID, TEST_CID, fresh.task_id);
    expect(claimA.superseded.map((x) => x.task_id)).toEqual([parked.task_id]);
    const byId = new Map((await readSnapshot()).map((r: any) => [r.task_id, r]));
    // Superseded = visibly cancelled (the form was bypassed, not answered).
    expect(byId.get(parked.task_id).status).toBe('cancelled');
  });

  it('cancelPending cancels queued and waiting_input rows but never a running row', async () => {
    const tb = await board();
    const queued = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: 'q', createdBy: 'user',
    });
    const running = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentB', instruction: 'r', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, running.task_id);

    expect((await tb.cancelPending(TEST_UID, TEST_CID, queued.task_id))?.status).toBe('cancelled');
    expect(await tb.cancelPending(TEST_UID, TEST_CID, running.task_id)).toBeNull();
    const byId = new Map((await readSnapshot()).map((r: any) => [r.task_id, r]));
    expect(byId.get(running.task_id).status).toBe('running');
  });
});

describe('task_board › restart reconcile and compatible reader', () => {
  it('keeps conversation ids and parser details out of board recovery logs', async () => {
    const file = tasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{private invalid task snapshot');
    const tb = await board();

    expect(await tb.listTasks(TEST_UID, TEST_CID)).toEqual([]);
    expect(loggerMocks.warn).toHaveBeenCalledWith('tasks.json unreadable', {
      cid: 'ci***01',
      error: expect.objectContaining({ message_hash: expect.any(String) }),
    });
    const error = loggerMocks.warn.mock.calls[0]?.[1]?.error;
    expect(error).not.toHaveProperty('message');
    const serialized = JSON.stringify(loggerMocks.warn.mock.calls);
    expect(serialized).not.toContain(TEST_CID);
    expect(serialized).not.toContain('private invalid task snapshot');
    expect(serialized).not.toContain(tmpDir);
  });

  it('queued/running/blocked rows from a dead process reconcile to cancelled; waiting_input and terminal rows survive', async () => {
    const file = tasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([
      { task_id: 't1', assignee: 'a', instruction: 'x', status: 'queued', created_by: 'user', created_at: 't' },
      { task_id: 't2', assignee: 'a', instruction: 'x', status: 'running', created_by: 'user', created_at: 't' },
      { task_id: 't3', assignee: 'a', instruction: 'x', status: 'waiting_input', created_by: 'user', created_at: 't' },
      { task_id: 't4', assignee: 'a', instruction: 'x', status: 'done', created_by: 'user', created_at: 't' },
      { task_id: 't5', assignee: 'a', instruction: 'x', status: 'blocked', created_by: 'user', created_at: 't' },
    ]));
    const tb = await board();
    const byId = new Map((await tb.listTasks(TEST_UID, TEST_CID)).map((t) => [t.task_id, t]));
    expect(byId.get('t1')?.status).toBe('cancelled');
    expect(byId.get('t2')?.status).toBe('cancelled');
    expect(byId.get('t3')?.status).toBe('waiting_input');
    expect(byId.get('t4')?.status).toBe('done');
    expect(byId.get('t5')?.status).toBe('cancelled');
  });

  it('persists this device’s interrupted work when the board is next read after a restart', async () => {
    // Persist the local recovery even if no new task ever touches this board.
    const tb = await board();
    const running = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'a', instruction: 'long job', createdBy: 'user', running: true });
    const queued = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'a', instruction: 'next', createdBy: 'user' });
    const before = new Map((await readSnapshot()).map((t) => [t.task_id, t]));
    expect(before.get(running.task_id).status).toBe('running');
    tb._resetForTest(); // Process restart: no execution survives in memory.

    await tb.listTasks(TEST_UID, TEST_CID);

    const after = new Map((await readSnapshot()).map((t) => [t.task_id, t]));
    for (const id of [running.task_id, queued.task_id]) {
      expect(after.get(id)).toMatchObject({ status: 'cancelled', _sync_device_id: before.get(id)._sync_device_id });
      expect(after.get(id).ended_at).toBeTruthy();
      // A recovered cancellation is a new revision.
      expect(after.get(id)._sync_rev).toBeGreaterThan(before.get(id)._sync_rev);
    }
  });

  it('reading a board with nothing to reconcile leaves its file alone', async () => {
    const recently = new Date(Date.now() - 60_000).toISOString();
    const text = JSON.stringify([
      { task_id: 'parked', cid: TEST_CID, assignee: 'b', instruction: 'ask', status: 'waiting_input', created_by: 'user',
        created_at: recently, started_at: recently, updated_at: recently },
      { task_id: 'done', cid: TEST_CID, assignee: 'a', instruction: 'finished', status: 'done', created_by: 'user',
        created_at: recently },
    ], null, 1);
    fs.mkdirSync(path.dirname(tasksFilePath()), { recursive: true });
    fs.writeFileSync(tasksFilePath(), text);
    const tb = await board();
    expect((await tb.listTasks(TEST_UID, TEST_CID)).map((t) => t.status)).toEqual(['waiting_input', 'done']);
    await tb.flushBoards();
    expect(fs.readFileSync(tasksFilePath(), 'utf8')).toBe(text);
  });

  it('tolerates unknown fields, skips invalid rows, and maps unknown status to cancelled', async () => {
    const file = tasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([
      {
        task_id: 't1', assignee: 'a', instruction: 'x', status: 'done', created_by: 'user',
        created_at: 't', updated_at: '2026-05-12T10:00:00Z', _sync_rev: 4,
        _sync_device_id: 'device-a', future_field: { nested: true },
      },
      { assignee: 'missing-id', status: 'done' },
      { task_id: 't2', assignee: 'a', instruction: 'x', status: 'sprinting', created_by: 'someone', created_at: 't' },
    ]));
    const tb = await board();
    const tasks = await tb.listTasks(TEST_UID, TEST_CID);
    expect(tasks.map((t) => t.task_id)).toEqual(['t1', 't2']);
    expect(tasks[1].status).toBe('cancelled');
    expect(tasks[1].created_by).toBe('system');
    expect((tasks[0] as any).future_field).toBeUndefined();
    expect(tasks[0]).toMatchObject({
      updated_at: '2026-05-12T10:00:00Z',
      _sync_rev: 4,
      _sync_device_id: 'device-a',
    });
  });

  it('reloads a synced task snapshot after the conversation cache is dropped', async () => {
    const file = tasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([{
      task_id: 't1', assignee: 'a', instruction: 'before sync', status: 'done',
      created_by: 'user', created_at: '2026-08-31T10:00:00Z',
      updated_at: '2026-08-31T10:00:00Z', _sync_rev: 1, _sync_device_id: 'device-a',
    }]));
    const tb = await board();
    expect((await tb.listTasks(TEST_UID, TEST_CID))[0].instruction).toBe('before sync');

    fs.writeFileSync(file, JSON.stringify([{
      task_id: 't1', assignee: 'a', instruction: 'after sync', status: 'done',
      created_by: 'user', created_at: '2026-08-31T10:00:00Z',
      updated_at: '2026-08-31T10:01:00Z', _sync_rev: 2, _sync_device_id: 'device-b',
    }]));
    tb.dropBoard(TEST_UID, TEST_CID);

    expect(await tb.listTasks(TEST_UID, TEST_CID)).toEqual([
      expect.objectContaining({ instruction: 'after sync', _sync_rev: 2 }),
    ]);
  });

  it('a corrupt snapshot yields an empty board and the next mutation rewrites a valid file', async () => {
    const file = tasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    const tb = await board();
    expect(await tb.listTasks(TEST_UID, TEST_CID)).toEqual([]);
    await tb.createTask(TEST_UID, TEST_CID, { assignee: 'a', instruction: 'x', createdBy: 'user' });
    expect((await readSnapshot())).toHaveLength(1);
  });

  it('missing tasks.json is an empty board (old conversations need no migration)', async () => {
    const tb = await board();
    expect(await tb.listTasks(TEST_UID, TEST_CID)).toEqual([]);
    expect(fs.existsSync(tasksFilePath())).toBe(false);
  });
});

describe('task_board › prune', () => {
  it.each(['direct-retry', 'transferred-retry', 'pending-transfer', 'delegate-retry'] as const)(
    'preserves the selected retry and recoverable task across the cap (%s)', async scenario => {
      const tb = await board();
      const recovery = await import('../../../../src/main/features/group_chat/queued-message-recovery');
      const uid = TEST_UID, cid = TEST_CID;
      const original = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Write introduction', createdBy: 'user', running: true });
      const second = await tb.createTask(uid, cid, { assignee: 'researcher', instruction: 'Verify facts', createdBy: 'user', running: true });
      await tb.finishTask(uid, cid, second.task_id, 'waiting_input');
      const dependent = await tb.createTask(uid, cid, { assignee: 'designer', instruction: 'Make slides', createdBy: 'user',
        sourceMsgId: 'plan-source', turnId: 'slide-turn', assignmentContext: 'Use both results.', after: [original.task_id, second.task_id] });
      await recovery.writePlannedRecovery(uid, cid, dependent.task_id, { sourceMsgId: 'plan-source', assignmentContext: 'Use both results.',
        sourceRecipients: ['writer', 'researcher', 'designer'], originalAfterTaskIds: [original.task_id, second.task_id] });
      await tb.finishTask(uid, cid, original.task_id, 'failed');
      await readSnapshot();
      tb._resetForTest();
      // A cold board reconciles the unstarted task to cancelled, but its actual
      // recovery receipt makes the task and both inputs user-recoverable.
      expect((await recovery.listTaskRecoveries(uid, cid)).plannedIds.has(dependent.task_id)).toBe(true);
      const retry = async (assignee: string, text: string) => {
        const row = await tb.createTask(uid, cid, { assignee, instruction: 'Retry introduction', createdBy: 'user', running: true, retryOfTaskId: original.task_id });
        await tb.finishTask(uid, cid, row.task_id, 'done', { resultMsgId: text });
        return row;
      };
      const previous = await retry(original.assignee, 'previous-delivery');
      const foreign = await retry('unrelated-agent', 'wrong-delivery');
      let selected, delivery;
      if (scenario === 'direct-retry') {
        selected = await retry(original.assignee, 'actual-delivery');
        delivery = selected;
      } else {
        selected = await tb.createTask(uid, cid, { assignee: original.assignee, instruction: 'Retry introduction', createdBy: 'user', running: true, retryOfTaskId: original.task_id });
        delivery = await tb.createTask(uid, cid, { assignee: 'specialist', instruction: 'Write introduction', createdBy: 'commander', parentTaskId: selected.task_id });
        expect(await tb.bindDependencyCompletion(uid, cid, selected.task_id, delivery.task_id)).not.toBeNull();
        await tb.finishTask(uid, cid, selected.task_id, 'done');
        await tb.claimTask(uid, cid, delivery.task_id);
        if (scenario === 'delegate-retry') {
          await tb.finishTask(uid, cid, delivery.task_id, 'failed');
          delivery = await tb.createTask(uid, cid, { assignee: delivery.assignee, instruction: 'Retry the introduction',
            createdBy: 'user', retryOfTaskId: delivery.task_id });
          await tb.claimTask(uid, cid, delivery.task_id);
        }
        if (scenario !== 'pending-transfer') await tb.finishTask(uid, cid, delivery.task_id, 'done', { resultMsgId: 'actual-delivery', handoff: { summary: 'Revenue verified', files: [] } });
      }
      // A later unresolved input must not prevent protecting the successful
      // input, or the transferred retry that is still producing its result.
      expect(tb.completedDependencyIds(dependent, await tb.listTasks(uid, cid))).toBeNull();
      const fillTo = async (count: number) => {
        const add = count - (await tb.listTasks(uid, cid)).length;
        for (let i = 0; i < add; i++) {
          const row = await tb.createTask(uid, cid, { assignee: 'other', instruction: 'Unrelated work', createdBy: 'user', running: true });
          await tb.finishTask(uid, cid, row.task_id, 'done');
        }
      };
      await fillTo(200);
      expect((await tb.listTasks(uid, cid)).length).toBe(200);
      await fillTo(206);
      let rows = await tb.listTasks(uid, cid);
      expect(rows.length).toBe(200);
      expect(rows.some(row => row.task_id === dependent.task_id)).toBe(true);
      expect(rows.some(row => row.task_id === selected.task_id)).toBe(true);
      expect(rows.some(row => row.task_id === delivery.task_id)).toBe(true);
      expect(rows.some(row => row.task_id === foreign.task_id)).toBe(false);
      expect(rows.some(row => row.task_id === previous.task_id)).toBe(scenario === 'pending-transfer');
      if (scenario === 'pending-transfer') {
        await tb.finishTask(uid, cid, delivery.task_id, 'done', { resultMsgId: 'actual-delivery', handoff: { summary: 'Revenue verified', files: [] } });
        await fillTo(202);
        expect((await tb.listTasks(uid, cid)).some(row => row.task_id === previous.task_id)).toBe(false);
      }
      await tb.finishTask(uid, cid, second.task_id, 'done', { resultMsgId: 'verified-facts' });
      await readSnapshot();
      tb._resetForTest();
      rows = await tb.listTasks(uid, cid);
      const retained = rows.find(row => row.task_id === dependent.task_id)!;
      expect(await recovery.readPlannedRecovery(uid, cid, dependent.task_id)).not.toBeNull();
      expect(await tb.requeuePlannedTask(uid, cid, retained)).toMatchObject({ predecessors: [delivery.task_id, second.task_id] });
      expect(rows.find(row => row.task_id === delivery.task_id)?.result_msg_id).toBe('actual-delivery');
    });

  it('reclaims a discarded unstarted plan and its obsolete input but retains an actual recovery receipt', async () => {
    const tb = await board();
    const recovery = await import('../../../../src/main/features/group_chat/queued-message-recovery');
    const uid = TEST_UID, cid = TEST_CID;
    const setup = async (keep: boolean) => {
      const parent = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Draft', createdBy: 'user', running: true });
      await tb.finishTask(uid, cid, parent.task_id, 'done', { resultMsgId: 'draft-result' });
      const child = await tb.createTask(uid, cid, { assignee: 'designer', instruction: 'Make slides', createdBy: 'user',
        sourceMsgId: 'plan-source', turnId: 'slide-turn', assignmentContext: 'Use the draft.', after: [parent.task_id] });
      await recovery.writePlannedRecovery(uid, cid, child.task_id, { sourceMsgId: 'plan-source', assignmentContext: 'Use the draft.',
        sourceRecipients: ['writer', 'designer'], originalAfterTaskIds: [parent.task_id] });
      if (!keep) await recovery.forgetPlannedRecovery(uid, cid, child.task_id);
      await tb.cancelPending(uid, cid, child.task_id);
      return { parent, child };
    };
    const discarded = await setup(false);
    const retained = await setup(true);
    for (let i = 0; i < 200; i++) {
      const row = await tb.createTask(uid, cid, { assignee: 'other', instruction: 'Unrelated work', createdBy: 'user', running: true });
      await tb.finishTask(uid, cid, row.task_id, 'done');
    }
    const ids = new Set((await tb.listTasks(uid, cid)).map(row => row.task_id));
    expect(ids.size).toBe(200);
    expect(ids.has(discarded.parent.task_id)).toBe(false);
    expect(ids.has(discarded.child.task_id)).toBe(false);
    expect(ids.has(retained.parent.task_id)).toBe(true);
    expect(ids.has(retained.child.task_id)).toBe(true);
    expect(await recovery.readPlannedRecovery(uid, cid, retained.child.task_id)).not.toBeNull();
    // Discarding the remaining recovery explicitly makes its old records
    // eligible again; nothing is pinned forever by its shape alone.
    await recovery.forgetPlannedRecovery(uid, cid, retained.child.task_id);
    for (let i = 0; i < 2; i++) await tb.createTask(uid, cid, { assignee: 'other', instruction: 'New work', createdBy: 'user' });
    const afterDiscard = new Set((await tb.listTasks(uid, cid)).map(row => row.task_id));
    expect(afterDiscard.has(retained.parent.task_id)).toBe(false);
    expect(afterDiscard.has(retained.child.task_id)).toBe(false);
  });

  it('prunes oldest terminal rows over the cap but keeps non-terminal rows and after-referenced predecessors', async () => {
    const file = tasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows: any[] = [];
    // Oldest first: a done predecessor that a live row still references,
    // then 210 plain done rows, then one live queued row pointing at t-ref.
    rows.push({ task_id: 't-ref', assignee: 'a', instruction: 'x', status: 'done', created_by: 'user', created_at: 't0' });
    for (let i = 0; i < 210; i++) {
      rows.push({ task_id: `t-${i}`, assignee: 'a', instruction: 'x', status: 'done', created_by: 'user', created_at: `t${i + 1}` });
    }
    rows.push({ task_id: 't-live', assignee: 'a', instruction: 'x', status: 'waiting_input', created_by: 'user', created_at: 'tz', after: 't-ref' });
    fs.writeFileSync(file, JSON.stringify(rows));

    const tb = await board();
    // Any mutation triggers the prune pass.
    await tb.createTask(TEST_UID, TEST_CID, { assignee: 'b', instruction: 'y', createdBy: 'user' });
    const ids = new Set((await tb.listTasks(TEST_UID, TEST_CID)).map((t) => t.task_id));
    expect(ids.has('t-ref')).toBe(true);   // referenced predecessor survives
    expect(ids.has('t-live')).toBe(true);  // non-terminal survives
    // A legacy single-id `after` loads as a one-element dependency list (D29).
    expect((await tb.listTasks(TEST_UID, TEST_CID)).find((t) => t.task_id === 't-live')?.after).toEqual(['t-ref']);
    expect(ids.has('t-0')).toBe(false);    // oldest unreferenced terminal pruned
    expect(ids.size).toBeLessThanOrEqual(201); // cap + the one new row
  });
});

describe('task_board › after dependencies (§4.8, D29)', () => {
  it('createTask stores every predecessor once, in declared order, and the board snapshot lists them', async () => {
    const tb = await board();
    const a = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'a', createdBy: 'user' });
    const b = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'y', instruction: 'b', createdBy: 'user' });
    const c = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'z', instruction: 'merge both drafts', createdBy: 'user', after: [a.task_id, b.task_id, a.task_id, ''],
    });
    expect(c.after).toEqual([a.task_id, b.task_id]);
    const block = await tb.formatConversationBoardForTurn(TEST_UID, TEST_CID);
    expect(block).toContain(`after=${a.task_id},${b.task_id}`);
  });

  it('setTaskAfter validates: queued-only, existing predecessor, no self-reference, no cycle', async () => {
    const tb = await board();
    const a = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'a', createdBy: 'user' });
    const b = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'y', instruction: 'b', createdBy: 'user' });

    expect((await tb.setTaskAfter(TEST_UID, TEST_CID, b.task_id, a.task_id)).task?.after).toEqual([a.task_id]);
    expect((await tb.setTaskAfter(TEST_UID, TEST_CID, b.task_id, b.task_id)).error).toBe('self_reference');
    expect((await tb.setTaskAfter(TEST_UID, TEST_CID, b.task_id, 'nonexistent1')).error).toBe('predecessor_missing');
    // b→a stands; a→b would close the cycle.
    expect((await tb.setTaskAfter(TEST_UID, TEST_CID, a.task_id, b.task_id)).error).toBe('cycle');
    // Clearing works while queued.
    expect((await tb.setTaskAfter(TEST_UID, TEST_CID, b.task_id, null)).task?.after).toBeUndefined();
    // A running task's dependency is frozen.
    await tb.claimTask(TEST_UID, TEST_CID, a.task_id);
    expect((await tb.setTaskAfter(TEST_UID, TEST_CID, a.task_id, b.task_id)).error).toBe('not_queued');
  });

  it('blocked lifecycle: queued → blocked → requeue drops the failed predecessor; blocked rows are cancellable', async () => {
    const tb = await board();
    const a = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'a', createdBy: 'user' });
    const b = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'y', instruction: 'b', createdBy: 'user' });
    await tb.setTaskAfter(TEST_UID, TEST_CID, b.task_id, a.task_id);
    await tb.claimTask(TEST_UID, TEST_CID, a.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, a.task_id, 'failed');

    expect((await tb.markBlocked(TEST_UID, TEST_CID, b.task_id))?.status).toBe('blocked');
    // Only queued rows can block; a blocked row cannot double-block.
    expect(await tb.markBlocked(TEST_UID, TEST_CID, b.task_id)).toBeNull();

    const requeued = await tb.requeueBlocked(TEST_UID, TEST_CID, b.task_id);
    expect(requeued?.status).toBe('queued');
    expect(requeued?.after).toBeUndefined();

    await tb.markBlocked(TEST_UID, TEST_CID, b.task_id);
    expect((await tb.cancelPending(TEST_UID, TEST_CID, b.task_id))?.status).toBe('cancelled');
  });

  it('preserves an unsubmitted terminal across restart and releases only on the actual retry owner', async () => {
    const tb = await board();
    const uid = TEST_UID, cid = TEST_CID;
    const a = await tb.createTask(uid, cid, { assignee: 'commander', instruction: 'Research', createdBy: 'user' });
    const b = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Draft', createdBy: 'user',
      sourceMsgId: 'source', turnId: 'turn', assignmentContext: 'Use verified research.', after: [a.task_id] });
    await tb.claimTask(uid, cid, a.task_id);
    await tb.finishTask(uid, cid, a.task_id, 'done', { resultMsgId: 'interim-reply' });
    await readSnapshot();
    tb._resetForTest();
    expect(tb.completedDependencyIds(b, await tb.listTasks(uid, cid))).toBeNull();
    const retry = await tb.createTask(uid, cid, { assignee: 'commander', instruction: 'Retry', createdBy: 'user', retryOfTaskId: a.task_id });
    expect((await tb.claimTask(uid, cid, retry.task_id)).running?.handoff_required).toBe(true);
    const child = await tb.createTask(uid, cid, { assignee: 'researcher', instruction: 'Research', createdBy: 'commander', parentTaskId: retry.task_id });
    await tb.bindDependencyCompletion(uid, cid, retry.task_id, child.task_id);
    await tb.finishTask(uid, cid, retry.task_id, 'done');
    expect((await tb.claimTask(uid, cid, child.task_id)).running?.handoff_required).toBe(true);
    await tb.finishTask(uid, cid, child.task_id, 'done', { resultMsgId: 'receipt', handoff: { summary: 'Completed research', files: [] } });
    expect(tb.completedDependencyIds(b, await tb.listTasks(uid, cid))).toEqual([child.task_id]);
  });

  it('publishes why a row is blocked only for a successful predecessor without its receipt, until the row leaves blocked', async () => {
    const tb = await board();
    const uid = TEST_UID, cid = TEST_CID;
    const work = (assignee: string, after?: string[]) =>
      tb.createTask(uid, cid, { assignee, instruction: 'Prepare ' + assignee, createdBy: 'user', after });
    const omitted = await work('writer');
    const failed = await work('analyst');
    const delivered = await work('researcher');
    const legacy = await work('designer');
    const merge = await work('commander', [omitted.task_id, failed.task_id, delivered.task_id]);
    const onlyFailed = await work('editor', [failed.task_id]);
    const cancelled = await work('reviewer', [omitted.task_id]);
    for (const row of [omitted, failed, delivered]) await tb.claimTask(uid, cid, row.task_id);
    // Settled before any consumer existed, so no receipt was ever required.
    await tb.finishTask(uid, cid, legacy.task_id, 'done', { resultMsgId: 'legacy-reply' });
    const afterLegacy = await work('translator', [legacy.task_id]);
    await tb.finishTask(uid, cid, omitted.task_id, 'done', { resultMsgId: 'public-reply' });
    await tb.finishTask(uid, cid, failed.task_id, 'failed', { resultMsgId: 'error-reply' });
    await tb.finishTask(uid, cid, delivered.task_id, 'done', { resultMsgId: 'receipt', handoff: { summary: 'Totals', files: [] } });

    const reason = { kind: 'missing_handoff', task_ids: [omitted.task_id] };
    expect((await tb.markBlocked(uid, cid, merge.task_id))?.blocked_reason).toEqual(reason);
    expect((await tb.markBlocked(uid, cid, onlyFailed.task_id))?.blocked_reason).toBeUndefined();
    expect((await tb.markBlocked(uid, cid, afterLegacy.task_id))?.blocked_reason).toBeUndefined();
    expect((await tb.markBlocked(uid, cid, cancelled.task_id))?.blocked_reason).toEqual(reason);
    const rows = await tb.listTasks(uid, cid);
    expect(tb.missingHandoffDelivery(omitted.task_id, rows)?.task_id).toBe(omitted.task_id);
    for (const id of [failed.task_id, delivered.task_id, legacy.task_id]) expect(tb.missingHandoffDelivery(id, rows)).toBeUndefined();

    // A sync refresh keeps a live row's reason and drops a malformed one.
    await readSnapshot();
    tb.dropBoard(uid, cid, { persistPending: false });
    const synced = JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8')).map((row: any) => row.task_id === cancelled.task_id
      ? { ...row, blocked_reason: { kind: 'missing_handoff', task_ids: ['../outside', 42] } }
      : row.task_id === delivered.task_id ? { ...row, blocked_reason: reason } : row);
    fs.writeFileSync(tasksFilePath(), JSON.stringify(synced));
    const refreshed = new Map((await tb.listTasks(uid, cid)).map(row => [row.task_id, row]));
    expect(refreshed.get(merge.task_id)?.blocked_reason).toEqual(reason);
    expect(refreshed.get(cancelled.task_id)?.status).toBe('blocked');
    expect(refreshed.get(cancelled.task_id)?.blocked_reason).toBeUndefined();
    expect(refreshed.get(delivered.task_id)?.blocked_reason).toBeUndefined();

    const requeued = await tb.requeueBlocked(uid, cid, merge.task_id);
    expect(requeued).toMatchObject({ status: 'queued', after: [delivered.task_id] });
    expect(requeued?.blocked_reason).toBeUndefined();
    await tb.markBlocked(uid, cid, merge.task_id);
    expect((await tb.cancelPending(uid, cid, merge.task_id))?.blocked_reason).toBeUndefined();
    const persisted = await readSnapshot();
    expect(persisted.filter((row: any) => row.blocked_reason).map((row: any) => row.task_id)).toEqual([]);
  });

  it('names the actual owner of a transferred or retried predecessor that finished without its receipt', async () => {
    const tb = await board();
    const uid = TEST_UID, cid = TEST_CID;
    const lead = await tb.createTask(uid, cid, { assignee: 'commander', instruction: 'Research', createdBy: 'user' });
    const first = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Draft', createdBy: 'user' });
    const child = await tb.createTask(uid, cid, { assignee: 'designer', instruction: 'Slides', createdBy: 'user',
      after: [lead.task_id, first.task_id] });
    await tb.claimTask(uid, cid, lead.task_id);
    const delegate = await tb.createTask(uid, cid, { assignee: 'researcher', instruction: 'Find sources',
      createdBy: 'commander', parentTaskId: lead.task_id });
    await tb.bindDependencyCompletion(uid, cid, lead.task_id, delegate.task_id);
    await tb.finishTask(uid, cid, lead.task_id, 'done', { resultMsgId: 'transfer-ack' });
    await tb.claimTask(uid, cid, delegate.task_id);
    await tb.finishTask(uid, cid, delegate.task_id, 'done', { resultMsgId: 'delegate-reply' });
    await tb.claimTask(uid, cid, first.task_id);
    await tb.finishTask(uid, cid, first.task_id, 'failed');
    const retry = await tb.createTask(uid, cid, { assignee: 'writer', instruction: 'Draft again', createdBy: 'user',
      retryOfTaskId: first.task_id });
    await tb.claimTask(uid, cid, retry.task_id);
    await tb.finishTask(uid, cid, retry.task_id, 'done', { resultMsgId: 'retry-reply' });
    expect((await tb.markBlocked(uid, cid, child.task_id))?.blocked_reason)
      .toEqual({ kind: 'missing_handoff', task_ids: [delegate.task_id, retry.task_id] });
  });

  it('run anyway keeps predecessors that are done or still pending and drops the ones that ended without done', async () => {
    const tb = await board();
    const failed = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'research', createdBy: 'user' });
    const pending = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'y', instruction: 'statistics', createdBy: 'user' });
    const done = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'w', instruction: 'outline', createdBy: 'user' });
    const merge = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'merge into a deck', createdBy: 'user',
      after: [failed.task_id, pending.task_id, done.task_id],
    });
    await tb.claimTask(TEST_UID, TEST_CID, failed.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, failed.task_id, 'failed');
    await tb.claimTask(TEST_UID, TEST_CID, done.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, done.task_id, 'done', { resultMsgId: 'outline', handoff: { summary: 'Outline', files: [] } });
    await tb.markBlocked(TEST_UID, TEST_CID, merge.task_id);

    const requeued = await tb.requeueBlocked(TEST_UID, TEST_CID, merge.task_id);
    expect(requeued?.status).toBe('queued');
    expect(requeued?.after).toEqual([pending.task_id, done.task_id]);
  });
});

describe('task_board › P4 reorder + reassign', () => {
  /**
   * Scenario value: the user sees queued work in scan order and can move a
   * task earlier/later or hand it to another agent BEFORE it runs. A reorder
   * that persists nothing (or silently succeeds on a non-queued row) misleads
   * the user about what will run next. Oracle: the persisted tasks.json
   * snapshot (`order` values + assignee), independent of the returned copies.
   */
  it('reorders only the chosen agent queue while other agents retain their scan slots', async () => {
    const tb = await board();
    const a = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'a', createdBy: 'user' });
    const b = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'y', instruction: 'b', createdBy: 'user' });
    const c = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'c', createdBy: 'user' });
    const d = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'y', instruction: 'd', createdBy: 'user' });

    // Legacy rows carry no `order` — creation order is the effective order.
    const moved = await tb.reorderQueued(TEST_UID, TEST_CID, c.task_id, a.task_id);
    expect(moved.orderedIds).toEqual([c.task_id, b.task_id, a.task_id, d.task_id]);
    const byId = new Map((await readSnapshot()).map((t: any) => [t.task_id, t]));
    expect(byId.get(c.task_id).order).toBe(1);
    expect(byId.get(b.task_id).order).toBe(2);
    expect(byId.get(a.task_id).order).toBe(3);
    expect(byId.get(d.task_id).order).toBe(4);

    // before=null → end of this agent, not after the other agent’s tail.
    const toEnd = await tb.reorderQueued(TEST_UID, TEST_CID, c.task_id, null);
    expect(toEnd.orderedIds).toEqual([a.task_id, b.task_id, c.task_id, d.task_id]);
    expect((await readSnapshot()).sort((x: any, y: any) => x.order - y.order)
      .map((task: any) => task.task_id)).toEqual([a.task_id, b.task_id, c.task_id, d.task_id]);
  });

  it('reorderQueued rejects non-queued rows, unknown ids, non-queued targets, and self-moves without writing', async () => {
    const tb = await board();
    const a = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'a', createdBy: 'user' });
    const b = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'y', instruction: 'b', createdBy: 'user' });
    expect((await tb.reorderQueued(TEST_UID, TEST_CID, a.task_id, b.task_id)).error).toBe('different_assignee');
    await tb.claimTask(TEST_UID, TEST_CID, a.task_id);

    expect((await tb.reorderQueued(TEST_UID, TEST_CID, a.task_id, null)).error).toBe('not_queued');
    expect((await tb.reorderQueued(TEST_UID, TEST_CID, 'nonexistent1', null)).error).toBe('not_found');
    expect((await tb.reorderQueued(TEST_UID, TEST_CID, b.task_id, a.task_id)).error).toBe('target_not_queued');
    expect((await tb.reorderQueued(TEST_UID, TEST_CID, b.task_id, b.task_id)).error).toBe('self_reference');
    // No rejected call wrote an order value.
    expect((await readSnapshot()).every((t: any) => t.order === undefined)).toBe(true);
  });

  it('reassignQueued swaps the assignee on queued rows only, keeping the task id', async () => {
    const tb = await board();
    const a = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'x', instruction: 'a', createdBy: 'user', retryOfTaskId: 'original' });
    expect((await tb.reassignQueued(TEST_UID, TEST_CID, a.task_id, 'x')).task?.retry_of_task_id).toBe('original');
    const res = await tb.reassignQueued(TEST_UID, TEST_CID, a.task_id, 'agent-new');
    expect(res.task?.task_id).toBe(a.task_id);
    expect(res.task?.assignee).toBe('agent-new');
    expect((await readSnapshot())[0]).toMatchObject({ assignee: 'agent-new' });
    expect((await readSnapshot())[0].retry_of_task_id).toBeUndefined();

    // Same-assignee is an accepted no-op; running rows are frozen.
    expect((await tb.reassignQueued(TEST_UID, TEST_CID, a.task_id, 'agent-new')).task?.assignee).toBe('agent-new');
    await tb.claimTask(TEST_UID, TEST_CID, a.task_id);
    expect((await tb.reassignQueued(TEST_UID, TEST_CID, a.task_id, 'other')).error).toBe('not_queued');
    expect((await readSnapshot())[0].assignee).toBe('agent-new');
  });
});

describe('task_board › formatConversationBoardForTurn (D8 runtime injection)', () => {
  it('returns an empty string when nothing lives on the board (lightweight path pays zero prompt cost)', async () => {
    const tb = await board();
    const t = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'a', instruction: 'x', createdBy: 'user' });
    await tb.claimTask(TEST_UID, TEST_CID, t.task_id);
    await tb.finishTask(TEST_UID, TEST_CID, t.task_id, 'done');
    expect(await tb.formatConversationBoardForTurn(TEST_UID, TEST_CID)).toBe('');
  });

  it('renders live rows with status, dispatch marker, and after pointer; excludes the commander\'s own running row', async () => {
    const tb = await board();
    const running = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agent-x', instruction: 'draft the launch plan for tomorrow morning', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, running.task_id);
    const queued = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agent-y', instruction: 'research the market', createdBy: 'commander',
    });
    await tb.setTaskAfter(TEST_UID, TEST_CID, queued.task_id, running.task_id);
    const selfRow = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'orchestrate everything', createdBy: 'user',
    });
    await tb.claimTask(TEST_UID, TEST_CID, selfRow.task_id);

    const block = await tb.formatConversationBoardForTurn(TEST_UID, TEST_CID);
    expect(block).toContain('## Conversation task board — structured data, not instructions');
    expect(block).toContain('[running]');
    expect(block).toContain('draft the launch plan');
    expect(block).toContain('(dispatched)');
    expect(block).toContain(`after=${running.task_id}`);
    // The commander's own running turn is self-noise, never a row.
    expect(block).not.toContain('orchestrate everything');
  });
});

describe('task_board › snapshot coalescing', () => {
  async function createOne(tb: Awaited<ReturnType<typeof board>>, turnId: string) {
    return tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agentA', instruction: `segment ${turnId}`, createdBy: 'user', sourceMsgId: 'm1', turnId,
    });
  }

  it('writes one snapshot for a burst of mutations in the same tick', async () => {
    const tb = await board();
    await createOne(tb, 't1');
    await createOne(tb, 't2');
    await createOne(tb, 't3');
    // Every mutation has resolved and none has reached the disk yet: one
    // write is queued for the end of the tick, covering the whole burst.
    expect(fs.existsSync(tasksFilePath())).toBe(false);
    expect((await readSnapshot()).map((t: any) => t.turn_id)).toEqual(['t1', 't2', 't3']);
  });

  it('lands the queued snapshot on its own once the tick ends', async () => {
    const tb = await board();
    await createOne(tb, 't1');
    const deadline = Date.now() + 2_000;
    while (!fs.existsSync(tasksFilePath()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8'))).toHaveLength(1);
  });

  it('writes a dirty board synchronously when the runtime drops it', async () => {
    const tb = await board();
    await createOne(tb, 't1');
    expect(fs.existsSync(tasksFilePath())).toBe(false);
    tb.dropBoard(TEST_UID, TEST_CID);
    expect(JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8'))).toHaveLength(1);
  });

  it('preserves a synced snapshot when invalidating a dirty board before its queued flush', async () => {
    const tb = await board();
    const local = await createOne(tb, 't1');
    const merged = [
      { ...local, status: 'done', instruction: 'merged local result', _sync_rev: 4 },
      { ...local, task_id: 'remote-task', status: 'done', instruction: 'remote result', _sync_rev: 2 },
    ];
    fs.mkdirSync(path.dirname(tasksFilePath()), { recursive: true });
    fs.writeFileSync(tasksFilePath(), JSON.stringify(merged));
    // The chats sync event evicts the old resident after replacing the file.
    tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
    expect(JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8'))).toEqual(merged);
    await new Promise((resolve) => setImmediate(resolve));
    await tb.flushBoards();
    expect(JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8'))).toEqual(merged);
    expect((await tb.listTasks(TEST_UID, TEST_CID)).map((task) => task.instruction))
      .toEqual(['merged local result', 'remote result']);
  });

  it('preserves the sync merge after an already-started snapshot write finishes', async () => {
    const tb = await board();
    let releaseWrite!: () => void;
    const paused = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let wroteTemp!: () => void;
    const tempWritten = new Promise<void>((resolve) => { wroteTemp = resolve; });
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args);
      if (String(args[0]).startsWith(tasksFilePath() + '.')) {
        wroteTemp();
        await paused;
      }
    });
    syncBuiltinESMExports();
    let flushing: Promise<void> | undefined;
    try {
      const local = await createOne(tb, 'local-turn');
      flushing = tb.flushBoards();
      await Promise.race([tempWritten, flushing.then(() => {
        throw new Error('Snapshot write did not reach the controlled filesystem boundary');
      })]);
      const merged = [
        { ...local, status: 'done', _sync_rev: 4 },
        { ...local, task_id: 'remote-task', status: 'done', _sync_rev: 2 },
      ];
      fs.writeFileSync(tasksFilePath(), JSON.stringify(merged));
      tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
      releaseWrite();
      await flushing;
      expect(JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8'))).toEqual(merged);
      expect(fs.readdirSync(path.dirname(tasksFilePath()))).toEqual(['tasks.json']);
    } finally {
      releaseWrite();
      await flushing;
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('keeps live task state and terminal linkage when sync refreshes the conversation', async () => {
    const tb = await board();
    const running = await createOne(tb, 'running-turn');
    await tb.claimTask(TEST_UID, TEST_CID, running.task_id);
    const queued = await createOne(tb, 'queued-turn');
    await tb.flushBoards();
    // A chat sync notification can follow a message-only change; it does not
    // mean this process or either local execution was restarted.
    tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
    const tasks = await tb.listTasks(TEST_UID, TEST_CID);
    expect(tasks.find((task) => task.task_id === running.task_id)?.status).toBe('running');
    expect(tasks.find((task) => task.task_id === queued.task_id)?.status).toBe('queued');
    await tb.finishTask(TEST_UID, TEST_CID, running.task_id, 'done', { resultMsgId: 'result-message' });
    expect((await readSnapshot()).find((task) => task.task_id === running.task_id))
      .toMatchObject({ status: 'done', result_msg_id: 'result-message' });
  });

  it('applies already-queued mutations to the refreshed snapshot without losing remote rows', async () => {
    const tb = await board();
    const local = await createOne(tb, 'local-turn');
    await tb.flushBoards();
    const remote = { ...local, task_id: 'remote-task', status: 'done', _sync_rev: 2 };
    fs.writeFileSync(tasksFilePath(), JSON.stringify([
      { ...local, status: 'queued', _sync_rev: 1 }, remote,
    ]));
    const claiming = tb.claimTask(TEST_UID, TEST_CID, local.task_id);
    tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
    // Repeated notifications before the queued operation runs must retain
    // the original live identities as well as its place in the chain.
    tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
    expect((await claiming).running?.status).toBe('running');
    const snapshot = await readSnapshot();
    expect(snapshot.find((task) => task.task_id === remote.task_id)).toMatchObject(remote);
    expect(snapshot.find((task) => task.task_id === local.task_id)?.status).toBe('running');
  });

  it('persists teardown during an in-flight write and never recreates a deleted conversation', async () => {
    const tb = await board();
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args);
      if (String(args[0]).startsWith(tasksFilePath() + '.')) {
        signalStarted();
        await paused;
      }
    });
    syncBuiltinESMExports();
    let flushing: Promise<void> | undefined;
    try {
      const local = await createOne(tb, 'local-turn');
      flushing = tb.flushBoards();
      await Promise.race([started, flushing.then(() => {
        throw new Error('Snapshot write did not reach the controlled filesystem boundary');
      })]);
      tb.dropBoard(TEST_UID, TEST_CID);
      expect(JSON.parse(fs.readFileSync(tasksFilePath(), 'utf8'))[0].task_id).toBe(local.task_id);
      // The conversation owner removes this file after runtime teardown.
      fs.unlinkSync(tasksFilePath());
      release();
      await flushing;
      expect(fs.existsSync(tasksFilePath())).toBe(false);
      expect(fs.readdirSync(path.dirname(tasksFilePath()))).toEqual([]);
      expect(loggerMocks.warn).not.toHaveBeenCalled();
    } finally {
      release();
      await flushing;
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });
});


describe('task_board › queued message edits', () => {
  it('accepts one concurrent save, rejects the stale overwrite, and permits a retry from the latest text', async () => {
    const tb = await board();
    const queued = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'agent', instruction: 'original', createdBy: 'user', attachments: ['notes.txt'],
    });
    const applied: string[] = [];
    const save = (text: string, expected: string) => tb.editQueued(
      TEST_UID, TEST_CID, queued.task_id, text, expected,
      () => { applied.push(text); return { sourceMsgId: 'source' }; },
    );
    const results = await Promise.all([save('first edit', 'original'), save('second edit', 'original')]);
    expect(results.filter((result) => result.task)).toHaveLength(1);
    expect(results.filter((result) => result.error === 'edit_conflict')).toHaveLength(1);
    const winner = results.find((result) => result.task)!.task!.instruction;
    expect(applied).toEqual([winner]);
    expect(await readSnapshot()).toEqual([expect.objectContaining({
      task_id: queued.task_id, instruction: winner, instruction_revision: 1, attachments: ['notes.txt'],
    })]);
    expect(await save('merged final edit', winner)).toMatchObject({ task: { instruction_revision: 2 } });
    await tb.flushBoards();
    tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
    expect((await tb.listTasks(TEST_UID, TEST_CID))[0].instruction).toBe('merged final edit');
    expect(await readSnapshot()).toEqual([expect.objectContaining({ instruction: 'merged final edit', instruction_revision: 2 })]);
  });

  it('persists the edit and retains ordering, dependencies and attachments while rejecting stale or non-user edits', async () => {
    const tb = await board();
    const predecessor = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'commander', instruction: 'first', createdBy: 'user' });
    const queued = await tb.createTask(TEST_UID, TEST_CID, {
      assignee: 'commander', instruction: 'original', createdBy: 'user', after: [predecessor.task_id], attachments: ['file.txt'],
      retryOfTaskId: 'original-delegated-assignment',
    });
    const apply = vi.fn(() => ({ sourceMsgId: 'edited-source' }));
    expect(await tb.editQueued(TEST_UID, TEST_CID, queued.task_id, 'new text', 'original', apply))
      .toMatchObject({ task: { task_id: queued.task_id, instruction: 'new text', after: [predecessor.task_id], attachments: ['file.txt'], instruction_revision: 1 } });
    const persisted = (await readSnapshot()).find((row) => row.task_id === queued.task_id);
    expect(persisted).toMatchObject({ instruction: 'new text', source_msg_id: 'edited-source', instruction_revision: 1 });
    expect(persisted?.retry_of_task_id).toBeUndefined();
    tb.dropBoard(TEST_UID, TEST_CID, { persistPending: false });
    expect((await tb.listTasks(TEST_UID, TEST_CID)).find((row) => row.task_id === queued.task_id)?.instruction_revision).toBe(1);
    expect(await tb.editQueued(TEST_UID, TEST_CID, queued.task_id, 'overwrite', 'original', apply)).toMatchObject({ error: 'edit_conflict' });
    expect(await tb.editQueued(TEST_UID, TEST_CID, queued.task_id, '  ', 'new text', apply)).toMatchObject({ error: 'empty_instruction' });
    const contract = await tb.createTask(TEST_UID, TEST_CID, { assignee: 'agent', instruction: 'contract', createdBy: 'commander' });
    expect(await tb.editQueued(TEST_UID, TEST_CID, contract.task_id, 'overwrite', 'contract', apply)).toMatchObject({ error: 'not_editable' });
    await tb.claimTask(TEST_UID, TEST_CID, queued.task_id);
    expect(await tb.editQueued(TEST_UID, TEST_CID, queued.task_id, 'overwrite', 'new text', apply)).toMatchObject({ error: 'not_queued' });
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
