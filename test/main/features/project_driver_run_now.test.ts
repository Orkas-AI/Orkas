import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

import type { TaskStatus } from '../../../src/main/features/project_tasks';

const driverLogs = vi.hoisted(() => [] as unknown[][]);
vi.mock('../../../src/main/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/logger')>();
  return { ...actual, createLogger: (scope: string) => scope === 'project-driver-runner'
    ? Object.fromEntries(['info', 'warn', 'error', 'debug'].map(level => [level, (...args: unknown[]) => driverLogs.push([level, ...args])]))
    : actual.createLogger(scope) };
});

// runTaskNow dispatches through the real conversation/bus modules (no injection
// seam like advanceProjectIfDue), so mock those; todo_tasks runs for real
// against a tmp workspace so the status transition + guards are exercised.
vi.mock('../../../src/main/features/chats', () => ({
  createConversation: vi.fn(async () => ({ conversation_id: 'c_run' })),
  deleteConversation: vi.fn(async () => {}),
  // No existing conversation by default: a to-do's link points nowhere.
  getBoundTaskConversation: vi.fn(async () => null),
}));
vi.mock('../../../src/main/features/group_chat', () => ({
  send: vi.fn(async () => ({ ok: true })),
  setFloor: vi.fn(async () => ({ ok: true })),
  validateFloor: vi.fn(async () => ({ ok: true, ids: ['commander'] })),
  busIsQuiescent: vi.fn(() => true),
}));
vi.mock('../../../src/main/features/users', () => ({
  getActiveUserId: vi.fn(() => 'uRUNNOW'), hasActiveUser: () => true,
}));
vi.mock('../../../src/main/features/agents', () => ({
  listAgentSummaries: vi.fn(async () => [{ agent_id: 'a_owner', name: 'Owner', enabled: true }]),
}));
vi.mock('../../../src/main/features/projects', () => {
  const getBindings = vi.fn(async (..._args: unknown[]) => ({ agents: ['a_owner'], skills: [] }));
  // Project availability = added Agents plus built-ins; by default these
  // fixtures have no built-in, so it follows the added Agents.
  const availableProjectAgentIds = vi.fn(async (...args: unknown[]) => (await getBindings(...args)).agents);
  return {
    projectExists: vi.fn(async () => true),
    getProject: vi.fn(async () => ({ project_id: 'p_112233445566', owner_uid: 'uRUNNOW' })),
    getBindings,
    availableProjectAgentIds,
    isAgentAvailableInProject: vi.fn(async (uid: string, pid: string, id: string) =>
      (await availableProjectAgentIds(uid, pid)).includes(id)),
    listProjects: vi.fn(async () => []),
  };
});

import * as chats from '../../../src/main/features/chats';
import * as groupChat from '../../../src/main/features/group_chat';
import * as agents from '../../../src/main/features/agents';
import * as projects from '../../../src/main/features/projects';
import * as users from '../../../src/main/features/users';
import * as config from '../../../src/main/features/config';
import * as runner from '../../../src/main/features/project_driver_runner';
import * as projectTasks from '../../../src/main/features/project_tasks';
import * as driver from '../../../src/main/features/project_driver';
import { projectDir, projectTaskAttachmentsDir, projectTaskFile, userTasksDir } from '../../../src/main/paths';

let tmpDir: string;
let prevWs: string | undefined;
const UID = 'uRUNNOW';
const PID = 'p_112233445566';

beforeEach(async () => {
  driverLogs.length = 0;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-runnow-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  // paths.ts captures the suite workspace root at module load, so changing the
  // env above cannot isolate this statically imported feature. Clear the real
  // project fixture instead; otherwise a prior test's progress task is
  // title-deduplicated into the next test.
  fs.rmSync(projectDir(UID, PID), { recursive: true, force: true });
  fs.rmSync(userTasksDir(UID), { recursive: true, force: true });
  vi.mocked(chats.createConversation).mockResolvedValue({ conversation_id: 'c_run' } as never);
  vi.mocked(chats.deleteConversation).mockResolvedValue(undefined as never);
  vi.mocked(chats.getBoundTaskConversation).mockResolvedValue(null as never);
  vi.mocked(groupChat.busIsQuiescent).mockReturnValue(true);
  vi.mocked(groupChat.send).mockResolvedValue({ ok: true } as never);
  vi.mocked(groupChat.setFloor).mockResolvedValue({ ok: true } as never);
  vi.mocked(groupChat.validateFloor).mockResolvedValue({ ok: true, ids: ['commander'] });
  vi.mocked(users.getActiveUserId).mockReturnValue(UID);
  config.setLanguage('en');
  vi.mocked(projects.getBindings).mockResolvedValue({ agents: ['a_owner'], skills: [] } as never);
  vi.mocked(projects.availableProjectAgentIds).mockImplementation(async (uid: string, pid: string) =>
    (await projects.getBindings(uid, pid)).agents);
  vi.mocked(agents.listAgentSummaries).mockResolvedValue([{ agent_id: 'a_owner', name: 'Owner', enabled: true }] as never);
  await driver.writeConfig(UID, PID, { enabled: true });
  await driver.writeConfig(UID, '', { enabled: true });
  // Driver bookkeeping is machine-local, outside the cleared cloud task roots.
  await driver.writeState(UID, PID, {});
  await driver.writeState(UID, '', {});
});
afterEach(() => {
  vi.restoreAllMocks();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(projectDir(UID, PID), { recursive: true, force: true });
  fs.rmSync(userTasksDir(UID), { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function seedTask(over: {
  owner?: string; ownerId?: string; status?: TaskStatus; title?: string; originCid?: string;
} = {}) {
  const r = await projectTasks.createTask(UID, PID, {
    title: over.title || 'Ship the thing',
    created_by: 'user',
    ...(over.owner ? { owner_agent: over.owner } : {}),
    ...(over.ownerId ? { owner_agent_id: over.ownerId } : {}),
    ...(over.status ? { status: over.status } : {}),
    ...(over.originCid ? { origin_cid: over.originCid } : {}),
  });
  if (!r.ok) throw new Error('seed failed: ' + (r as { error: string }).error);
  return r.task;
}

describe('project_driver_runner › runTaskNow', () => {
  it('starts immediately and tells the model which to-do attachment was unavailable', async () => {
    const task = await seedTask({ title: 'Compare the quote with the signed instructions' });
    const available = 'quote.txt';
    const unavailable = 'signed-instructions.txt';
    for (const name of [available, unavailable]) {
      expect(await projectTasks.uploadTaskAttachment(UID, PID, task.id, name, Buffer.from(name))).toMatchObject({ ok: true });
    }
    const missingFile = path.join(projectTaskAttachmentsDir(UID, PID, task.id), unavailable);
    fs.unlinkSync(missingFile);
    expect((await projectTasks.getTask(UID, PID, task.id))?.attachments).toEqual([available, unavailable]);

    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: true });
    const sent = vi.mocked(groupChat.send).mock.calls[0][0];
    expect(sent.attachments).toEqual([available]);
    expect(sent.model_text).toContain(unavailable);
    expect(sent.model_text).not.toContain(available);
    expect(sent.text).toBe(task.content);
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('progress');

    fs.writeFileSync(missingFile, 'Now available locally');
    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: true });
    const resumed = vi.mocked(groupChat.send).mock.calls[1][0];
    expect(resumed.attachments).toEqual([available, unavailable]);
    expect(resumed.model_text).not.toContain(unavailable);
  });

  it('skips a to-do awaiting its attachment without spending an advance, then starts it when available', async () => {
    const waiting = await seedTask({ title: 'Review the contract' });
    const name = 'contract.txt';
    expect(await projectTasks.uploadTaskAttachment(UID, PID, waiting.id, name, Buffer.from('Contract'))).toMatchObject({ ok: true });
    const missingFile = path.join(projectTaskAttachmentsDir(UID, PID, waiting.id), name);
    fs.unlinkSync(missingFile);
    let now = Date.now();
    const tick = () => runner.advanceProjectIfDue(UID, PID, {
      now: () => now,
      readBacklog: projectTasks.listTaskSnapshot,
      isQuiescent: () => true,
      advance: runner.advance,
    });

    expect(await tick()).toBe('no_actionable_task');
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect((await driver.readState(UID, PID)).advance_count).toBe(0);

    const ready = await seedTask({ title: 'Summarize the meeting' });
    expect(await tick()).toBe('advanced');
    expect(vi.mocked(groupChat.send).mock.calls[0][0].text).toBe(ready.content);
    expect((await projectTasks.getTask(UID, PID, waiting.id))?.status).toBe('todo');
    expect((await driver.readState(UID, PID)).advance_count).toBe(1);

    fs.writeFileSync(missingFile, 'Contract now present');
    now += driver.MIN_ADVANCE_INTERVAL_MS + 1;
    expect(await tick()).toBe('advanced');
    expect(vi.mocked(groupChat.send).mock.calls[1][0]).toMatchObject({ text: waiting.content, attachments: [name] });
    expect((await projectTasks.getTask(UID, PID, waiting.id))?.status).toBe('progress');
    expect((await driver.readState(UID, PID)).advance_count).toBe(2);
  });

  it('skips a missing Agent and a rejected send, advances the next task, and later picks up recovered work', async () => {
    const missing = await seedTask({ title: 'Assigned work', ownerId: 'a_owner' });
    const rejected = await seedTask({ title: 'Temporarily rejected work' });
    const ready = await seedTask({ title: 'Ready work' });
    for (const [task, date] of [[missing, '2026-09-01'], [rejected, '2026-09-02'], [ready, '2026-09-03']] as const) {
      expect((await projectTasks.updateTask(UID, PID, task.id, { due_at: date })).ok).toBe(true);
    }
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([]);
    vi.mocked(groupChat.send).mockResolvedValueOnce({ ok: false, error: 'recovery_write_failed', admission_rejected: true });
    let now = Date.now();
    const tick = () => runner.advanceProjectIfDue(UID, PID, {
      now: () => now, readBacklog: projectTasks.listTaskSnapshot, isQuiescent: () => true, advance: runner.advance,
    });
    expect(await tick()).toBe('advanced');
    expect(vi.mocked(groupChat.send).mock.calls.map(([input]) => input.text)).toEqual([rejected.content, ready.content]);
    expect(groupChat.setFloor).not.toHaveBeenCalled();
    expect(chats.createConversation).toHaveBeenCalledTimes(2);
    expect(chats.deleteConversation).toHaveBeenCalledTimes(1);
    expect(await projectTasks.getTask(UID, PID, missing.id)).toMatchObject({ status: 'todo', owner_agent_id: 'a_owner' });
    expect(await projectTasks.getTask(UID, PID, rejected.id)).toMatchObject({ status: 'todo' });
    expect(await projectTasks.getTask(UID, PID, ready.id)).toMatchObject({ status: 'progress' });
    expect((await driver.readState(UID, PID)).advance_count).toBe(1);
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([{ agent_id: 'a_owner', name: 'Owner', enabled: true }] as never);
    now += driver.MIN_ADVANCE_INTERVAL_MS + 1;
    expect(await tick()).toBe('advanced');
    expect(groupChat.setFloor).toHaveBeenCalledWith(UID, 'c_run', 'a_owner');
    expect(vi.mocked(groupChat.send).mock.calls[2][0].text).toBe(missing.content);
    expect((await driver.readState(UID, PID)).advance_count).toBe(2);
  });

  it('does not substitute Commander for a disabled Agent that is no longer in the project', async () => {
    const task = await seedTask({ ownerId: 'a_owner' });
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([{ agent_id: 'a_owner', name: 'Owner', enabled: false }] as never);
    vi.mocked(projects.getBindings).mockResolvedValue({ agents: [], skills: [] } as never);
    expect((await runner.advance(UID, PID, task)).ok).toBe(false);
    expect(groupChat.setFloor).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo', owner_agent_id: 'a_owner' });
  });

  it.each(['missing', 'unbound', 'lookup_failed'])('creates no conversation for an automatic to-do whose owner is %s', async (reason) => {
    const task = await seedTask({ ownerId: 'a_owner' });
    if (reason === 'missing') vi.mocked(agents.listAgentSummaries).mockResolvedValue([]);
    if (reason === 'unbound') vi.mocked(projects.getBindings).mockResolvedValue({ agents: [], skills: [] } as never);
    if (reason === 'lookup_failed') vi.mocked(agents.listAgentSummaries).mockRejectedValueOnce(new Error('Injected agent registry read failure'));
    expect(await runner.advance(UID, PID, task)).toEqual({ ok: false });
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(chats.deleteConversation).not.toHaveBeenCalled();
    expect(groupChat.setFloor).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo', owner_agent_id: 'a_owner' });
    // The same to-do starts once its owner resolves again.
    vi.mocked(projects.getBindings).mockResolvedValue({ agents: ['a_owner'], skills: [] } as never);
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([{ agent_id: 'a_owner', name: 'Owner', enabled: true }] as never);
    expect((await runner.advance(UID, PID, task)).ok).toBe(true);
    expect(chats.createConversation).toHaveBeenCalledTimes(1);
    expect(groupChat.setFloor).toHaveBeenCalledExactlyOnceWith(UID, 'c_run', 'a_owner');
  });

  it('continues the backlog when reading one task attachment fails before dispatch', async () => {
    const first = await seedTask({ title: 'Review the document' });
    const ready = await seedTask({ title: 'Review the plan' });
    expect((await projectTasks.updateTask(UID, PID, first.id, { due_at: '2026-09-01' })).ok).toBe(true);
    expect(await projectTasks.uploadTaskAttachment(UID, PID, first.id, 'brief.txt', Buffer.from('brief'))).toMatchObject({ ok: true });
    const lookup = vi.spyOn(projectTasks, 'resolveTaskAttachmentPath').mockRejectedValueOnce(new Error('Injected attachment read failure'));
    try {
      expect(await runner.advanceProjectIfDue(UID, PID, {
        now: Date.now, readBacklog: projectTasks.listTaskSnapshot, isQuiescent: () => true, advance: runner.advance,
      })).toBe('advanced');
      expect(groupChat.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: ready.content }));
      expect(await projectTasks.getTask(UID, PID, first.id)).toMatchObject({ status: 'todo' });
      expect((await driver.readState(UID, PID)).advance_count).toBe(1);
    } finally { lookup.mockRestore(); }
  });

  // Requester decision 2026-11-30: Process now, like auto-advance, waits until
  // the to-dos this one depends on are done.
  it('refuses to start a to-do whose dependencies are not done, then starts it once they are', async () => {
    const first = await seedTask({ title: 'Run the stage tests' });
    const created = await projectTasks.createTask(UID, PID, {
      title: 'Approve the stage', created_by: 'user', depends_on: [first.id],
    });
    if (!created.ok) throw new Error('seed failed');
    expect(await runner.runTaskNow(UID, PID, created.task.id)).toEqual({ ok: false, error: 'dependencies_open' });
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect((await projectTasks.getTask(UID, PID, created.task.id))?.status).toBe('todo');
    await projectTasks.updateTask(UID, PID, first.id, { status: 'done' });
    expect((await runner.runTaskNow(UID, PID, created.task.id)).ok).toBe(true);
    expect(groupChat.send).toHaveBeenCalledTimes(1);
  });

  it.each(['manual', 'automatic'])('stops %s dispatch if its prerequisite reopens during the status write', async mode => {
    const first = await seedTask({ title: 'Check prices', status: 'done' });
    const created = await projectTasks.createTask(UID, PID, { content: 'Prepare quote', depends_on: [first.id] });
    if (!created.ok) throw new Error('seed failed');
    const update = projectTasks.updateTask;
    vi.spyOn(projectTasks, 'updateTask').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      await update(UID, PID, first.id, { status: 'review' });
      return result;
    });
    const start = () => mode === 'manual' ? runner.runTaskNow(UID, PID, created.task.id)
      : runner.advance(UID, PID, created.task);
    expect(await start()).toMatchObject({ ok: false, error: 'dependencies_open' });
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);
    expect(await projectTasks.getTask(UID, PID, first.id)).toMatchObject({ status: 'review' });
    expect(await projectTasks.getTask(UID, PID, created.task.id)).toMatchObject({ status: 'todo' });
    expect(await projectTasks.completeTask(UID, PID, first.id)).toMatchObject({ ok: true });
    expect(await start()).toMatchObject({ ok: true });
    expect(groupChat.send).toHaveBeenCalledTimes(1);
  });

  it.each(['todo', 'done'] as const)('checks a dependency omitted by a transient read error before automatic execution (%s)', async status => {
    const first = await seedTask({ title: 'Prepare the inputs', status });
    const created = await projectTasks.createTask(UID, PID, { content: 'Use the prepared inputs', depends_on: [first.id] });
    if (!created.ok) throw new Error('seed failed');
    const file = projectTaskFile(UID, PID, first.id);
    const read = fs.promises.readFile.bind(fs.promises);
    let reads = 0;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((...args: any[]) => {
      if (args[0] === file && ++reads === 1) return Promise.reject(Object.assign(new Error('controlled read failure'), { code: 'EIO' }));
      return (read as any)(...args);
    });
    syncBuiltinESMExports();
    try {
      let selectionReads: number | undefined;
      const tick = () => runner.advanceProjectIfDue(UID, PID, {
        now: () => Date.now(), readBacklog: projectTasks.listTaskSnapshot, isQuiescent: () => true,
        advance: (...args) => {
          selectionReads = reads;
          return runner.advance(...args);
        },
      });
      expect(await tick()).toBe(status === 'done' ? 'advanced' : 'no_actionable_task');
      expect(selectionReads ?? reads).toBe(2);
      expect(reads).toBeLessThanOrEqual(status === 'done' ? 4 : 2);
      expect(vi.mocked(groupChat.send).mock.calls.map(([input]) => input.text)).toEqual(status === 'done' ? [created.task.content] : []);
      expect((await projectTasks.getTask(UID, PID, created.task.id))?.status).toBe(status === 'done' ? 'progress' : 'todo');
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  });

  it('keeps manual processing available when automatic processing belongs to another device', async () => {
    const machine = await import('../../../src/main/features/machine_device_id');
    vi.spyOn(machine, 'getDeviceId').mockReturnValue('other-installation');
    const task = await seedTask();
    expect((await runner.advance(UID, PID, task)).ok).toBe(false);
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('todo');
    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(true);
    expect(groupChat.send).toHaveBeenCalledTimes(1);
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('progress');
  });

  it.each(['disable', 'rebind'])('cancels an unsent automatic run after %s during preparation and preserves retry', async action => {
    const task = await seedTask({ ownerId: 'a_owner' });
    const original = projectTasks.updateTask;
    const prepare = vi.spyOn(projectTasks, 'updateTask');
    // The real status write has completed; this models a cloud config arriving
    // before browser preparation and enqueue, without mocking the rollback.
    prepare.mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      if (action === 'disable') await driver.writeConfig(UID, PID, { enabled: false });
      else {
        const machine = await import('../../../src/main/features/machine_device_id');
        const current = machine.getDeviceId();
        const identity = vi.spyOn(machine, 'getDeviceId');
        identity.mockReturnValue('other-installation');
        await driver.writeConfig(UID, PID, { enabled: true });
        identity.mockReturnValue(current);
      }
      return result;
    });
    expect((await runner.advance(UID, PID, task)).ok).toBe(false);
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo' });
    expect((await projectTasks.getTask(UID, PID, task.id))?.origin_cid).toBeUndefined();
    await driver.writeConfig(UID, PID, { enabled: true });
    expect((await runner.advance(UID, PID, task)).ok).toBe(true);
    expect(groupChat.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { mode: 'manual', pid: PID, owned: true },
    { mode: 'manual', pid: PID, owned: false },
    { mode: 'manual', pid: '', owned: false },
    { mode: 'automatic', pid: PID, owned: true },
    { mode: 'automatic', pid: PID, owned: false },
    { mode: 'automatic', pid: '', owned: false },
  ])('carries the software language and an explicit user exception for $mode/$pid/owned=$owned', async ({ mode, pid, owned }) => {
    config.setLanguage('zh-tw');
    const content = 'Inspect the archive. Please reply in Korean.';
    const created = await projectTasks.createTask(UID, pid, {
      title: content, created_by: 'user', ...(owned ? { owner_agent_id: 'a_owner' } : {}),
    });
    if (!created.ok) throw new Error('task fixture failed');
    const result = mode === 'manual'
      ? await runner.runTaskNow(UID, pid, created.task.id)
      : await runner.advance(UID, pid, created.task);
    expect(result.ok).toBe(true);
    const sent = vi.mocked(groupChat.send).mock.calls[0][0];
    expect(sent.text).toBe(content);
    expect(sent.model_text).toContain(content);
    expect(sent.model_text).toContain('Respond in Traditional Chinese (繁體中文)');
    expect(sent.model_text).toContain('unless the original user request explicitly specifies another response language');
    // Both are the host's runs of a to-do: the turn learns its reply may have
    // no reader, while attribution stays an ordinary send.
    expect(sent.host_todo_run).toBe(true);
    expect(sent.automatic_todo).toBe(mode === 'automatic' ? true : undefined);
    expect(sent).not.toHaveProperty('entry_point');
    expect((await projectTasks.getTask(UID, pid, created.task.id))?.status).toBe('progress');
  });

  it('reports a failed conversation start without disclosing private diagnostics', async () => {
    const task = await seedTask();
    const detail = `${tmpDir}/private-deliverable.txt cannot be created`;
    vi.mocked(chats.createConversation).mockRejectedValueOnce(new Error(detail));
    expect(await runner.runTaskNow(UID, PID, task.id)).toEqual({ ok: false, error: 'create_failed' });
    expect(driverLogs).toEqual([['error', 'runTaskNow conv-create failed', expect.objectContaining({
      error: expect.objectContaining({ message_hash: expect.stringMatching(/^[a-f0-9]{12}$/), message_chars: detail.length }),
    })]]);
    const output = JSON.stringify(driverLogs);
    for (const secret of [UID, PID, tmpDir, 'private-deliverable.txt']) expect(output).not.toContain(secret);
    expect(groupChat.send).not.toHaveBeenCalled();
  });

  it.each(['manual', 'automatic'])('preserves a dispatched %s run when task board association fails', async mode => {
    const tb = await import('../../../src/main/features/group_chat/task_board');
    const task = await seedTask();
    const detail = `Private reply at ${tmpDir}/private-project.json`;
    const association = vi.spyOn(tb, 'associateBacklogTask')
      .mockRejectedValueOnce(Object.assign(new Error(detail), { code: 'EACCES' }));
    vi.mocked(groupChat.send).mockResolvedValueOnce({ ok: true, msg: { id: 'm_run' } } as never);
    try {
      const result = mode === 'manual' ? await runner.runTaskNow(UID, PID, task.id) : await runner.advance(UID, PID, task);
      expect(result).toMatchObject({ ok: true, cid: 'c_run' });
      expect((await projectTasks.getTask(UID, PID, task.id))?.origin_cid).toBe('c_run');
      expect(chats.deleteConversation).not.toHaveBeenCalled();
      const output = JSON.stringify(driverLogs);
      expect(output).toContain('EACCES');
      for (const value of [detail, UID, PID, task.id, 'c_run']) expect(output).not.toContain(value);
    } finally {
      association.mockRestore();
      tb._resetForTest();
    }
  });

  it.each(['manual', 'automatic'])('%s run associates the exact new execution and updates the linked conversation', async (mode) => {
    const tb = await import('../../../src/main/features/group_chat/task_board');
    tb._resetForTest();
    const cid = `c_execution_${mode}`;
    vi.mocked(chats.createConversation).mockResolvedValue({ conversation_id: cid } as never);
    const task = await seedTask({ originCid: 'c_original' });
    vi.mocked(groupChat.send).mockImplementationOnce(async () => {
      await tb.createTask(UID, cid, {
        assignee: 'commander', instruction: 'Execute', createdBy: 'user', running: true,
        sourceMsgId: `m_${mode}`,
      });
      return { ok: true, msg: { id: `m_${mode}` } } as never;
    });
    try {
      const result = mode === 'manual' ? await runner.runTaskNow(UID, PID, task.id) : await runner.advance(UID, PID, task);
      expect(result.ok).toBe(true);
      expect(tb.backlogExecutionSnapshot(UID, PID).get(task.id)?.is_running).toBe(true);
      expect((await projectTasks.getTask(UID, PID, task.id))?.origin_cid).toBe(cid);
    } finally { tb._resetForTest(); }
  });

  it.each(['manual', 'automatic'])('routes an assigned task directly to its owner with verified review rules for a %s run', async (mode) => {
    const task = await seedTask({ owner: 'Owner', ownerId: 'a_owner' });
    const res = mode === 'manual' ? await runner.runTaskNow(UID, PID, task.id) : await runner.advance(UID, PID, task);

    expect(res.ok).toBe(true);
    expect(res.cid).toBe('c_run');
    expect(res.conversation).toBeDefined();

    expect(chats.createConversation).toHaveBeenCalledWith(
      UID,
      expect.objectContaining({ kind: 'normal', title: 'Ship the thing', projectId: PID }),
    );
    const sendArg = vi.mocked(groupChat.send).mock.calls[0][0] as {
      cid: string; text: string; title_text?: string; model_text?: string;
    };
    expect(sendArg.cid).toBe('c_run');
    expect(sendArg.text).toBe('Ship the thing');
    expect(sendArg.title_text).toBe('Ship the thing');
    expect(sendArg.model_text).toContain(`Execute project task ${task.id} now: "Ship the thing"`);
    expect(groupChat.setFloor).toHaveBeenCalledWith(UID, 'c_run', 'a_owner');
    expect(vi.mocked(groupChat.setFloor).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(groupChat.send).mock.invocationCallOrder[0]);
    expect(sendArg.model_text).toContain('Complete and verify the work');
    expect(sendArg.model_text).not.toContain('Commander');
    expect(sendArg.model_text).not.toContain('dispatch the work');
    expect(sendArg.model_text).toContain('fully complete and verified');
    expect(sendArg.model_text).toContain('update this exact task to review with todo_tasks');
    expect(sendArg.model_text).toContain('incomplete, interrupted, or fails');
    expect(sendArg.model_text).toContain('it must remain progress');
    expect(sendArg.model_text).toContain('never set it to blocked or done');
    expect(sendArg.model_text).toContain('Only a later explicit user instruction or manual action may set it to done');

    const after = await projectTasks.getTask(UID, PID, task.id);
    expect(after?.status).toBe('progress');
    expect(after?.origin_cid).toBe('c_run');
  });

  it.each(['disabled', 'unbound', 'missing', 'selection_failed'])('does not substitute Commander when the assigned owner is %s', async (reason) => {
    const task = await seedTask({ owner: 'Owner', ownerId: 'a_owner' });
    if (reason === 'disabled') vi.mocked(agents.listAgentSummaries).mockResolvedValue([{ agent_id: 'a_owner', name: 'Owner', enabled: false }] as never);
    if (reason === 'missing') vi.mocked(agents.listAgentSummaries).mockResolvedValue([]);
    if (reason === 'unbound') vi.mocked(projects.getBindings).mockResolvedValue({ agents: [], skills: [] } as never);
    if (reason === 'selection_failed') vi.mocked(groupChat.setFloor).mockResolvedValue({ ok: false, error: 'unknown agent' } as never);
    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: false, error: 'owner_not_bound' });
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo' });

    // Restoring availability must make the same task retryable; a failed
    // selection must not retain the in-flight dispatch lock.
    vi.mocked(projects.getBindings).mockResolvedValue({ agents: ['a_owner'], skills: [] } as never);
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([{ agent_id: 'a_owner', name: 'Owner', enabled: true }] as never);
    vi.mocked(groupChat.setFloor).mockResolvedValue({ ok: true } as never);
    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(true);
    expect(groupChat.send).toHaveBeenCalledTimes(1);
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('progress');
  });

  it('keeps an assignment by id after the agent is renamed, even if another agent takes its old name', async () => {
    const task = await seedTask({ owner: 'Owner', ownerId: 'a_owner' });
    vi.mocked(projects.getBindings).mockResolvedValue({ agents: ['a_owner', 'a_other'], skills: [] } as never);
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([
      { agent_id: 'a_other', name: 'Owner', enabled: true },
      { agent_id: 'a_owner', name: 'Renamed owner', enabled: true },
    ] as never);
    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(true);
    expect(groupChat.setFloor).toHaveBeenCalledExactlyOnceWith(UID, 'c_run', 'a_owner');
    expect(groupChat.send).toHaveBeenCalledTimes(1);
  });

  it('runs a to-do owned by a built-in Agent that the project never added', async () => {
    vi.mocked(projects.getBindings).mockResolvedValue({ agents: [], skills: [] } as never);
    vi.mocked(projects.availableProjectAgentIds).mockResolvedValue(['a_builtin'] as never);
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([
      { agent_id: 'a_builtin', name: 'BuiltinStudio', enabled: true },
      { agent_id: 'a_outsider', name: 'Outsider', enabled: true },
    ] as never);
    const task = await seedTask({ owner: 'BuiltinStudio', ownerId: 'a_builtin' });
    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(true);
    expect(groupChat.setFloor).toHaveBeenCalledExactlyOnceWith(UID, 'c_run', 'a_builtin');
  });

  it.each(['before_lookup', 'during_lookup'])('does not dispatch an assigned task after an account switch %s', async (phase) => {
    const task = await seedTask({ ownerId: 'a_owner' });
    if (phase === 'before_lookup') vi.mocked(users.getActiveUserId).mockReturnValue('another_account');
    else vi.mocked(agents.listAgentSummaries).mockImplementationOnce(async () => {
      vi.mocked(users.getActiveUserId).mockReturnValue('another_account');
      return [{ agent_id: 'a_owner', name: 'Owner', enabled: true }] as never;
    });
    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: false, error: 'owner_not_bound' });
    expect(groupChat.setFloor).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('todo');
    if (phase === 'before_lookup') expect(agents.listAgentSummaries).not.toHaveBeenCalled();
  });

  it.each(['manual', 'automatic'])('preserves a concurrent status decision when owner lookup fails during a %s run, and permits retry', async (mode) => {
    const task = await seedTask({ ownerId: 'a_owner' });
    vi.mocked(agents.listAgentSummaries).mockImplementationOnce(async () => {
      await projectTasks.updateTask(UID, PID, task.id, { status: 'review' });
      throw new Error('Injected agent registry read failure');
    });
    const result = mode === 'manual' ? await runner.runTaskNow(UID, PID, task.id) : await runner.advance(UID, PID, task);
    expect(result.ok).toBe(false);
    expect(groupChat.send).not.toHaveBeenCalled();
    if (mode === 'manual') expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);
    else expect([chats.createConversation, chats.deleteConversation].map(fn => vi.mocked(fn).mock.calls.length)).toEqual([0, 0]);
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('review');
    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(true);
    expect(groupChat.send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(groupChat.send).mock.calls[0][0].model_text).toContain('to done with todo_tasks');
  });

  it('resolves an existing name-only assignment to its project-bound owner', async () => {
    const task = await seedTask({ owner: 'Owner' });
    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(true);
    expect(groupChat.setFloor).toHaveBeenCalledWith(UID, 'c_run', 'a_owner');
    expect(vi.mocked(groupChat.send).mock.calls[0][0].model_text).not.toContain('Commander');
  });

  it('rejects an ambiguous name-only owner instead of picking one project member', async () => {
    const task = await seedTask({ owner: 'Owner' });
    vi.mocked(projects.getBindings).mockResolvedValue({ agents: ['a_owner', 'a_other'], skills: [] } as never);
    vi.mocked(agents.listAgentSummaries).mockResolvedValue([
      { agent_id: 'a_owner', name: 'Owner', enabled: true },
      { agent_id: 'a_other', name: 'Owner', enabled: true },
    ] as never);
    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: false, error: 'owner_not_bound' });
    expect(groupChat.setFloor).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('todo');
  });

  it('keeps the review status explicitly written by the Commander during execution', async () => {
    const task = await seedTask();
    vi.mocked(groupChat.send).mockImplementationOnce(async () => {
      expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('progress');
      expect((await projectTasks.updateTask(UID, PID, task.id, { status: 'review' })).ok).toBe(true);
      return { ok: true } as never;
    });

    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(true);
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('review');
  });

  it.each([PID, ''])('can resume an in-progress task in scope %s without completing it prematurely', async (pid) => {
    const created = await projectTasks.createTask(UID, pid, {
      title: 'Resume unfinished work', status: 'progress', origin_cid: 'c_run',
    });
    if (!created.ok) throw new Error('task fixture failed');
    expect(await runner.runTaskNow(UID, pid, created.task.id)).toMatchObject({ ok: true, cid: 'c_run' });
    expect(vi.mocked(groupChat.send).mock.calls[0][0].model_text).toContain('to review with todo_tasks');
    expect(await projectTasks.getTask(UID, pid, created.task.id)).toMatchObject({
      status: 'progress', origin_cid: 'c_run',
    });
    await projectTasks.updateTask(UID, pid, created.task.id, { status: 'review' });
    expect((await projectTasks.getTask(UID, pid, created.task.id))?.status).toBe('review');
  });

  it.each(['progress', 'review'] as const)('admits only one overlapping retry of an %s task', async (status) => {
    const task = await seedTask({ status });
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => { release = resolve; });
    let arrivals = 0;
    vi.mocked(chats.createConversation).mockImplementation(async () => {
      const cid = `c_retry_${++arrivals}`;
      if (arrivals === 2) release();
      await bothArrived;
      return { conversation_id: cid } as never;
    });
    const results = await Promise.all([
      runner.runTaskNow(UID, PID, task.id), runner.runTaskNow(UID, PID, task.id),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(groupChat.send).toHaveBeenCalledTimes(1);
    const cid = results.find((result) => result.ok)!.cid;
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status, origin_cid: cid });
    expect(chats.deleteConversation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(chats.deleteConversation).mock.calls[0][1]).not.toBe(cid);
  });

  it('routes an unassigned task to the project commander and flips it progress', async () => {
    const task = await seedTask();
    const res = await runner.runTaskNow(UID, PID, task.id);
    expect(res).toMatchObject({ ok: true, cid: 'c_run' });
    expect(chats.createConversation).toHaveBeenCalledWith(
      UID,
      expect.objectContaining({ kind: 'normal', title: 'Ship the thing', projectId: PID }),
    );
    const sendArg = vi.mocked(groupChat.send).mock.calls[0][0] as { text: string; model_text?: string };
    expect(sendArg.text).toBe('Ship the thing');
    expect(sendArg.model_text).toContain(`Execute project task ${task.id} now: "Ship the thing"`);
    expect(sendArg.model_text).toContain('choose and dispatch the right Agent');
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('progress');
  });

  it('routes a global task to the default assistant without a project conversation', async () => {
    const seeded = await projectTasks.createTask(UID, '', {
      title: 'Follow up globally',
      created_by: 'user',
    });
    if (!seeded.ok) throw new Error('global seed failed');

    const res = await runner.runTaskNow(UID, '', seeded.task.id);

    expect(res).toMatchObject({ ok: true, cid: 'c_run' });
    expect(chats.createConversation).toHaveBeenCalledWith(
      UID,
      { kind: 'normal', title: 'Follow up globally' },
    );
    const sendArg = vi.mocked(groupChat.send).mock.calls[0][0] as { text: string; model_text?: string };
    expect(sendArg.text).toBe('Follow up globally');
    expect(sendArg.model_text).toContain(`Execute account-global todo ${seeded.task.id} now: "Follow up globally"`);
    expect(sendArg.model_text).toContain('project "__global__"');
    expect(sendArg.model_text).toContain('update this exact todo to review');
    expect(sendArg.model_text).toContain('it must remain progress');
    expect(sendArg.model_text).toContain('never set it to blocked or done');
    expect(await projectTasks.getTask(UID, '', seeded.task.id)).toMatchObject({
      status: 'progress',
      origin_cid: 'c_run',
    });
  });

  it('auto-advances a global task through a normal global conversation', async () => {
    const seeded = await projectTasks.createTask(UID, '', {
      title: 'Advance globally',
      created_by: 'user',
    });
    if (!seeded.ok) throw new Error('global seed failed');

    const res = await runner.advance(UID, '', seeded.task);

    expect(res).toMatchObject({ ok: true, cid: 'c_run' });
    expect(chats.createConversation).toHaveBeenCalledWith(
      UID,
      { kind: 'normal', title: 'Advance globally' },
    );
    const sendArg = vi.mocked(groupChat.send).mock.calls[0][0] as { text: string; model_text?: string };
    expect(sendArg.text).toBe('Advance globally');
    expect(sendArg.model_text).toContain('project "__global__"');
    expect(sendArg.model_text).toContain('started by auto-advance');
    expect(sendArg.model_text).toContain('update this exact todo to review');
    expect(sendArg.model_text).toContain('it must remain progress');
    expect(await projectTasks.getTask(UID, '', seeded.task.id)).toMatchObject({
      status: 'progress',
      origin_cid: 'c_run',
    });
  });

  it('refuses to run a done task', async () => {
    const task = await seedTask({ owner: 'Owner', ownerId: 'a_owner', status: 'done' });
    const res = await runner.runTaskNow(UID, PID, task.id);
    expect(res).toMatchObject({ ok: false, error: 'not_runnable' });
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
  });

  it.each([PID, ''])('requests verified completion when processing a review task in scope %s', async (pid) => {
    const created = await projectTasks.createTask(UID, pid, {
      title: 'Verify the delivery', status: 'review', origin_cid: 'c_original',
      ...(pid ? { owner_agent_id: 'a_owner' } : {}),
    });
    if (!created.ok) throw new Error('task fixture failed');

    expect(await runner.runTaskNow(UID, pid, created.task.id)).toMatchObject({ ok: true, cid: 'c_run' });
    const sent = vi.mocked(groupChat.send).mock.calls[0][0];
    expect(sent.text).toBe('Verify the delivery');
    if (pid) {
      expect(groupChat.setFloor).toHaveBeenCalledWith(UID, 'c_run', 'a_owner');
      expect(sent.model_text).not.toContain('Commander');
    }
    expect(sent.model_text).toContain('fully complete and verified');
    expect(sent.model_text).toContain('to done with todo_tasks');
    expect(sent.model_text).toContain('When work starts, mark it progress with todo_tasks');
    expect(sent.model_text).toContain('it must remain progress');
    expect(sent.model_text).not.toContain('never set it to blocked or done');
    expect(sent.model_text).not.toContain('Only a later explicit user instruction');
    if (!pid) expect(sent.model_text).toContain('project "__global__"');
    // Enqueuing is not verification. Pending input, interruption, and failure
    // must not be mistaken for a completed deliverable.
    expect(await projectTasks.getTask(UID, pid, created.task.id)).toMatchObject({
      status: 'review', origin_cid: 'c_run',
    });
    expect((await projectTasks.getTask(UID, pid, created.task.id))?.done_at).toBeUndefined();
  });

  it.each([PID, ''])('preserves the executor completion of a review task in scope %s', async (pid) => {
    const created = await projectTasks.createTask(UID, pid, { title: 'Delivery ready', status: 'review' });
    if (!created.ok) throw new Error('task fixture failed');
    // Simulate the executor's explicit tool write, not a successful send as a
    // substitute for work. The runner must preserve its durable result.
    vi.mocked(groupChat.send).mockImplementationOnce(async () => {
      expect((await projectTasks.getTask(UID, pid, created.task.id))?.status).toBe('review');
      expect((await projectTasks.updateTask(UID, pid, created.task.id, { status: 'progress' })).ok).toBe(true);
      expect((await projectTasks.completeTask(UID, pid, created.task.id)).ok).toBe(true);
      return { ok: true } as never;
    });
    expect((await runner.runTaskNow(UID, pid, created.task.id)).ok).toBe(true);
    expect(await projectTasks.getTask(UID, pid, created.task.id)).toMatchObject({
      status: 'done', origin_cid: 'c_run', done_at: expect.any(String),
    });
  });

  it.each([PID, ''])('preserves an unsent review task and allows retry in scope %s', async (pid) => {
    const created = await projectTasks.createTask(UID, pid, { title: 'Retry review', status: 'review' });
    if (!created.ok) throw new Error('task fixture failed');
    vi.mocked(groupChat.send).mockResolvedValueOnce({ ok: false, error: 'no_model' } as never);
    expect(await runner.runTaskNow(UID, pid, created.task.id)).toMatchObject({ ok: false, error: 'no_model' });
    expect(await projectTasks.getTask(UID, pid, created.task.id)).toMatchObject({ status: 'review' });
    expect((await projectTasks.getTask(UID, pid, created.task.id))?.origin_cid).toBeUndefined();
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', pid || null);
    expect((await runner.runTaskNow(UID, pid, created.task.id)).ok).toBe(true);
    expect(vi.mocked(groupChat.send).mock.calls[1][0].model_text).toContain('to done with todo_tasks');
  });

  it('does not roll back an executor status when a review dispatch reports failure late', async () => {
    const task = await seedTask({ status: 'review' });
    vi.mocked(groupChat.send).mockImplementationOnce(async () => {
      expect((await projectTasks.updateTask(UID, PID, task.id, { status: 'progress' })).ok).toBe(true);
      return { ok: false, error: 'send_failed' } as never;
    });
    expect((await runner.runTaskNow(UID, PID, task.id)).ok).toBe(false);
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('progress');
  });

  it('rolls back the empty conversation and leaves status untouched when the send fails', async () => {
    vi.mocked(groupChat.send).mockResolvedValue({ ok: false, error: 'todo_execution_not_admitted' } as never);
    const task = await seedTask({ owner: 'Owner', ownerId: 'a_owner' });
    const res = await runner.runTaskNow(UID, PID, task.id);

    expect(res).toMatchObject({ ok: false, error: 'todo_execution_not_admitted' });
    expect(groupChat.send).toHaveBeenCalledWith(expect.objectContaining({ confirm_todo_admission: true }));
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);
    const after = await projectTasks.getTask(UID, PID, task.id);
    expect(after?.status).toBe('todo');
    expect(after?.origin_cid).toBeUndefined();
  });

  it.each(['manual', 'automatic'])('keeps a possibly admitted %s run reachable without establishing an unverified link', async mode => {
    const task = await seedTask();
    vi.mocked(groupChat.send).mockResolvedValueOnce({ ok: true, todo_admission_unverified: true });
    const result = mode === 'manual' ? await runner.runTaskNow(UID, PID, task.id) : await runner.advance(UID, PID, task);
    expect(result).toMatchObject({ ok: true, cid: 'c_run' });
    expect(chats.deleteConversation).not.toHaveBeenCalled();
    const saved = await projectTasks.getTask(UID, PID, task.id);
    expect(saved?.status).toBe('progress');
    expect(saved).not.toHaveProperty('origin_cid');
  });

  it.each(['manual', 'automatic'])('%s retry preserves the prior link until send succeeds, including failure and recovery', async (mode) => {
    const task = await seedTask({ originCid: 'c_original' });
    const run = async () => mode === 'manual'
      ? runner.runTaskNow(UID, PID, task.id)
      : runner.advance(UID, PID, (await projectTasks.getTask(UID, PID, task.id))!);
    vi.mocked(groupChat.send).mockImplementationOnce(async () => {
      expect((await projectTasks.getTask(UID, PID, task.id))?.origin_cid).toBe('c_original');
      return { ok: false, error: 'no_model' } as never;
    });
    expect((await run()).ok).toBe(false);
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo', origin_cid: 'c_original' });
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);

    vi.mocked(chats.createConversation).mockResolvedValue({ conversation_id: 'c_retry' } as never);
    vi.mocked(groupChat.send).mockImplementationOnce(async () => {
      expect((await projectTasks.getTask(UID, PID, task.id))?.origin_cid).toBe('c_original');
      return { ok: true } as never;
    });
    expect(await run()).toMatchObject({ ok: true, cid: 'c_retry' });
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'progress', origin_cid: 'c_retry' });
    expect(chats.deleteConversation).toHaveBeenCalledTimes(1);
  });
});

describe('project_driver_runner › runTaskNow in the to-do\'s own conversation', () => {
  it('runs a to-do in the conversation it belongs to instead of starting a new one', async () => {
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({ conversation_id: 'c_origin', title: 'Novel', project_id: PID } as never);
    const task = await seedTask({ originCid: 'c_origin' });
    const res = await runner.runTaskNow(UID, PID, task.id);

    expect(res).toMatchObject({ ok: true, cid: 'c_origin', reused: true });
    expect(chats.createConversation).not.toHaveBeenCalled();
    const sendArg = vi.mocked(groupChat.send).mock.calls[0][0] as { cid: string; text: string };
    expect(sendArg.cid).toBe('c_origin');
    expect(sendArg.text).toBe('Ship the thing');
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'progress', origin_cid: 'c_origin' });
  });

  it('preserves a linked to-do on a temporary origin lookup failure and retries the same conversation', async () => {
    const task = await seedTask({ originCid: 'c_origin' });
    vi.mocked(chats.getBoundTaskConversation).mockRejectedValueOnce(Object.assign(new Error('temporary index read failed'), { code: 'EIO' }));
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({ conversation_id: 'c_origin', project_id: PID } as never);

    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: false, error: 'origin_unavailable' });
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.deleteConversation).not.toHaveBeenCalled();
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo', origin_cid: 'c_origin' });

    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: true, cid: 'c_origin', reused: true });
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(groupChat.send).toHaveBeenCalledTimes(1);
    expect(groupChat.send).toHaveBeenCalledWith(expect.objectContaining({ cid: 'c_origin' }));
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'progress', origin_cid: 'c_origin' });
  });

  it('preserves the existing to-do and conversation when selecting Commander fails', async () => {
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({ conversation_id: 'c_origin', project_id: PID } as never);
    vi.mocked(groupChat.validateFloor).mockResolvedValueOnce({ ok: false, error: 'unknown agent' });
    const task = await seedTask({ originCid: 'c_origin' });

    expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: false, error: 'owner_not_bound' });
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.deleteConversation).not.toHaveBeenCalled();
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo', origin_cid: 'c_origin' });

      expect(await runner.runTaskNow(UID, PID, task.id)).toMatchObject({ ok: true, cid: 'c_origin', reused: true });
  });

  it('starts a new conversation when the original one no longer exists', async () => {
    const task = await seedTask({ originCid: 'c_deleted' });
    const res = await runner.runTaskNow(UID, PID, task.id);

    expect(res).toMatchObject({ ok: true, cid: 'c_run', reused: false });
    expect(chats.getBoundTaskConversation).toHaveBeenCalledWith(UID, 'c_deleted', PID);
    expect(chats.createConversation).toHaveBeenCalledTimes(1);
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ origin_cid: 'c_run' });
  });

  it('never deletes the original conversation when the send fails', async () => {
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({ conversation_id: 'c_origin', project_id: PID } as never);
    vi.mocked(groupChat.send).mockResolvedValue({ ok: false, error: 'no_model' } as never);
    const task = await seedTask({ originCid: 'c_origin' });
    const res = await runner.runTaskNow(UID, PID, task.id);

    expect(res).toMatchObject({ ok: false, error: 'no_model' });
    expect(chats.deleteConversation).not.toHaveBeenCalled();
    expect(await projectTasks.getTask(UID, PID, task.id)).toMatchObject({ status: 'todo', origin_cid: 'c_origin' });
  });

  it.each([
    { scope: 'project', originProject: '' },
    { scope: 'project', originProject: 'p_aabbccddeeff' },
    { scope: 'global', originProject: PID },
  ])('starts a new $scope conversation when the original one is outside the to-do\'s scope (origin project "$originProject")', async ({ scope, originProject }) => {
    // A conversation whose project filing failed, was undone, or that moved
    // into a project afterwards cannot reach this to-do with todo_tasks.
    const pid = scope === 'project' ? PID : '';
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({
      conversation_id: 'c_origin', title: 'Novel', ...(originProject ? { project_id: originProject } : {}),
    } as never);
    const created = await projectTasks.createTask(UID, pid, { title: 'Ship the thing', created_by: 'user', origin_cid: 'c_origin' });
    if (!created.ok) throw new Error('seed failed');
    const res = await runner.runTaskNow(UID, pid, created.task.id);

    expect(res).toMatchObject({ ok: true, cid: 'c_run', reused: false });
    expect(vi.mocked(chats.createConversation).mock.calls[0][1]?.projectId || '').toBe(pid);
    expect((vi.mocked(groupChat.send).mock.calls[0][0] as { cid: string }).cid).toBe('c_run');
    expect(chats.deleteConversation).not.toHaveBeenCalled();
    expect(await projectTasks.getTask(UID, pid, created.task.id)).toMatchObject({ status: 'progress', origin_cid: 'c_run' });
  });

  it('runs a global to-do in its original conversation outside any project', async () => {
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({ conversation_id: 'c_origin', title: 'Novel' } as never);
    const created = await projectTasks.createTask(UID, '', { title: 'Ship the thing', created_by: 'user', origin_cid: 'c_origin' });
    if (!created.ok) throw new Error('seed failed');
    const res = await runner.runTaskNow(UID, '', created.task.id);

    expect(res).toMatchObject({ ok: true, cid: 'c_origin', reused: true });
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect(await projectTasks.getTask(UID, '', created.task.id)).toMatchObject({ status: 'progress', origin_cid: 'c_origin' });
  });

  it('reports a busy original conversation instead of starting a second run', async () => {
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({ conversation_id: 'c_origin', project_id: PID } as never);
    vi.mocked(groupChat.busIsQuiescent).mockImplementation((_uid: string, cid: string) => cid !== 'c_origin');
    const task = await seedTask({ originCid: 'c_origin' });
    const res = await runner.runTaskNow(UID, PID, task.id);

    expect(res).toMatchObject({ ok: false, error: 'conversation_busy', cid: 'c_origin' });
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.createConversation).not.toHaveBeenCalled();
    expect((await projectTasks.getTask(UID, PID, task.id))?.status).toBe('todo');
  });

  it('keeps another to-do out of the same conversation until its pending start has finished preparing', async () => {
    vi.mocked(chats.getBoundTaskConversation).mockResolvedValue({ conversation_id: 'c_origin', project_id: PID } as never);
    const first = await seedTask({ title: 'Check the previous decision', originCid: 'c_origin', ownerId: 'a_owner' });
    const second = await seedTask({ title: 'Write the next update', originCid: 'c_origin', ownerId: 'a_owner' });
    let entered!: () => void;
    let release!: () => void;
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(groupChat.validateFloor).mockImplementationOnce(async () => {
      entered();
      await gate;
      return { ok: true, ids: ['a_owner'] };
    });
    const firstStart = runner.runTaskNow(UID, PID, first.id);
    await preparing;
    try {
      expect(await runner.runTaskNow(UID, PID, second.id)).toMatchObject({
        ok: false, error: 'conversation_busy', cid: 'c_origin',
      });
      expect(groupChat.validateFloor).toHaveBeenCalledOnce();
      expect(groupChat.setFloor).not.toHaveBeenCalled();
      expect(groupChat.send).not.toHaveBeenCalled();
      expect((await projectTasks.getTask(UID, PID, second.id))?.status).toBe('todo');
    } finally {
      release();
      await firstStart;
    }
    expect(await firstStart).toMatchObject({ ok: true, cid: 'c_origin' });
    expect(await runner.runTaskNow(UID, PID, second.id)).toMatchObject({ ok: true, cid: 'c_origin' });
    expect(groupChat.send).toHaveBeenCalledTimes(2);
    for (const [input] of vi.mocked(groupChat.send).mock.calls) {
      expect(input).toMatchObject({ todoReplyTarget: { id: 'a_owner', revision: 0, choiceRevision: 0 } });
    }
    expect(groupChat.setFloor).not.toHaveBeenCalled();
    expect(chats.createConversation).not.toHaveBeenCalled();
  });
});

describe('project_driver_runner › advance de-duplication', () => {
  it('does not regress a stale task that already advanced before dispatch', async () => {
    const stale = await seedTask();
    expect((await projectTasks.updateTask(UID, PID, stale.id, { status: 'done' })).ok).toBe(true);

    const res = await runner.advance(UID, PID, stale);

    expect(res.ok).toBe(false);
    expect(groupChat.send).not.toHaveBeenCalled();
    expect(chats.deleteConversation).toHaveBeenCalledWith(UID, 'c_run', PID);
    expect((await projectTasks.getTask(UID, PID, stale.id))?.status).toBe('done');
  });

  it('moves the advanced task out of todo so the loop stops re-selecting it', async () => {
    await seedTask();
    await seedTask({ title: 'Ship the other thing' });
    // The driver advances the first actionable (todo) task.
    const picked = driver.nextActionableTask(await projectTasks.listTasks(UID, PID));
    expect(picked).not.toBeNull();

    const res = await runner.advance(UID, PID, picked!);
    expect(res.ok).toBe(true);

    // It left `todo`, so the next tick selects a DIFFERENT task instead of
    // re-firing the same one and piling up duplicate conversations.
    const after = await projectTasks.getTask(UID, PID, picked!.id);
    expect(after?.status).toBe('progress');
    const nextPick = driver.nextActionableTask(await projectTasks.listTasks(UID, PID));
    expect(nextPick?.id).toBeDefined();
    expect(nextPick?.id).not.toBe(picked!.id);
  });

  it('leaves the task in todo when the advance send fails (no premature flip)', async () => {
    vi.mocked(groupChat.send).mockResolvedValue({ ok: false, error: 'no_model' } as never);
    const task = await seedTask();
    const res = await runner.advance(UID, PID, task);

    expect(res.ok).toBe(false);
    expect(chats.deleteConversation).toHaveBeenCalled();
    const after = await projectTasks.getTask(UID, PID, task.id);
    expect(after?.status).toBe('todo');
    expect(after?.origin_cid).toBeUndefined();
  });

  it('seeds an advanced assigned task to its owner as the executor, not as an orchestrator', async () => {
    // The owner holds todo_tasks too, so it reconciles the status itself. Seeding
    // it with the Commander's dispatch copy would ask it to relay its own work.
    const task = await seedTask({ owner: 'Owner', ownerId: 'a_owner' });
    expect((await runner.advance(UID, PID, task)).ok).toBe(true);
    expect(groupChat.setFloor).toHaveBeenCalledWith(UID, 'c_run', 'a_owner');
    const sendArg = vi.mocked(groupChat.send).mock.calls[0][0] as { model_text?: string };
    expect(sendArg.model_text).toContain(`Execute project task ${task.id} now`);
    expect(sendArg.model_text).toContain("You are this task's assigned owner");
    expect(sendArg.model_text).toContain('do the work yourself rather than handing it off');
    expect(sendArg.model_text).toContain('started by auto-advance');
    expect(sendArg.model_text).not.toContain('Dispatch it to its owner agent');
    expect(sendArg.model_text).not.toContain('Commander');
    expect(sendArg.model_text).toContain('update this exact task to review with todo_tasks');
    expect(sendArg.model_text).toContain('it must remain progress');
    expect(sendArg.model_text).toContain('never set it to blocked or done');
  });

  it('seeds the commander (no @mention) to dispatch, verify, and explicitly request review', async () => {
    const task = await seedTask();
    await runner.advance(UID, PID, task);
    const sendArg = vi.mocked(groupChat.send).mock.calls[0][0] as { text: string; model_text?: string };
    // An unassigned project task keeps the Commander orchestration fallback.
    expect(groupChat.setFloor).not.toHaveBeenCalled();
    expect(sendArg.text.trimStart().startsWith('@')).toBe(false);
    expect(sendArg.text).toContain('Ship the thing');
    expect(sendArg.model_text).toContain('fully complete and verified');
    expect(sendArg.model_text).toContain('update this exact task to review with todo_tasks');
    expect(sendArg.model_text).toContain('it must remain progress');
    expect(sendArg.model_text).toContain('never set it to blocked or done');
  });
});

describe('project_driver_runner › complete task content', () => {
  it.each(['manual', 'automatic'])('passes every requirement to the visible message and executor in a %s run', async (mode) => {
    const content = 'Publish the report\n' + 'Retain all requirements. '.repeat(30) + '\nVerify the last table.';
    const created = await projectTasks.createTask(UID, PID, { content });
    if (!created.ok) throw new Error('fixture failed');
    const result = mode === 'manual'
      ? await runner.runTaskNow(UID, PID, created.task.id)
      : await runner.advance(UID, PID, created.task);
    expect(result.ok).toBe(true);
    const sent = vi.mocked(groupChat.send).mock.calls[0][0];
    expect(sent.text).toBe(content);
    expect(sent.model_text).toContain(content);
    expect(sent.model_text!.split('Verify the last table.')).toHaveLength(2);
  });
});
