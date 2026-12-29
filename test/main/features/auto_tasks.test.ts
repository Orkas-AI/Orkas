/**
 * Automation tasks — `isDue` boundary semantics for the 5 schedule types.
 *
 * Locks the contract the in-process scheduler relies on:
 *   - one_time: fires once at the selected date, never again after that occurrence was covered
 *   - hourly: fires after the configured interval from create / last run
 *   - daily: fires when today's HH:MM boundary is crossed AND we haven't
 *     fired since that boundary
 *   - weekly: same as daily, gated on `now.getDay() === weekday`
 *   - monthly: same as daily, gated on `now.getDate() === target` where
 *     target = min(day, lastDayOfThisMonth) so day=31 falls back to the
 *     last day in shorter months
 *
 * The schedule-math cases stay pure; scheduler-dispatch cases use isolated
 * account storage and fake wall-clock time to verify persisted outcomes.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';
import * as storage from '../../../src/main/storage';

const electronRuntime = vi.hoisted(() => ({
  idleState: 'active' as 'active' | 'idle' | 'locked' | 'unknown',
}));

const automationLogs = vi.hoisted(() => ({ records: [] as unknown[][] }));
vi.mock('../../../src/main/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/logger')>();
  return { ...actual, createLogger(scope: string) {
    if (scope !== 'auto-tasks') return actual.createLogger(scope);
    const record = (...args: unknown[]) => { automationLogs.records.push(args); };
    return { info: record, warn: record, error: record, debug: record };
  } };
});

vi.mock('electron', () => ({
  // Headless scheduler cases have no browser window to bind.
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  powerMonitor: {
    getSystemIdleState: vi.fn(() => electronRuntime.idleState),
  },
}));

// Scheduler cases run without a host window; exercise the supported unbound
// browser path instead of failing an unrelated Electron module import.
vi.mock('../../../src/main/features/web_assist', () => ({
  bindHostStartedWebAssistConversation: () => false,
}));

import {
  autoTaskAttachmentsDir,
  autoTaskDir,
  autoTaskConfigFile,
  chatAttachmentDir,
  projectAutoTaskAttachmentsDir,
  projectAutoTaskConfigFile,
  projectBindingsFile,
  projectChatAttachmentDir,
  projectMetaFile,
  userAutomationUpdateTerminalsFile,
  userLocalRoot,
  userRoot,
} from '../../../src/main/paths';
import {
  AUTO_TASK_CATCH_UP_DELAY_MS,
  AUTO_TASK_CATCH_UP_WINDOW_MS,
  armedDueAtForTest,
  catchUpBoundaryForTest,
  createTask,
  deleteTask,
  deleteAttachment,
  applyAutoTaskMutation,
  getCurrentDevice,
  getTask,
  handoffNotePath,
  hasEnabledLocalAutomations,
  isDue,
  isAutoTaskConfig,
  listAttachments,
  listTasks,
  listTasksForDisplay,
  listTaskSearchRows,
  recordRunTerminal,
  subscribeRunEnds,
  nextDueAfterRestoreForTest,
  nextDueAtForTest,
  pruneFireBoundaryClaimsForTest,
  rescheduleAllAfterSyncForTest,
  rescheduleAllForTest,
  resumeSchedulerForTest,
  runTaskNow,
  startScheduler,
  setTaskEnabled,
  stopScheduler,
  subscribeFires,
  subscribeFiresForUser,
  suspendSchedulerForTest,
  updateTask,
  uploadAttachment,
  _buildSeedTextForTest,
  _onTimerFireForTest,
  _setMarkRanFailureForTest,
  activeRunTaskId,
  recordRunStart,
  type AutoFireEvent,
  type AutoTask,
  type Schedule,
} from '../../../src/main/features/auto_tasks';
import { createAutoTasksTool } from '../../../src/main/features/auto_tasks_tool';
import { readState, setToolExtraRoots } from '../../../src/main/features/group_chat/state';
import { setCurrentLang } from '../../../src/main/i18n';
import { _setDeviceFingerprintForTests } from '../../../src/main/util/device';
import { activateUser } from '../../../src/main/features/users';

const autoRuntime = vi.hoisted(() => ({
  createConversation: vi.fn(),
  deleteConversation: vi.fn(),
  getMessagesPage: vi.fn(),
  /** Conversations that exist for the account, as the chat index would report them. */
  conversations: new Map<string, { conversation_id: string; project_id?: string; origin_auto_task_id?: string }>(),
  runSeq: 0,
  send: vi.fn(),
  getAgent: vi.fn(),
  /** The account's Agent catalog; built-ins in it are available in every project. */
  listAgentSummaries: vi.fn(async () => [] as Array<Record<string, unknown>>),
  terminalListeners: new Set<(event: Record<string, unknown>) => void>(),
  conversationListeners: new Set<(event: Record<string, unknown>) => void>(),
}));

vi.mock('../../../src/main/features/chats', () => ({
  createConversation: autoRuntime.createConversation,
  deleteConversation: autoRuntime.deleteConversation,
  getBoundAutomationConversation: async (_uid: string, cid: string, projectId: string | null) => {
    const conversation = autoRuntime.conversations.get(cid);
    return conversation && (conversation.project_id || null) === projectId ? conversation : null;
  },
  getMessagesPage: autoRuntime.getMessagesPage,
}));

function openConversation(cid: string, projectId?: string, originAutoTaskId?: string) {
  const conversation = {
    conversation_id: cid,
    ...(projectId ? { project_id: projectId } : {}),
    ...(originAutoTaskId ? { origin_auto_task_id: originAutoTaskId } : {}),
  };
  autoRuntime.conversations.set(cid, conversation);
  return conversation;
}

/** A conversation the next fire creates, recorded like the chat index would. */
function createsConversation(cid: string) {
  return async (_uid: string, opts: { projectId?: string; originAutoTaskId?: string } = {}) =>
    openConversation(cid, opts.projectId, opts.originAutoTaskId);
}

async function seedSavedConversation(taskId: string, cid: string, ownConversation = true) {
  const task = await getTask(TEST_UID, taskId);
  if (!task) throw new Error(`Unknown automation: ${taskId}`);
  const file = task.project_id
    ? projectAutoTaskConfigFile(TEST_UID, task.project_id, taskId)
    : autoTaskConfigFile(TEST_UID, taskId);
  fs.writeFileSync(file, JSON.stringify({ ...task, conversation_id: cid }));
  if (ownConversation) openConversation(cid, task.project_id ?? undefined, taskId);
}

/** The next send is accepted into the bus run `runId`. */
function admitsInto(runId: string, directMessageId?: string) {
  autoRuntime.send.mockImplementationOnce(async input => {
    await input.beforeDispatch?.({ runId, directMessageId });
    return { ok: true };
  });
}

vi.mock('../../../src/main/features/group_chat', () => ({
  send: autoRuntime.send,
  subscribeBus: (_uid: string, _cid: string, listener: (event: Record<string, unknown>) => void) => {
    autoRuntime.conversationListeners.add(listener);
    return () => { autoRuntime.conversationListeners.delete(listener); };
  },
  subscribeTaskTerminals: (listener: (event: Record<string, unknown>) => void) => {
    autoRuntime.terminalListeners.add(listener);
    return () => { autoRuntime.terminalListeners.delete(listener); };
  },
}));

vi.mock('../../../src/main/features/agents', () => ({
  getAgent: autoRuntime.getAgent,
  listAgentSummaries: autoRuntime.listAgentSummaries,
  agentPrioritySource: (agent: { source?: string; seed_source?: string }) => agent.source === 'custom'
    ? 'custom' : agent.seed_source === 'builtin' ? 'builtin' : 'platform',
}));

const TEST_UID = 'auto-unit-user';

function makeTask(schedule: Schedule, overrides: Partial<AutoTask> = {}): AutoTask {
  return {
    id: 'at_00000001',
    enabled: true,
    content: 'hello',
    schedule,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function writeProject(uid: string, projectId: string, agentIds: string[] = []) {
  const now = '2026-01-01T00:00:00';
  fs.mkdirSync(path.dirname(projectMetaFile(uid, projectId)), { recursive: true });
  fs.writeFileSync(projectMetaFile(uid, projectId), JSON.stringify({
    project_id: projectId,
    name: 'Scoped project',
    owner_uid: uid,
    created_at: now,
    updated_at: now,
  }));
  fs.writeFileSync(projectBindingsFile(uid, projectId), JSON.stringify({
    agents: agentIds,
    skills: [],
  }));
}

async function waitForSchedulerOutcome(
  condition: () => boolean,
  description: string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await Promise.resolve();
    if (condition()) return;
    await realDelay(10);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function settleSchedulerWork(): Promise<void> {
  stopScheduler();
  // Stopping timers does not cancel already-admitted filesystem work. Drain
  // those turns before removing the account, as the switch fixture does.
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
    await realDelay(0);
  }
}

function restoreTestTimezone(override: string | undefined, localTimezone: string): void {
  // Deleting TZ alone leaves the last explicit zone cached by Windows Electron.
  process.env.TZ = override ?? localTimezone;
  if (override === undefined) delete process.env.TZ;
}

beforeEach(async () => {
  await settleSchedulerWork();
  automationLogs.records.length = 0;
  _setDeviceFingerprintForTests(null);
  electronRuntime.idleState = 'active';
  _setMarkRanFailureForTest(null);
  vi.useRealTimers();
  fs.rmSync(userRoot(TEST_UID), { recursive: true, force: true });
  autoRuntime.createConversation.mockReset();
  autoRuntime.deleteConversation.mockReset();
  autoRuntime.getMessagesPage.mockReset().mockResolvedValue({ history: [] });
  autoRuntime.send.mockReset();
  autoRuntime.terminalListeners.clear();
  autoRuntime.conversationListeners.clear();
  autoRuntime.conversations.clear();
  autoRuntime.createConversation.mockImplementation(createsConversation('cid_auto'));
  autoRuntime.deleteConversation.mockImplementation(async (_uid, cid, _projectId, beforeDelete) => {
    const current = autoRuntime.conversations.get(cid);
    if (beforeDelete && (!current || !await beforeDelete(current))) return false;
    return autoRuntime.conversations.delete(cid);
  });
  autoRuntime.send.mockImplementation(async input => {
    await input.beforeDispatch?.({ runId: `run_${++autoRuntime.runSeq}` });
    return { ok: true };
  });
  autoRuntime.getAgent.mockResolvedValue(null);
});

afterEach(async () => {
  await settleSchedulerWork();
  _setDeviceFingerprintForTests(null);
  _setMarkRanFailureForTest(null);
  vi.useRealTimers();
  setCurrentLang('en');
  fs.rmSync(userRoot(TEST_UID), { recursive: true, force: true });
});

describe('seed text composition', () => {
  it('expands skill and connector chips instead of emitting raw i18n keys', () => {
    setCurrentLang('zh');
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        content: '查看 Orkas 项目最近 24h 新增的 issue。包括新建和回复。',
        recipient: { kind: 'agent', id: 'agent_codex', name: 'Codex' },
        skill: { id: 'deep-research', name: '深度研究' },
        connector: { id: 'github', name: 'GitHub' },
      },
    );
    const text = _buildSeedTextForTest(task);
    expect(text).toBe('@Codex 使用 GitHub 连接器：使用 深度研究 技能：查看 Orkas 项目最近 24h 新增的 issue。包括新建和回复。');
    expect(text).not.toContain('connectors.use_prefix');
    expect(text).not.toContain('skills.use_prefix');
  });

  it('preserves ordered text with multiple inline skills and connectors', () => {
    setCurrentLang('zh');
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        content: '鸟 水电费',
        skill: { id: 'brand-research', name: 'brand-research' },
        connector: { id: 'github', name: 'GitHub' },
        message_parts: [
          { type: 'use', kind: 'skill', id: 'brand-research', name: 'brand-research' },
          { type: 'text', text: ' 鸟 ' },
          { type: 'use', kind: 'skill', id: 'content-writer', name: 'content-writer' },
          { type: 'text', text: ' 水电费 ' },
          { type: 'use', kind: 'connector', id: 'github', name: 'GitHub' },
        ],
      },
    );

    expect(_buildSeedTextForTest(task)).toBe(
      'brand-research 技能 鸟 content-writer 技能 水电费 GitHub 连接器',
    );
  });
});

describe('task CRUD normalization', () => {
  describe.each(['plain', 'inline reference'])('%s instruction length', (format) => {
    const id = 'at_78231234';
    const schedule = { type: 'daily', hour: 9, minute: 0 } as const;
    const message = (length: number) => {
      const body = '文'.repeat(length - 2);
      return format === 'plain' ? { content: body + '📌' } : {
        content: 'stale preview',
        message_parts: [
          { type: 'text' as const, text: body },
          { type: 'use' as const, kind: 'skill' as const, id: 'writer', name: 'Writer' },
          { type: 'text' as const, text: '📌' },
        ],
      };
    };

    it('rejects an overlong create without scheduling and accepts the corrected draft at the limit', async () => {
      const rejected = await createTask(TEST_UID, { id, schedule, ...message(8001) });
      expect(rejected.ok ? 'saved' : rejected.error).toBe('content_too_long');
      expect(fs.existsSync(autoTaskConfigFile(TEST_UID, id))).toBe(false);
      expect(armedDueAtForTest(id)).toBeNull();

      const corrected = message(8000);
      expect((await createTask(TEST_UID, { id, schedule, ...corrected })).ok).toBe(true);
      const saved = await getTask(TEST_UID, id);
      expect(saved?.content).toBe('文'.repeat(7998) + '📌');
      expect(saved?.message_parts).toEqual(corrected.message_parts);
      if (format === 'inline reference') {
        expect(isAutoTaskConfig({ ...saved, ...message(8001) })).toBe(false);
      }
    });

    it('preserves the stored task and next run after an overlong edit, then allows correction', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 22, 8));
      expect((await createTask(TEST_UID, { id, schedule, ...message(7999) })).ok).toBe(true);
      const original = await getTask(TEST_UID, id);
      expect(original?.content).toBe('文'.repeat(7997) + '📌');
      const due = new Date(2026, 4, 22, 9).getTime();
      expect(armedDueAtForTest(id)).toBe(due);
      const edit = { schedule: { ...schedule, hour: 11 }, title: 'Revised' };
      const rejected = await updateTask(TEST_UID, id, { ...edit, ...message(8001) });
      expect(rejected.ok ? 'saved' : rejected.error).toBe('content_too_long');
      expect(await getTask(TEST_UID, id)).toEqual(original);
      expect(armedDueAtForTest(id)).toBe(due);

      expect((await updateTask(TEST_UID, id, { ...edit, ...message(8000) })).ok).toBe(true);
      expect((await getTask(TEST_UID, id))?.content).toBe('文'.repeat(7998) + '📌');
      expect(armedDueAtForTest(id)).toBe(new Date(2026, 4, 22, 11).getTime());
    });
  });

  it('advances the switch clock independently and assigns a fresh period only when a count limit is added', async () => {
    const created = await createTask(TEST_UID, {
      content: 'Check the feed', schedule: { type: 'daily', hour: 9, minute: 0 },
      end_condition: { type: 'count', max_runs: 3 },
    });
    if (!created.ok) throw new Error('automation fixture could not be created');
    const { id, updated_at: initialRevision } = created.task;
    expect(created.task.scheduled_count_started_at).toBe(initialRevision);
    expect(created.task.enabled_change).toEqual({ at: initialRevision, enabled: true });

    const disabled = await setTaskEnabled(TEST_UID, id, false);
    if (!disabled.ok) throw new Error('automation fixture could not be disabled');
    expect(Date.parse(disabled.task.updated_at)).toBeGreaterThan(Date.parse(initialRevision));
    expect(disabled.task.definition_updated_at).toBe(initialRevision);
    const edited = await updateTask(TEST_UID, id, { content: 'Check the revised feed', end_condition: { type: 'count', max_runs: 4 } });
    expect(edited).toMatchObject({ ok: true, task: {
      enabled: false, enabled_change: { at: disabled.task.updated_at, enabled: false },
      scheduled_count_started_at: initialRevision,
    } });
    if (!edited.ok) throw new Error('automation fixture could not be edited');
    expect(edited.task.definition_updated_at).toBe(edited.task.updated_at);

    expect(await updateTask(TEST_UID, id, { end_condition: null })).toMatchObject({ ok: true });
    const reset = await updateTask(TEST_UID, id, { end_condition: { type: 'count', max_runs: 4 } });
    if (!reset.ok) throw new Error('automation fixture did not reset its limit');
    expect(reset.task.scheduled_count_started_at).toBe(reset.task.updated_at);
    expect(reset.task.scheduled_count_started_at).not.toBe(initialRevision);
    expect(reset.task.scheduled_run_count).toBe(0);
  });

  it('persists hourly schedules and optional date/count cutoffs', async () => {
    const created = await createTask(TEST_UID, {
      id: 'at_18181818',
      content: 'poll the service',
      schedule: { type: 'hourly', interval_hours: 6 },
      end_condition: { type: 'count', max_runs: 3 },
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.schedule).toEqual({ type: 'hourly', interval_hours: 6 });
    expect(created.task.end_condition).toEqual({ type: 'count', max_runs: 3 });
    expect(created.task.scheduled_run_count).toBe(0);

    const withDate = await updateTask(TEST_UID, created.task.id, {
      end_condition: { type: 'date', date: '2026-12-31' },
    });
    expect(withDate.ok).toBe(true);
    if (!withDate.ok) return;
    expect(withDate.task.end_condition).toEqual({ type: 'date', date: '2026-12-31' });
    expect(withDate.task.scheduled_run_count).toBeUndefined();

    const oneTime = await updateTask(TEST_UID, created.task.id, {
      schedule: { type: 'one_time', at: '2027-01-01T00:00:00.000Z' },
    });
    expect(oneTime.ok).toBe(true);
    if (!oneTime.ok) return;
    expect(oneTime.task.end_condition).toBeUndefined();
    expect(oneTime.task.scheduled_run_count).toBeUndefined();
  });

  it('normalizes drafts and clears optional fields on update', async () => {
    writeProject(TEST_UID, 'p_auto_project', ['agent_a']);
    const created = await createTask(TEST_UID, {
      id: 'at_11111111',
      title: '  Project report  ',
      content: '  run the report  ',
      project_id: 'p_auto_project',
      attachments: ['brief.md', '', 42 as any],
      recipient: { kind: 'agent', id: 'agent_a', name: 'Agent A' },
      skill: { id: 'skill_a', name: 'Skill A' },
      connector: { id: 'connector_a', name: 'Connector A' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.content).toBe('run the report');
    expect(created.task.title).toBe('Project report');
    expect(created.task.project_id).toBe('p_auto_project');
    expect(created.task.attachments).toEqual(['brief.md']);

    const updated = await updateTask(TEST_UID, 'at_11111111', {
      title: '   ',
      project_id: null,
      attachments: [],
      skill: null as any,
      connector: null as any,
      schedule: { type: 'monthly', day: 31, hour: 10, minute: 30 },
      content: '  updated  ',
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.task.content).toBe('updated');
    expect(updated.task.title).toBeUndefined();
    expect(updated.task.project_id).toBeUndefined();
    expect(updated.task.attachments).toBeUndefined();
    expect(updated.task.skill).toBeUndefined();
    expect(updated.task.connector).toBeUndefined();
    expect(updated.task.schedule).toEqual({ type: 'monthly', day: 31, hour: 10, minute: 30 });
    expect(await listTasks(TEST_UID, { projectId: null })).toHaveLength(1);
    expect(fs.existsSync(autoTaskConfigFile(TEST_UID, 'at_11111111'))).toBe(true);
    expect(fs.existsSync(
      projectAutoTaskConfigFile(TEST_UID, 'p_auto_project', 'at_11111111'),
    )).toBe(false);
    expect((await getTask(TEST_UID, 'at_11111111'))?.project_id).toBeUndefined();
  });

  it('rejects nonexistent project scopes without creating an orphan task directory', async () => {
    const missingProjectId = 'p_missing_project';
    const taskId = 'at_10101010';
    const rejected = await createTask(TEST_UID, {
      id: taskId,
      content: 'run inside a project that does not exist',
      project_id: missingProjectId,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });

    expect(rejected).toEqual({ ok: false, error: 'invalid_project' });
    expect(fs.existsSync(projectAutoTaskConfigFile(TEST_UID, missingProjectId, taskId))).toBe(false);
    expect(await listTasks(TEST_UID)).toEqual([]);

    const global = await createTask(TEST_UID, {
      id: taskId,
      content: 'start as a valid global task',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(global.ok).toBe(true);

    const moved = await updateTask(TEST_UID, taskId, { project_id: missingProjectId });
    expect(moved).toEqual({ ok: false, error: 'invalid_project' });
    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      id: taskId,
      content: 'start as a valid global task',
    });
    expect(fs.existsSync(projectAutoTaskConfigFile(TEST_UID, missingProjectId, taskId))).toBe(false);
  });

  it('persists ordered message parts and derives clean legacy content', async () => {
    const messageParts = [
      { type: 'use' as const, kind: 'skill' as const, id: 'brand-research', name: 'Brand Research' },
      { type: 'text' as const, text: ' bird ' },
      { type: 'use' as const, kind: 'skill' as const, id: 'content-writer', name: 'Content Writer' },
      { type: 'text' as const, text: '  utility bill ' },
      { type: 'use' as const, kind: 'connector' as const, id: 'github', name: 'GitHub' },
    ];
    const created = await createTask(TEST_UID, {
      id: 'at_14141414',
      content: 'stale fallback text',
      message_parts: messageParts,
      skill: { id: 'brand-research', name: 'Brand Research' },
      connector: { id: 'github', name: 'GitHub' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.content).toBe('bird utility bill');
    expect(created.task.message_parts).toEqual(messageParts);
    expect((await getTask(TEST_UID, 'at_14141414'))?.message_parts).toEqual(messageParts);

    const metadataOnly = await updateTask(TEST_UID, 'at_14141414', { title: 'Renamed' });
    expect(metadataOnly.ok && metadataOnly.task.message_parts).toEqual(messageParts);

    const legacyMessageEdit = await updateTask(TEST_UID, 'at_14141414', {
      content: 'edited by a legacy client',
    });
    expect(legacyMessageEdit.ok && legacyMessageEdit.task.content).toBe('edited by a legacy client');
    expect(legacyMessageEdit.ok && legacyMessageEdit.task.message_parts).toBeUndefined();
  });

  it('preserves the assigned device on ordinary edits and explicitly rebinds to the current device', async () => {
    const created = await createTask(TEST_UID, {
      id: 'at_16161616',
      content: 'run on the assigned device',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const remoteTask = {
      ...created.task,
      device_id: '11:22:33:44:55:66',
      device_name: 'Remote workstation',
    };
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, remoteTask.id), JSON.stringify(remoteTask));

    const ordinaryEdit = await updateTask(TEST_UID, remoteTask.id, { title: 'Still remote' });
    expect(ordinaryEdit.ok).toBe(true);
    if (!ordinaryEdit.ok) return;
    expect(ordinaryEdit.task.device_id).toBe(remoteTask.device_id);
    expect(ordinaryEdit.task.device_name).toBe(remoteTask.device_name);

    const rebound = await updateTask(TEST_UID, remoteTask.id, { run_on_current_device: true });
    expect(rebound.ok).toBe(true);
    if (!rebound.ok) return;
    const current = getCurrentDevice();
    expect(rebound.task.device_id).toBe(current.id || undefined);
    expect(rebound.task.device_name).toBe(current.name);
    expect((await getTask(TEST_UID, remoteTask.id))?.device_id).toBe(current.id || undefined);
    expect((await getTask(TEST_UID, remoteTask.id))?.device_name).toBe(current.name);
  });

  it('uses the persistent installation id when no network fingerprint is available', async () => {
    _setDeviceFingerprintForTests({ id: '', name: 'No stable NIC' });
    try {
      const created = await createTask(TEST_UID, {
        id: 'at_17171717',
        content: 'run on the assigned device',
        schedule: { type: 'daily', hour: 9, minute: 0 },
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.task.device_id).toMatch(/^[0-9a-f]{32}$/i);
      expect(created.task.device_name).toBe('No stable NIC');

      const remoteTask = {
        ...created.task,
        device_id: '11:22:33:44:55:66',
        device_name: 'Remote workstation',
      };
      fs.writeFileSync(autoTaskConfigFile(TEST_UID, remoteTask.id), JSON.stringify(remoteTask));

      const rebound = await updateTask(TEST_UID, remoteTask.id, { run_on_current_device: true });
      expect(rebound.ok).toBe(true);
      if (!rebound.ok) return;
      expect(rebound.task.device_id).toBe(created.task.device_id);
      expect(rebound.task.device_name).toBe('No stable NIC');
    } finally {
      _setDeviceFingerprintForTests(null);
    }
  });

  it('migrates a locally claimed legacy MAC binding after the adapter changes', async () => {
    _setDeviceFingerprintForTests({
      id: 'aa:bb:cc:dd:ee:ff',
      name: 'Test workstation',
    });
    const taskId = 'at_18181818';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'keep running after adapter changes',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const persistentId = created.task.device_id;
    expect(persistentId).toBeTruthy();
    expect(persistentId).not.toBe('11:22:33:44:55:66');

    const legacyTask = {
      ...created.task,
      device_id: '11:22:33:44:55:66',
      device_name: 'Test workstation',
    };
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify(legacyTask));
    const claimDir = path.join(userLocalRoot(TEST_UID), 'auto_task_claims', taskId);
    fs.mkdirSync(claimDir, { recursive: true });
    fs.writeFileSync(path.join(claimDir, '1.json'), JSON.stringify({
      task_id: taskId,
      device_id: legacyTask.device_id,
    }));
    stopScheduler();
    _setDeviceFingerprintForTests({
      id: '66:55:44:33:22:11',
      name: 'Test workstation',
    });

    // Rejection must not write a migration revision before validating the edit.
    const rejected = await updateTask(TEST_UID, taskId, { content: 'x'.repeat(8001) });
    expect(rejected.ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8'))).toEqual(legacyTask);
    expect(await hasEnabledLocalAutomations(TEST_UID)).toBe(true);
    await rescheduleAllForTest(TEST_UID);

    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      device_id: persistentId,
      device_name: 'Test workstation',
    });
    expect(armedDueAtForTest(taskId)).not.toBeNull();
  });

  it('does not migrate a remote legacy MAC binding without local evidence', async () => {
    _setDeviceFingerprintForTests({
      id: 'aa:bb:cc:dd:ee:ff',
      name: 'Local workstation',
    });
    const taskId = 'at_19191919';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'stay on the remote device',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const remoteTask = {
      ...created.task,
      device_id: '11:22:33:44:55:66',
      device_name: 'Remote workstation',
    };
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify(remoteTask));
    stopScheduler();

    await rescheduleAllForTest(TEST_UID);

    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      device_id: remoteTask.device_id,
      device_name: remoteTask.device_name,
    });
    expect(armedDueAtForTest(taskId)).toBeNull();
  });

  it('continues to read legacy configs without message parts', async () => {
    const config = {
      id: 'at_15151515',
      enabled: true,
      content: 'legacy task',
      skill: { id: 'reader', name: 'Reader' },
      connector: { id: 'github', name: 'GitHub' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    fs.mkdirSync(path.dirname(autoTaskConfigFile(TEST_UID, config.id)), { recursive: true });
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, config.id), JSON.stringify(config));

    expect(await getTask(TEST_UID, config.id)).toEqual(config);
  });

  it('rejects project-scoped tasks whose recipient agent is not bound to the project', async () => {
    writeProject(TEST_UID, 'p_auto_scoped', ['agent_allowed']);

    const denied = await createTask(TEST_UID, {
      id: 'at_12121212',
      content: 'run project automation',
      project_id: 'p_auto_scoped',
      recipient: { kind: 'agent', id: 'agent_denied', name: 'Denied' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(denied).toEqual({ ok: false, error: 'invalid_recipient' });

    const allowed = await createTask(TEST_UID, {
      id: 'at_13131313',
      content: 'run project automation',
      project_id: 'p_auto_scoped',
      recipient: { kind: 'agent', id: 'agent_allowed', name: 'Allowed' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(allowed.ok).toBe(true);

    const updated = await updateTask(TEST_UID, 'at_13131313', {
      recipient: { kind: 'agent', id: 'agent_denied', name: 'Denied' },
    });
    expect(updated).toEqual({ ok: false, error: 'invalid_recipient' });
  });

  it('retains readable project automations and flags only the scope with an unreadable task', async () => {
    const target = 'p_display_target';
    const other = 'p_display_other';
    writeProject(TEST_UID, target);
    writeProject(TEST_UID, other);
    const options = { enabled: false, schedule: { type: 'daily' as const, hour: 9, minute: 0 } };
    for (const [id, project_id] of [['at_1212aabb', target], ['at_1313aabb', target], ['at_1414aabb', other]]) {
      expect(await createTask(TEST_UID, { ...options, id, project_id, content: id })).toMatchObject({ ok: true });
    }
    const file = projectAutoTaskConfigFile(TEST_UID, target, 'at_1313aabb');
    const saved = fs.readFileSync(file);
    fs.writeFileSync(file, '{');
    expect(await listTasksForDisplay(TEST_UID, { projectId: target })).toMatchObject({
      partial: true, tasks: [expect.objectContaining({ id: 'at_1212aabb' })],
    });
    expect(await listTasksForDisplay(TEST_UID, { projectId: other })).toMatchObject({
      partial: false, tasks: [expect.objectContaining({ id: 'at_1414aabb' })],
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
    fs.writeFileSync(file, saved);
    const repaired = await listTasksForDisplay(TEST_UID, { projectId: target });
    expect(repaired.partial).toBe(false);
    expect(repaired.tasks.map(task => task.id).sort()).toEqual(['at_1212aabb', 'at_1313aabb']);
  });

  it('lists committed automation runs only for the selected visible project', async () => {
    const projectId = 'p_updates', otherProject = 'p_other_updates';
    writeProject(TEST_UID, projectId);
    writeProject(TEST_UID, otherProject);
    const start = '2026-11-27T09:00:00.000Z';
    for (const [scope, title] of [[projectId, 'Selected audit'], [otherProject, 'Unrelated audit']]) {
      const result = await createTask(TEST_UID, { title, content: title, enabled: false, project_id: scope,
        schedule: { type: 'daily', hour: 9, minute: 0 } });
      if (!result.ok) throw new Error('Could not create the scoped automation');
      await recordRunStart(TEST_UID, result.task.id, 'cid_scoped_run', start);
      await recordRunTerminal(TEST_UID, result.task.id, 'cid_scoped_run', 'failed', '2026-11-27T09:01:00.000Z', start);
    }
    const automations = await import('../../../src/main/features/auto_tasks');
    const runs = await automations.listAutomationRunsForUpdates(TEST_UID, projectId);
    expect(runs.map(run => run.title)).toEqual(['Selected audit']);
    fs.unlinkSync(projectMetaFile(TEST_UID, projectId));
    expect(await automations.listAutomationRunsForUpdates(TEST_UID, projectId)).toEqual([]);
  });

  it('accepts a built-in Agent recipient in a project that never added it, leaving project bindings unchanged', async () => {
    writeProject(TEST_UID, 'p_auto_builtin', []);
    autoRuntime.listAgentSummaries.mockResolvedValue([
      { agent_id: 'c0ffee000003', name: 'BuiltinStudio', source: 'marketplace', seed_source: 'builtin', enabled: true },
      { agent_id: 'agent_unbound', name: 'Unbound', source: 'custom', enabled: true },
    ]);
    try {
      const created = await createTask(TEST_UID, {
        id: 'at_48484848',
        content: 'weekly talking-head cut',
        project_id: 'p_auto_builtin',
        recipient: { kind: 'agent', id: 'c0ffee000003', name: 'BuiltinStudio' },
        schedule: { type: 'weekly', weekday: 3, hour: 15, minute: 0 },
      });
      expect(created.ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(projectBindingsFile(TEST_UID, 'p_auto_builtin'), 'utf8')).agents).toEqual([]);

      const denied = await updateTask(TEST_UID, 'at_48484848', {
        recipient: { kind: 'agent', id: 'agent_unbound', name: 'Unbound' },
      });
      expect(denied).toEqual({ ok: false, error: 'invalid_recipient' });
    } finally {
      autoRuntime.listAgentSummaries.mockResolvedValue([]);
    }
  });

  

  it('rejects invalid drafts and ignores malformed on-disk configs', async () => {
    expect((await createTask(TEST_UID, {
      id: 'not-safe',
      content: 'hello',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).ok).toBe(false);
    expect((await createTask(TEST_UID, {
      id: 'at_22222222',
      content: 'hello',
      recipient: { kind: 'agent', id: 'agent_a', name: '' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).ok).toBe(false);
    expect((await createTask(TEST_UID, {
      id: 'at_33333333',
      content: 'hello',
      schedule: { type: 'monthly', day: 0, hour: 9, minute: 0 },
    })).ok).toBe(false);
    expect(await createTask(TEST_UID, {
      id: 'at_34343434',
      content: 'hello',
      message_parts: [{ type: 'text', text: 'hello' }],
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toEqual({ ok: false, error: 'invalid_message_parts' });
    expect(await createTask(TEST_UID, {
      id: 'at_35353535',
      content: 'hello',
      schedule: { type: 'hourly', interval_hours: 0 },
    })).toEqual({ ok: false, error: 'invalid_schedule' });
    expect(await createTask(TEST_UID, {
      id: 'at_36363636',
      content: 'hello',
      schedule: { type: 'daily', hour: 9, minute: 0 },
      end_condition: { type: 'date', date: '2026-02-31' },
    })).toEqual({ ok: false, error: 'invalid_end_condition' });
    expect(await createTask(TEST_UID, {
      id: 'at_37373737',
      content: 'hello',
      schedule: { type: 'daily', hour: 9, minute: 0 },
      end_condition: { type: 'count', max_runs: 0 },
    })).toEqual({ ok: false, error: 'invalid_end_condition' });

    fs.mkdirSync(path.dirname(autoTaskConfigFile(TEST_UID, 'at_44444444')), { recursive: true });
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, 'at_44444444'), JSON.stringify({
      id: 'at_44444444',
      enabled: true,
      content: 'bad schedule',
      schedule: { type: 'weekly', weekday: 9, hour: 9, minute: 0 },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }));
    expect(await getTask(TEST_UID, 'at_44444444')).toBeNull();
    expect(await listTasks(TEST_UID)).toEqual([]);
  });
});

describe('automation mutations', () => {
  it('applies create, update, disable, and delete through the shared applier', async () => {
    const created = await applyAutoTaskMutation(TEST_UID, {
      action: 'create',
      updates: {
        title: 'Morning review',
        content: 'Summarize yesterday and plan today.',
        schedule: { type: 'daily', hour: 9, minute: 0 },
        recipient: { kind: 'commander' },
      } as any,
    });
    expect(created.ok).toBe(true);
    expect(created.kind).toBe('created');
    expect(created.task?.title).toBe('Morning review');
    expect(created.task?.schedule).toEqual({ type: 'daily', hour: 9, minute: 0 });

    const taskId = created.taskId!;
    const updated = await applyAutoTaskMutation(TEST_UID, {
      action: 'update',
      taskId,
      updates: {
        schedule: { type: 'hourly', interval_hours: 6 },
        end_condition: { type: 'count', max_runs: 10 },
        skill: { id: 'research', name: 'Research' },
      } as any,
    });
    expect(updated.ok).toBe(true);
    expect(updated.kind).toBe('updated');
    expect(updated.task?.schedule).toEqual({ type: 'hourly', interval_hours: 6 });
    expect(updated.task?.end_condition).toEqual({ type: 'count', max_runs: 10 });
    expect(updated.task?.scheduled_run_count).toBe(0);
    expect(updated.task?.skill).toEqual({ id: 'research', name: 'Research' });

    const disabled = await applyAutoTaskMutation(TEST_UID, { action: 'disable', taskId, updates: {} });
    expect(disabled.ok).toBe(true);
    expect(disabled.kind).toBe('disabled');
    expect(disabled.task?.enabled).toBe(false);

    const deleted = await applyAutoTaskMutation(TEST_UID, { action: 'delete', taskId, updates: {} });
    expect(deleted.ok).toBe(true);
    expect(deleted.kind).toBe('deleted');
    expect(await getTask(TEST_UID, taskId)).toBeNull();
  });

  it('stages current conversation attachments named by a mutation', async () => {
    const sourceCid = 'cid_auto_source';
    const sourceDir = chatAttachmentDir(TEST_UID, sourceCid);
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'brief.md'), 'brief body');

    const created = await applyAutoTaskMutation(TEST_UID, {
      action: 'create',
      updates: {
        content: 'Use the attached brief every morning.',
        schedule: { type: 'daily', hour: 8, minute: 0 },
        attachments: ['brief.md'],
      } as any,
    }, { sourceAttachmentCid: sourceCid });

    expect(created.ok).toBe(true);
    const taskId = created.taskId!;
    expect(created.task?.attachments).toEqual(['brief.md']);
    expect(fs.readFileSync(path.join(autoTaskAttachmentsDir(TEST_UID, taskId), 'brief.md'), 'utf8')).toBe('brief body');
  });

  it('rejects an incomplete one-time input set before creation and schedules only the corrected request', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    activateUser(TEST_UID);
    const cid = 'cid_create';
    const dir = chatAttachmentDir(TEST_UID, cid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'first');
    const onSaved = vi.fn();
    const tool = createAutoTasksTool({ userId: TEST_UID, cid, onSaved });
    const at = new Date(2026, 4, 22, 9);
    const create = () => tool.execute({
      action: 'create', content: 'Compare both files', attachments: ['a.txt', 'b.txt'],
      schedule: { type: 'one_time', at: at.toISOString() },
    });
    const failed = await create();
    expect(failed.isError).toBe(true);
    expect(JSON.parse(String(failed.content))).toMatchObject({ ok: false, error: 'attachments_unavailable' });
    expect(onSaved).not.toHaveBeenCalled();
    expect(await listTasks(TEST_UID)).toEqual([]);

    fs.writeFileSync(path.join(dir, 'b.txt'), 'second');
    const saved = JSON.parse(String((await create()).content));
    expect(saved.ok).toBe(true);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(armedDueAtForTest(saved.taskId)).toBe(at.getTime());
    fs.writeFileSync(path.join(dir, 'a.txt'), 'later change');
    vi.setSystemTime(at);
    await _onTimerFireForTest(TEST_UID, saved.taskId);
    expect(autoRuntime.send).toHaveBeenCalledOnce();
    const sent = chatAttachmentDir(TEST_UID, 'cid_auto');
    expect(['a.txt', 'b.txt'].map(name => fs.readFileSync(path.join(sent, name), 'utf8'))).toEqual(['first', 'second']);
  });

  it.each(['copy', 'config'])('preserves the entire scheduled task after a chat attachment %s failure', async phase => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    activateUser(TEST_UID);
    const cid = 'cid_update';
    const dir = chatAttachmentDir(TEST_UID, cid);
    fs.mkdirSync(dir, { recursive: true });
    const attachments = ['a.txt', 'b.txt'];
    for (const name of attachments) fs.writeFileSync(path.join(dir, name), 'old ' + name);
    const tool = createAutoTasksTool({ userId: TEST_UID, cid });
    const { taskId } = JSON.parse(String((await tool.execute({
      action: 'create', content: 'Compare saved inputs', attachments, schedule: { type: 'daily', hour: 9, minute: 0 },
    })).content));
    const before = await getTask(TEST_UID, taskId);
    const due = new Date(2026, 4, 22, 9).getTime();
    expect(armedDueAtForTest(taskId)).toBe(due);
    for (const name of attachments) fs.writeFileSync(path.join(dir, name), 'new ' + name);
    const update = () => tool.execute({
      action: 'update', task_id: taskId, title: 'Revised', attachments, schedule: { type: 'daily', hour: 10, minute: 0 },
    });
    const copy = nativeFs.promises.copyFile;
    const write = storage.writeJson;
    const fault = Object.assign(new Error('injected save failure'), { code: 'EIO' });
    let injected = false;
    const copySpy = vi.spyOn(nativeFs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (phase === 'copy' && path.basename(String(from)) === 'b.txt') { injected = true; throw fault; }
      await copy(from, to, mode);
    });
    const writeSpy = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, options) => {
      if (phase === 'config' && file === autoTaskConfigFile(TEST_UID, taskId)) { injected = true; throw fault; }
      return write(file, value, options);
    });
    try {
      const failed = await update();
      expect(injected).toBe(true);
      expect(failed.isError).toBe(true);
      expect(JSON.parse(String(failed.content))).toEqual({
        ok: false, error: phase === 'copy' ? 'attachments_unavailable' : 'save_failed',
      });
    } finally {
      copySpy.mockRestore();
      writeSpy.mockRestore();
    }
    expect(await getTask(TEST_UID, taskId)).toEqual(before);
    expect(armedDueAtForTest(taskId)).toBe(due);
    const read = () => attachments.map(name => fs.readFileSync(path.join(autoTaskAttachmentsDir(TEST_UID, taskId), name), 'utf8'));
    expect(read()).toEqual(['old a.txt', 'old b.txt']);
    expect((await update()).isError).toBe(false);
    expect(armedDueAtForTest(taskId)).toBe(new Date(2026, 4, 22, 10).getTime());
    expect(read()).toEqual(['new a.txt', 'new b.txt']);
  });

  it('retains an existing input without a chat copy but rejects an unavailable addition', async () => {
    const id = 'at_81926375';
    await uploadAttachment(TEST_UID, id, 'kept.txt', Buffer.from('original'));
    await createTask(TEST_UID, {
      id, content: 'Read input', attachments: ['kept.txt'], schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    const change = (attachments: string[]) => applyAutoTaskMutation(TEST_UID, {
      action: 'update', taskId: id, updates: { attachments },
    });
    expect((await change(['kept.txt'])).ok).toBe(true);
    expect(await change(['kept.txt', 'absent.txt'])).toMatchObject({ ok: false, error: 'attachments_unavailable' });
    expect((await getTask(TEST_UID, id))?.attachments).toEqual(['kept.txt']);
    expect(await runTaskNow(TEST_UID, id)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(chatAttachmentDir(TEST_UID, 'cid_auto'), 'kept.txt'), 'utf8')).toBe('original');
  });

  it('blocks an older dispatch when a chat replaces only the bytes of an input', async () => {
    const cid = 'cid_replace';
    const dir = chatAttachmentDir(TEST_UID, cid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'input.txt'), 'first');
    const { taskId } = await applyAutoTaskMutation(TEST_UID, {
      action: 'create', updates: {
        content: 'Read input', attachments: ['input.txt'], schedule: { type: 'daily', hour: 9, minute: 0 },
      },
    }, { sourceAttachmentCid: cid });
    autoRuntime.createConversation.mockImplementationOnce(async (uid, options) => {
      fs.writeFileSync(path.join(dir, 'input.txt'), 'second');
      const saved = await applyAutoTaskMutation(TEST_UID, {
        action: 'update', taskId, updates: { attachments: ['input.txt'] },
      }, { sourceAttachmentCid: cid });
      if (!saved.ok) throw new Error('replacement failed');
      return createsConversation('cid_old')(uid, options);
    });
    expect(await runTaskNow(TEST_UID, taskId!)).toMatchObject({ ok: false });
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(chatAttachmentDir(TEST_UID, 'cid_old'), 'input.txt'))).toBe(false);
    expect(await runTaskNow(TEST_UID, taskId!)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(chatAttachmentDir(TEST_UID, 'cid_auto'), 'input.txt'), 'utf8')).toBe('second');
  });

  // Retired 2026-09-13 (review P3-2): the commander's reply used to be parsed
  // for `<auto-task>` blocks. The module must expose no text parser, so markup
  // quoted into a reply can no longer mutate automations; `bus.test.ts` pins
  // the same thing end to end.
  it('exposes no container text parser at all', async () => {
    const mod = await import('../../../src/main/features/auto_tasks');
    expect(Object.keys(mod).filter((name) => /container/i.test(name))).toEqual([]);
    expect((mod as Record<string, unknown>).extractAutoTaskContainers).toBeUndefined();
  });
});

describe('private automation diagnostics', () => {
  it('persists the chosen file and device without including their names in logs', async () => {
    const taskId = 'at_56565656';
    const name = 'Private salary forecast.txt';
    _setDeviceFingerprintForTests({ id: '00:11:22:33:44:55', name: 'Private client workstation' });
    expect(await uploadAttachment(TEST_UID, taskId, name, Buffer.from('private bytes'))).toEqual({ ok: true, name });
    const created = await createTask(TEST_UID, {
      id: taskId, content: 'Private task instructions', attachments: [name],
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok && created.task.device_name).toBe('Private client workstation');
    expect(fs.readFileSync(path.join(autoTaskAttachmentsDir(TEST_UID, taskId), name), 'utf8')).toBe('private bytes');
    expect(automationLogs.records).toHaveLength(2);
    const output = JSON.stringify(automationLogs.records);
    for (const value of [name, 'Private client workstation', 'Private task instructions', 'private bytes']) expect(output).not.toContain(value);
  });

  it('retains a failed upload and successful retry while keeping filesystem messages out of logs', async () => {
    const taskId = 'at_56565656';
    const name = 'Private salary forecast.txt';
    const target = path.join(autoTaskAttachmentsDir(TEST_UID, taskId), name);
    const message = `Private filesystem context: ${target}`;
    const original = nativeFs.writeFileSync;
    const spy = vi.spyOn(nativeFs, 'writeFileSync').mockImplementation((...args: Parameters<typeof nativeFs.writeFileSync>) => {
      if (String(args[0]) === target) throw Object.assign(new Error(message), { code: 'EACCES' });
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      expect(await uploadAttachment(TEST_UID, taskId, name, Buffer.from('private bytes'))).toEqual({ ok: false, error: message });
      expect(fs.existsSync(target)).toBe(false);
      expect(automationLogs.records).toHaveLength(1);
      const output = JSON.stringify(automationLogs.records);
      for (const value of [name, message, 'Private filesystem context', userRoot(TEST_UID)]) expect(output).not.toContain(value);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(await uploadAttachment(TEST_UID, taskId, name, Buffer.from('private bytes'))).toEqual({ ok: true, name });
    expect(fs.readFileSync(target, 'utf8')).toBe('private bytes');
  });
});

describe('attachments', () => {
  const editId = 'at_81926374';
  const draftId = '12451674-5f5c-43b1-865f-ac18190200a7';
  const name = 'input.txt';
  const edit = { draftId, added: [name, 'extra.txt'], removed: [] };
  it('commits only the selected staged input when a new automation is saved in a project', async () => {
    const project = 'p_new_input';
    writeProject(TEST_UID, project);
    await uploadAttachment(TEST_UID, editId, name, Buffer.from('selected'), draftId);
    await uploadAttachment(TEST_UID, editId, 'other.txt', Buffer.from('not selected'), draftId);
    const draft = { id: editId, project_id: project, content: 'Check input', attachments: [name],
      schedule: { type: 'daily' as const, hour: 9, minute: 0 } };
    const save = (id: string) => createTask(TEST_UID, {
      ...draft, attachmentEdit: { draftId: id, added: [name], removed: [] },
    });
    await expect(save('22451674-5f5c-43b1-865f-ac18190200a7')).rejects.toThrow();
    expect(fs.existsSync(projectAutoTaskConfigFile(TEST_UID, project, editId))).toBe(false);
    expect(await save(draftId)).toMatchObject({ ok: true });
    const dir = projectAutoTaskAttachmentsDir(TEST_UID, project, editId);
    expect(fs.readdirSync(dir)).toEqual([name]);
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('selected');
  });

  async function prepareEdit() {
    await uploadAttachment(TEST_UID, editId, name, Buffer.from('saved'));
    expect(await createTask(TEST_UID, {
      id: editId, content: 'Read saved input', attachments: [name],
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toMatchObject({ ok: true });
    for (const file of edit.added) {
      expect(await uploadAttachment(TEST_UID, editId, file, Buffer.from('draft ' + file), draftId)).toMatchObject({ ok: true });
    }
  }

  it('dispatches only committed inputs during an edit and after rejected validation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    await prepareEdit();
    expect(await updateTask(TEST_UID, editId, {
      content: 'x'.repeat(8001), attachments: edit.added, attachmentEdit: edit,
    })).toMatchObject({ ok: false, error: 'content_too_long' });
    vi.setSystemTime(new Date(2026, 4, 22, 9));
    await _onTimerFireForTest(TEST_UID, editId);
    expect(autoRuntime.send).toHaveBeenCalledOnce();
    expect(autoRuntime.send.mock.calls[0][0].attachments).toEqual([name]);
    expect(fs.readFileSync(path.join(chatAttachmentDir(TEST_UID, 'cid_auto'), name), 'utf8')).toBe('saved');
    expect(await listAttachments(TEST_UID, editId)).toEqual([name]);
  });

  it('never dispatches a stale run with bytes replaced during conversation creation', async () => {
    await prepareEdit();
    autoRuntime.createConversation.mockImplementationOnce(async (uid, options) => {
      const result = await updateTask(TEST_UID, editId, {
        attachments: [name], attachmentEdit: { draftId, added: [name], removed: [] },
      });
      if (!result.ok) throw new Error('could not save the replacement');
      return createsConversation('cid_old')(uid, options);
    });
    expect(await runTaskNow(TEST_UID, editId)).toEqual({ ok: false, error: 'attachments_unavailable' });
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(autoRuntime.conversations.size).toBe(0);
    expect(await runTaskNow(TEST_UID, editId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect(fs.readFileSync(path.join(chatAttachmentDir(TEST_UID, 'cid_auto'), name), 'utf8')).toBe('draft ' + name);
  });

  it('rolls back file replacement and addition on a record write failure and permits retry', async () => {
    await prepareEdit();
    const dir = autoTaskAttachmentsDir(TEST_UID, editId);
    const save = () => updateTask(TEST_UID, editId, { content: 'Updated', attachments: edit.added, attachmentEdit: edit });
    const original = storage.writeJson;
    const fault = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, options) => {
      if (file === autoTaskConfigFile(TEST_UID, editId)) throw new Error('record write interrupted');
      return original(file, value, options);
    });
    try { await expect(save()).rejects.toThrow('record write interrupted'); }
    finally { fault.mockRestore(); }
    expect(await getTask(TEST_UID, editId)).toMatchObject({ content: 'Read saved input', attachments: [name] });
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('saved');
    expect(await listAttachments(TEST_UID, editId)).toEqual([name]);
    expect(await save()).toMatchObject({ ok: true, task: { content: 'Updated', attachments: edit.added } });
    for (const file of edit.added) expect(fs.readFileSync(path.join(dir, file), 'utf8')).toBe('draft ' + file);
  });

  it('does not substitute a saved file for a missing staged replacement or accept an unrelated draft', async () => {
    await prepareEdit();
    for (const other of ['23165012-4c9c-4698-a607-2c98b6c414f6', '../invalid']) {
      await expect(updateTask(TEST_UID, editId, {
        attachments: [name], attachmentEdit: { draftId: other, added: [name], removed: [] },
      })).rejects.toThrow();
    }
    expect(fs.readFileSync(path.join(autoTaskAttachmentsDir(TEST_UID, editId), name), 'utf8')).toBe('saved');
  });

  it.each(['manual', 'scheduled'] as const)('blocks %s dispatch until all selected attachments are available', async source => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    const taskId = 'at_13572468';
    const attachments = ['current.md', 'baseline.md'];
    for (const name of attachments) {
      expect(await uploadAttachment(TEST_UID, taskId, name, Buffer.from(name))).toMatchObject({ ok: true });
    }
    expect(await createTask(TEST_UID, {
      id: taskId, content: 'Compare the saved reports', attachments, enabled: source === 'scheduled',
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    })).toMatchObject({ ok: true });
    const missing = path.join(autoTaskAttachmentsDir(TEST_UID, taskId), 'baseline.md');
    fs.unlinkSync(missing);
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    try {
      if (source === 'manual') {
        expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'attachments_unavailable' });
      } else {
        await _onTimerFireForTest(TEST_UID, taskId);
        await _onTimerFireForTest(TEST_UID, taskId);
      }
      expect(autoRuntime.send).not.toHaveBeenCalled();
      expect(autoRuntime.conversations.size).toBe(0);
      expect(autoRuntime.terminalListeners.size).toBe(0);
      expect(events).toMatchObject([{ type: 'fire_failed', source, error_code: 'attachments_unavailable' }]);
      const saved = await getTask(TEST_UID, taskId);
      expect(saved?.attachments).toEqual(attachments);
      expect(saved?.run_count).toBeUndefined();
      expect(saved?.enabled).toBe(false);
      expect(saved?.last_run_at).toBe(source === 'scheduled' ? '2026-05-22T09:00:00.000Z' : undefined);
      expect(fs.readFileSync(path.join(path.dirname(missing), 'current.md'), 'utf8')).toBe('current.md');

      expect(await uploadAttachment(TEST_UID, taskId, 'baseline.md', Buffer.from('baseline.md')))
        .toMatchObject({ ok: true });
      expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
      expect(autoRuntime.send).toHaveBeenCalledOnce();
      expect(autoRuntime.send.mock.calls[0][0].attachments).toEqual(attachments);
      expect((await getTask(TEST_UID, taskId))?.run_count).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it('rolls back only copies added by a failed launch in an existing conversation', async () => {
    const taskId = 'at_13572468';
    const cid = 'cid_source';
    const attachments = ['history.md', 'current.md', 'baseline.md'];
    for (const name of attachments) await uploadAttachment(TEST_UID, taskId, name, Buffer.from(name));
    expect(await createTask(TEST_UID, {
      id: taskId, content: 'Compare the saved reports', attachments, enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toMatchObject({ ok: true });
    await seedSavedConversation(taskId, cid);
    const directory = chatAttachmentDir(TEST_UID, cid);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'history.md'), 'history.md');
    fs.writeFileSync(path.join(directory, 'current.md'), 'Earlier, different bytes');
    fs.unlinkSync(path.join(autoTaskAttachmentsDir(TEST_UID, taskId), 'baseline.md'));

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'attachments_unavailable' });
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory).sort()).toEqual(['current.md', 'history.md']);
    expect(fs.readFileSync(path.join(directory, 'history.md'), 'utf8')).toBe('history.md');
    expect(fs.readFileSync(path.join(directory, 'current.md'), 'utf8')).toBe('Earlier, different bytes');
  });

  it('keeps a newly created conversation that already received a message when cleanup begins', async () => {
    const taskId = 'at_13572468';
    expect(await createTask(TEST_UID, {
      id: taskId, content: 'Read the brief', attachments: ['unavailable.md'], enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toMatchObject({ ok: true });
    autoRuntime.getMessagesPage.mockResolvedValue({ history: [{ text: 'A message from another window' }] });

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'attachments_unavailable' });
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(autoRuntime.conversations.has('cid_auto')).toBe(true);
  });

  it('preserves a reused conversation attachment and reuses the distinct task copy on later runs', async () => {
    const taskId = 'at_13572468';
    await uploadAttachment(TEST_UID, taskId, 'brief.md', Buffer.from('automation input'));
    expect((await createTask(TEST_UID, { id: taskId, content: 'Read the brief', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 }, attachments: ['brief.md'],
    })).ok).toBe(true);
    await seedSavedConversation(taskId, 'cid_source');
    const dir = chatAttachmentDir(TEST_UID, 'cid_source');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'brief.md'), 'earlier user input');
    for (let run = 0; run < 2; run += 1) {
      expect((await runTaskNow(TEST_UID, taskId)).ok).toBe(true);
      const names = autoRuntime.send.mock.calls.at(-1)![0].attachments;
      expect(names).toHaveLength(1);
      expect(names[0]).not.toBe('brief.md');
      expect(fs.readFileSync(path.join(dir, names[0]), 'utf8')).toBe('automation input');
      expect(fs.readFileSync(path.join(dir, 'brief.md'), 'utf8')).toBe('earlier user input');
    }
    expect(autoRuntime.send.mock.calls[0][0].attachments).toEqual(autoRuntime.send.mock.calls[1][0].attachments);
    expect(fs.readdirSync(dir)).toHaveLength(2);
    const [previousCopy] = autoRuntime.send.mock.calls[0][0].attachments;
    fs.writeFileSync(path.join(dir, previousCopy), 'user edited the earlier copy');
    expect((await runTaskNow(TEST_UID, taskId)).ok).toBe(true);
    const [nextCopy] = autoRuntime.send.mock.calls.at(-1)![0].attachments;
    expect(nextCopy).not.toBe(previousCopy);
    expect(fs.readFileSync(path.join(dir, previousCopy), 'utf8')).toBe('user edited the earlier copy');
    expect(fs.readFileSync(path.join(dir, nextCopy), 'utf8')).toBe('automation input');
    expect(fs.readFileSync(path.join(autoTaskAttachmentsDir(TEST_UID, taskId), 'brief.md'), 'utf8')).toBe('automation input');
  });

  it.skipIf(process.platform === 'win32')('does not copy a task attachment through a linked conversation directory', async () => {
    const taskId = 'at_35792468';
    await uploadAttachment(TEST_UID, taskId, 'brief.md', Buffer.from('automation input'));
    await createTask(TEST_UID, { id: taskId, content: 'Read the brief', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 }, attachments: ['brief.md'],
    });
    await seedSavedConversation(taskId, 'cid_source');
    const dir = chatAttachmentDir(TEST_UID, 'cid_source');
    const outside = path.join(userLocalRoot(TEST_UID), 'preserved-attachments');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'brief.md'), 'untouched');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(outside, dir, 'dir');
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'attachments_unavailable' });
    expect(fs.readFileSync(path.join(outside, 'brief.md'), 'utf8')).toBe('untouched');
    expect(fs.readdirSync(outside)).toEqual(['brief.md']);
    expect(autoRuntime.send).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('never writes through an existing attachment symlink when a conversation is reused', async () => {
    const taskId = 'at_24681357';
    await uploadAttachment(TEST_UID, taskId, 'brief.md', Buffer.from('automation input'));
    await createTask(TEST_UID, { id: taskId, content: 'Read the brief', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 }, attachments: ['brief.md'],
    });
    await seedSavedConversation(taskId, 'cid_source');
    const dir = chatAttachmentDir(TEST_UID, 'cid_source');
    const outside = path.join(userLocalRoot(TEST_UID), 'preserved.md');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'untouched');
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(outside, path.join(dir, 'brief.md'));
    expect((await runTaskNow(TEST_UID, taskId)).ok).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
    expect(fs.lstatSync(path.join(dir, 'brief.md')).isSymbolicLink()).toBe(true);
    const [name] = autoRuntime.send.mock.calls.at(-1)![0].attachments;
    expect(name).not.toBe('brief.md');
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('automation input');
  });

  it.each(['file', 'directory'])('scope migration preserves attachments when a destination %s conflicts', async (conflict) => {
    const projectId = 'p_auto_move';
    const taskId = 'at_56565656';
    writeProject(TEST_UID, projectId);
    expect((await createTask(TEST_UID, {
      id: taskId, content: 'Keep both original files', project_id: projectId,
      schedule: { type: 'daily', hour: 9, minute: 0 }, attachments: ['alpha.txt', 'beta.txt'],
    })).ok).toBe(true);
    for (const name of ['alpha.txt', 'beta.txt']) await uploadAttachment(TEST_UID, taskId, name, Buffer.from(`original ${name}`));
    const sourceDir = projectAutoTaskAttachmentsDir(TEST_UID, projectId, taskId);
    const sourceConfig = fs.readFileSync(projectAutoTaskConfigFile(TEST_UID, projectId, taskId), 'utf8');
    const targetDir = autoTaskAttachmentsDir(TEST_UID, taskId);
    fs.mkdirSync(targetDir, { recursive: true });
    if (conflict === 'file') fs.writeFileSync(path.join(targetDir, 'beta.txt'), 'modified beta.txt');
    else fs.mkdirSync(path.join(targetDir, 'beta.txt'));
    let rejected = false;
    try { await updateTask(TEST_UID, taskId, { project_id: null }); } catch { rejected = true; }
    expect({ rejected, sourcePresent: fs.existsSync(sourceDir), newConfig: fs.existsSync(autoTaskConfigFile(TEST_UID, taskId)) })
      .toEqual({ rejected: true, sourcePresent: true, newConfig: false });
    expect(fs.readFileSync(projectAutoTaskConfigFile(TEST_UID, projectId, taskId), 'utf8')).toBe(sourceConfig);
    for (const name of ['alpha.txt', 'beta.txt']) expect(fs.readFileSync(path.join(sourceDir, name), 'utf8')).toBe(`original ${name}`);
    expect(fs.readdirSync(targetDir)).toEqual(['beta.txt']);
    if (conflict === 'file') expect(fs.readFileSync(path.join(targetDir, 'beta.txt'), 'utf8')).toBe('modified beta.txt');
    else expect(fs.statSync(path.join(targetDir, 'beta.txt')).isDirectory()).toBe(true);
    // Resolve only the conflicting draft entry, then retry the exact move.
    fs.rmSync(path.join(targetDir, 'beta.txt'), { recursive: true });
    expect((await updateTask(TEST_UID, taskId, { project_id: null })).ok).toBe(true);
    expect((await getTask(TEST_UID, taskId))?.project_id).toBeUndefined();
    for (const name of ['alpha.txt', 'beta.txt']) expect(fs.readFileSync(path.join(targetDir, name), 'utf8')).toBe(`original ${name}`);
    expect(fs.existsSync(sourceDir)).toBe(false);
  });

  it.each(['copy', 'config', 'activation', 'source-handoff'])(
    'scope migration preserves both directories after a %s failure and retries', async (phase) => {
      const projectId = 'p_auto_move';
      const taskId = 'at_56565656';
      writeProject(TEST_UID, projectId);
      expect((await createTask(TEST_UID, {
        id: taskId, content: 'Preserve on failure', project_id: projectId,
        schedule: { type: 'daily', hour: 9, minute: 0 }, attachments: ['source.txt'],
      })).ok).toBe(true);
      await uploadAttachment(TEST_UID, taskId, 'source.txt', Buffer.from('source bytes'));
      const sourceConfigPath = projectAutoTaskConfigFile(TEST_UID, projectId, taskId);
      const sourceRoot = path.dirname(sourceConfigPath);
      const before = fs.readFileSync(sourceConfigPath, 'utf8');
      const due = armedDueAtForTest(taskId);
      const targetRoot = autoTaskDir(TEST_UID, taskId);
      const targetAttachments = autoTaskAttachmentsDir(TEST_UID, taskId);
      fs.mkdirSync(targetAttachments, { recursive: true });
      fs.writeFileSync(path.join(targetAttachments, 'draft.txt'), 'draft bytes');
      const fault = Object.assign(new Error('injected migration failure'), { code: 'ENOSPC' });
      const copy = nativeFs.copyFileSync;
      const renameSync = nativeFs.renameSync;
      const rename = nativeFs.promises.rename.bind(nativeFs.promises);
      let injected = false;
      const copySpy = vi.spyOn(nativeFs, 'copyFileSync').mockImplementation((from, to, mode) => {
        if (phase === 'copy' && String(from).startsWith(sourceRoot + path.sep)) { injected = true; throw fault; }
        copy(from, to, mode);
      });
      const renameSpy = vi.spyOn(nativeFs.promises, 'rename').mockImplementation(async (from, to) => {
        const stagedConfig = path.basename(String(to)) === 'config.json' && String(to).includes('.install-');
        if ((phase === 'config' && stagedConfig) || (phase === 'activation' && String(to) === targetRoot)) {
          if (!injected) { injected = true; throw fault; }
        }
        await rename(from, to);
      });
      const sourceSpy = vi.spyOn(nativeFs, 'renameSync').mockImplementation((from, to) => {
        if (phase === 'source-handoff' && String(from) === sourceRoot) { injected = true; throw fault; }
        renameSync(from, to);
      });
      syncBuiltinESMExports();
      try {
        await expect(updateTask(TEST_UID, taskId, { project_id: null })).rejects.toThrow(fault);
        expect(injected).toBe(true);
        expect(fs.readFileSync(sourceConfigPath, 'utf8')).toBe(before);
        expect(fs.readFileSync(path.join(sourceRoot, 'attachments', 'source.txt'), 'utf8')).toBe('source bytes');
        expect(fs.readdirSync(targetRoot)).toEqual(['attachments']);
        expect(fs.readdirSync(targetAttachments)).toEqual(['draft.txt']);
        expect(fs.readFileSync(path.join(targetAttachments, 'draft.txt'), 'utf8')).toBe('draft bytes');
        expect(armedDueAtForTest(taskId)).toBe(due);
        expect(autoRuntime.send).not.toHaveBeenCalled();
      } finally {
        copySpy.mockRestore(); renameSpy.mockRestore(); sourceSpy.mockRestore(); syncBuiltinESMExports();
      }
      expect((await updateTask(TEST_UID, taskId, { project_id: null })).ok).toBe(true);
      expect(await listTasks(TEST_UID)).toHaveLength(1);
      expect(fs.existsSync(sourceRoot)).toBe(false);
      expect(fs.readFileSync(path.join(targetAttachments, 'source.txt'), 'utf8')).toBe('source bytes');
      expect(fs.readFileSync(path.join(targetAttachments, 'draft.txt'), 'utf8')).toBe('draft bytes');
    },
  );

  it('scope migration reuses equal-byte attachments and retains unrelated draft files', async () => {
    const taskId = 'at_56565656';
    const projectId = 'p_auto_move';
    writeProject(TEST_UID, projectId);
    await createTask(TEST_UID, { id: taskId, project_id: projectId, content: 'Preserve all bytes',
      schedule: { type: 'daily', hour: 9, minute: 0 }, attachments: ['same.txt'] });
    await uploadAttachment(TEST_UID, taskId, 'same.txt', Buffer.from('identical bytes'));
    const target = autoTaskAttachmentsDir(TEST_UID, taskId);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'same.txt'), 'identical bytes');
    fs.writeFileSync(path.join(target, 'draft.txt'), 'unrelated draft');
    expect((await updateTask(TEST_UID, taskId, { project_id: null })).ok).toBe(true);
    expect(await listTasks(TEST_UID)).toHaveLength(1);
    expect(fs.readFileSync(path.join(target, 'same.txt'), 'utf8')).toBe('identical bytes');
    expect(fs.readFileSync(path.join(target, 'draft.txt'), 'utf8')).toBe('unrelated draft');
    expect(fs.existsSync(projectAutoTaskConfigFile(TEST_UID, projectId, taskId))).toBe(false);
  });

  it('sanitizes uploaded names, filters non-files, and deletes by sanitized name', async () => {
    const taskId = 'at_55555555';
    expect((await uploadAttachment(TEST_UID, taskId, '.env', Buffer.from('secret'))).ok).toBe(false);
    expect((await uploadAttachment(TEST_UID, 'bad-id', 'brief.md', Buffer.from('brief'))).ok).toBe(false);

    const nested = await uploadAttachment(TEST_UID, taskId, 'nested\\brief.md', Buffer.from('nested'));
    // Directory components are discarded with the same semantics on every host.
    expect(nested).toEqual({ ok: true, name: 'brief.md' });
    const browserFakePath = await uploadAttachment(
      TEST_UID,
      taskId,
      'C:\\fakepath\\windows-brief.md',
      Buffer.from('windows'),
    );
    expect(browserFakePath).toEqual({ ok: true, name: 'windows-brief.md' });
    const escaped = await uploadAttachment(TEST_UID, taskId, '../escape.md', Buffer.from('escape'));
    expect(escaped).toEqual({ ok: true, name: 'escape.md' });

    const dir = autoTaskAttachmentsDir(TEST_UID, taskId);
    fs.writeFileSync(path.join(dir, '.DS_Store'), 'metadata');
    fs.mkdirSync(path.join(dir, 'not-a-file'));
    expect((await listAttachments(TEST_UID, taskId)).sort()).toEqual([
      'brief.md',
      'escape.md',
      'windows-brief.md',
    ]);

    expect((await deleteAttachment(TEST_UID, taskId, '../escape.md')).ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'escape.md'))).toBe(false);
    expect((await deleteAttachment(TEST_UID, taskId, 'nested\\brief.md')).ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'brief.md'))).toBe(false);
    expect(await listAttachments(TEST_UID, 'bad-id')).toEqual([]);
  });

  it('adopts config-less draft attachments when creating a project task', async () => {
    const projectId = 'p_auto_draft';
    const taskId = 'at_56565656';
    writeProject(TEST_UID, projectId);

    expect((await uploadAttachment(TEST_UID, taskId, 'brief.md', Buffer.from('draft brief'))).ok).toBe(true);
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'use the project brief',
      project_id: projectId,
      attachments: ['brief.md'],
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });

    expect(created.ok).toBe(true);
    expect(fs.existsSync(projectAutoTaskConfigFile(TEST_UID, projectId, taskId))).toBe(true);
    expect(fs.readFileSync(path.join(projectAutoTaskAttachmentsDir(TEST_UID, projectId, taskId), 'brief.md'), 'utf8'))
      .toBe('draft brief');
    expect(fs.existsSync(autoTaskDir(TEST_UID, taskId))).toBe(false);
  });
});

function emitTerminal(event: Record<string, unknown>): void {
  for (const listener of [...autoRuntime.terminalListeners]) listener(event);
}

describe('automation launch binding', () => {
  it('lets a scheduled one-time run join a concurrent manual launch in the same conversation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    const taskId = 'at_13572468';
    expect(await createTask(TEST_UID, {
      id: taskId, content: 'Read the report',
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    })).toMatchObject({ ok: true });
    autoRuntime.createConversation.mockImplementation((_uid, options) =>
      Promise.resolve(openConversation(options.conversationId, options.projectId, options.originAutoTaskId)));
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    autoRuntime.send.mockImplementationOnce(async input => {
      await held;
      await input.beforeDispatch({ runId: 'run_manual' });
      return { ok: true };
    });
    const immediate = runTaskNow(TEST_UID, taskId);
    let scheduled: Promise<void> | undefined;
    try {
      await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1, 'manual admission');
      scheduled = _onTimerFireForTest(TEST_UID, taskId);
      for (let tries = 0; tries < 100 && (await getTask(TEST_UID, taskId))?.enabled; tries++) {
        await realDelay(10);
      }
      expect(await getTask(TEST_UID, taskId)).toMatchObject({
        enabled: false, last_run_at: '2026-05-22T09:00:00.000Z',
        conversation_id: autoRuntime.send.mock.calls[0][0].cid,
      });
      expect(autoRuntime.send).toHaveBeenCalledOnce();
    } finally {
      resume();
      await Promise.all([immediate, scheduled]);
    }
    expect(await immediate).toMatchObject({ ok: true });
    expect(autoRuntime.conversations.size).toBe(1);
    expect(autoRuntime.send.mock.calls).toHaveLength(2);
    expect(new Set(autoRuntime.send.mock.calls.map(([input]) => input.cid)).size).toBe(1);
    const saved = await getTask(TEST_UID, taskId);
    expect(saved).toMatchObject({ run_count: 2, enabled: false });
    expect(saved?.previous_run?.started_at).toBe(saved?.last_run?.started_at);
    emitTerminal({
      run_id: 'run_manual', user_id: TEST_UID, conversation_id: saved?.conversation_id,
      kind: 'automation', status: 'failed', finished_at_ms: Date.now(),
    });
    expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe('running');
  });

  it('releases a failed first binding so a later launch can proceed, even while another task starts', async () => {
    const taskId = 'at_13572468';
    const otherId = 'at_24681357';
    for (const id of [taskId, otherId]) {
      expect(await createTask(TEST_UID, {
        id, content: 'Read the report', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
      })).toMatchObject({ ok: true });
    }
    autoRuntime.createConversation.mockImplementation((_uid, options) =>
      Promise.resolve(openConversation(options.conversationId, options.projectId, options.originAutoTaskId)));
    const original = storage.writeJson;
    let injected = false;
    const fault = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, options) => {
      const next = value as AutoTask;
      if (!injected && file === autoTaskConfigFile(TEST_UID, taskId) && next.conversation_id && !next.last_run) {
        injected = true;
        throw Object.assign(new Error('Controlled first binding failure'), { code: 'EACCES' });
      }
      return original(file, value, options);
    });
    try {
      expect(await runTaskNow(TEST_UID, taskId)).toMatchObject({ ok: false });
      expect(injected).toBe(true);
      expect(autoRuntime.send).not.toHaveBeenCalled();
      expect(autoRuntime.conversations.size).toBe(0);
      expect((await getTask(TEST_UID, taskId))?.conversation_id).toBeUndefined();
      expect((await getTask(TEST_UID, taskId))?.run_count).toBeUndefined();
    } finally {
      fault.mockRestore();
    }
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    autoRuntime.send.mockImplementationOnce(async input => {
      await held;
      await input.beforeDispatch({ runId: 'run_repaired' });
      return { ok: true };
    });
    const repaired = runTaskNow(TEST_UID, taskId);
    let independent: Promise<unknown> | undefined;
    try {
      await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1, 'the recovered admission');
      independent = runTaskNow(TEST_UID, otherId);
      await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 2, 'the independent admission');
      expect(await independent).toMatchObject({ ok: true });
    } finally {
      resume();
      await Promise.all([repaired, independent]);
    }
    expect(await repaired).toMatchObject({ ok: true });
    expect(autoRuntime.conversations.size).toBe(2);
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
  });

  it('retains the conversation binding when admission could not be confirmed', async () => {
    const taskId = 'at_13572468';
    expect(await createTask(TEST_UID, {
      id: taskId, content: 'Read the report', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toMatchObject({ ok: true });
    autoRuntime.send.mockResolvedValueOnce({ ok: false, error: 'Unknown dispatch result' });
    expect(await runTaskNow(TEST_UID, taskId)).toMatchObject({ ok: false });
    expect(await getTask(TEST_UID, taskId)).toMatchObject({ conversation_id: 'cid_auto' });
    expect((await getTask(TEST_UID, taskId))?.run_count).toBeUndefined();
    expect(autoRuntime.conversations.size).toBe(1);
    expect(autoRuntime.send).toHaveBeenCalledOnce();
  });

  it('keeps a waiting manual launch valid when scheduled timers are replaced', async () => {
    const taskId = 'at_13572468';
    expect(await createTask(TEST_UID, {
      id: taskId, content: 'Read the report', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toMatchObject({ ok: true });
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    autoRuntime.send.mockImplementationOnce(async input => {
      await held;
      await input.beforeDispatch({ runId: 'run_manual' });
      return { ok: true };
    });
    const first = runTaskNow(TEST_UID, taskId);
    let second: Promise<unknown> | undefined;
    try {
      await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1, 'manual admission');
      second = runTaskNow(TEST_UID, taskId);
      await getTask(TEST_UID, taskId);
      stopScheduler();
    } finally {
      resume();
      await Promise.all([first, second]);
    }
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true, cid: 'cid_auto' });
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
  });
});

describe('run facts and handoff', () => {
  const daily = { type: 'daily', hour: 9, minute: 0 } as const;
  const untilStatus = async (taskId: string, status: string) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await getTask(TEST_UID, taskId))?.last_run?.status === status) return;
      await realDelay(10);
    }
    throw new Error(`run status never became ${status}`);
  };

  it.each(['before-send-returns', 'during-start-save'])('retains its run terminal received %s', async timing => {
    const taskId = 'at_61616161';
    expect((await createTask(TEST_UID, { id: taskId, content: 'quick job', schedule: daily })).ok).toBe(true);
    const endedAt = Date.now();
    const { setActivityFailure } = await import('../../../src/main/features/task_update_failure');
    const terminal = () => {
      const event = { run_id: 'run_quick', user_id: TEST_UID, conversation_id: 'cid_auto',
        kind: 'automation', status: 'failed', finished_at_ms: endedAt, failure: { error_code: 'provider_timeout' } };
      setActivityFailure(event, { messageId: 'quick_reply', note: 'Quick job timed out' });
      emitTerminal(event);
    };
    const writeJson = storage.writeJson;
    let emitted = false;
    const writing = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value) => {
      await writeJson(file, value);
      if (timing === 'during-start-save' && !emitted && (value as AutoTask)?.last_run?.status === 'running') {
        emitted = true;
        terminal();
      }
    });
    // A fast run can finish before send returns.
    if (timing === 'before-send-returns') {
      autoRuntime.send.mockImplementationOnce(async input => {
        await input.beforeDispatch?.({ runId: 'run_quick' });
        terminal();
        return { ok: true };
      });
    } else {
      admitsInto('run_quick');
    }
    try {
      expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
      await untilStatus(taskId, 'failed');
      expect(await getTask(TEST_UID, taskId)).toMatchObject({ run_count: 1,
        last_run: { cid: 'cid_auto', status: 'failed', ended_at: new Date(endedAt).toISOString(), failure_code: 'provider_timeout' } });
      const receipt = JSON.parse(fs.readFileSync(userAutomationUpdateTerminalsFile(TEST_UID), 'utf8'));
      expect(receipt.history).toContainEqual(expect.objectContaining({ automationId: taskId, failureNote: 'Quick job timed out' }));
      expect(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8')).not.toContain('Quick job timed out');
      expect(autoRuntime.terminalListeners.size).toBe(0);
    } finally { writing.mockRestore(); }
  });

  it.each(['rejected', 'thrown'])('discards an early terminal when send is %s without counting a run', async outcome => {
    const taskId = 'at_62626262';
    expect((await createTask(TEST_UID, { id: taskId, content: 'not admitted', schedule: daily })).ok).toBe(true);
    autoRuntime.send.mockImplementationOnce(async () => {
      emitTerminal({ run_id: 'run_rejected', user_id: TEST_UID, conversation_id: 'cid_auto', 
        status: 'failed', finished_at_ms: Date.now() });
      if (outcome === 'thrown') throw new Error('dispatch unavailable');
      return { ok: false, error: 'dispatch unavailable' };
    });
    expect(await runTaskNow(TEST_UID, taskId)).toMatchObject({ ok: false });
    expect(await getTask(TEST_UID, taskId)).not.toHaveProperty('last_run');
    expect(await getTask(TEST_UID, taskId)).not.toHaveProperty('run_count');
    expect(autoRuntime.terminalListeners.size).toBe(0);
  });

  it('records each run it starts, keeps the one before it, and closes it on its own bus terminal', async () => {
    const taskId = 'at_60606060';
    expect((await createTask(TEST_UID, { id: taskId, content: 'weekly digest', schedule: daily })).ok).toBe(true);

    admitsInto('run_first');
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    const first = await getTask(TEST_UID, taskId);
    expect(first?.run_count).toBe(1);
    expect(first?.last_run).toMatchObject({ cid: 'cid_auto', status: 'running' });
    expect(first?.previous_run).toBeUndefined();
    // The run's conversation may write the task's handoff directory and
    // nothing else of the task: config.json stays behind the tool.
    const handoffDir = path.dirname(handoffNotePath(TEST_UID, first!));
    expect(path.basename(handoffDir)).toBe('handoff');
    expect(fs.existsSync(handoffDir)).toBe(true);
    expect((await readState(TEST_UID, 'cid_auto')).tool_extra_roots).toEqual([handoffDir]);

    // Terminals of other conversations or of later chat in this one are not this run's.
    emitTerminal({ run_id: 'run_elsewhere', user_id: TEST_UID, conversation_id: 'cid_other',  status: 'failed', finished_at_ms: Date.now() });
    emitTerminal({ run_id: 'run_later_chat', user_id: TEST_UID, conversation_id: 'cid_auto',  status: 'failed', finished_at_ms: Date.now() });
    await realDelay(20);
    expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe('running');
    const endedAt = Date.UTC(2026, 4, 22, 9, 5, 0);
    emitTerminal({ run_id: 'run_first', user_id: TEST_UID, conversation_id: 'cid_auto',  status: 'completed', finished_at_ms: endedAt });
    await untilStatus(taskId, 'completed');
    const closed = await getTask(TEST_UID, taskId);
    expect(closed?.last_run).toEqual({
      cid: 'cid_auto', started_at: first!.last_run!.started_at, ended_at: new Date(endedAt).toISOString(), status: 'completed',
    });
    expect(autoRuntime.terminalListeners.size).toBe(0);

    // The next run continues in the same conversation.
    await realDelay(2);
    admitsInto('run_second');
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    const second = await getTask(TEST_UID, taskId);
    expect(second?.run_count).toBe(2);
    expect(second?.previous_run).toEqual(closed?.last_run);
    expect(second?.last_run).toMatchObject({ cid: 'cid_auto', status: 'running' });
    expect(second?.last_run?.started_at).not.toBe(closed?.last_run?.started_at);
    // A late terminal for the earlier run changes nothing, even though it ran
    // in the same conversation.
    await recordRunTerminal(TEST_UID, taskId, 'cid_auto', 'failed', new Date().toISOString(), closed!.last_run!.started_at);
    expect((await getTask(TEST_UID, taskId))?.previous_run?.status).toBe('completed');
    expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe('running');
  });

  it('preserves handoff files and drops malformed run facts on read', async () => {
    try {
      const taskId = 'at_61616161';
      expect((await createTask(TEST_UID, { id: taskId, content: 'weekly digest', schedule: daily })).ok).toBe(true);
      const notePath = handoffNotePath(TEST_UID, (await getTask(TEST_UID, taskId))!);
      const handoffDir = path.dirname(notePath);
      fs.mkdirSync(handoffDir, { recursive: true });
      const stale = path.join(handoffDir, 'older.csv');
      fs.writeFileSync(stale, 'a,b\n');
      const earlier = new Date(Date.now() - 60_000);
      fs.utimesSync(stale, earlier, earlier);

      expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
      fs.writeFileSync(notePath, '# handoff\nlast total 42\n');
      await recordRunTerminal(TEST_UID, taskId, 'cid_auto', 'completed', new Date().toISOString());

      // Malformed run facts are dropped on read; the task itself stays usable.
      const raw = JSON.parse(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8'));
      fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify({
        ...raw, run_count: -1, last_run: 'yesterday', previous_run: { cid: '../x', status: 'completed', started_at: 'now' },
        conversation_id: '../chats',
      }));
      const task = await getTask(TEST_UID, taskId);
      expect(task?.content).toBe('weekly digest');
      expect(task).not.toHaveProperty('conversation_id');
      expect(task).not.toHaveProperty('run_count');
      expect(task).not.toHaveProperty('last_run');
      expect(task).not.toHaveProperty('previous_run');
    } finally {
    }
  });
});

describe('run conversation', () => {
  const daily = { type: 'daily', hour: 9, minute: 0 } as const;
  const emitTerminal = (event: Record<string, unknown>) => {
    for (const listener of [...autoRuntime.terminalListeners]) listener(event);
  };
  const sentTo = () => autoRuntime.send.mock.calls.map(([input]) => input.cid);
  const createdFrom = async (cid: string, updates: Record<string, unknown> = {}) => {
    const tool = createAutoTasksTool({ userId: TEST_UID, cid });
    const output = await tool.execute({ action: 'create', content: 'check the overnight replies', schedule: daily, ...updates });
    const result = JSON.parse(String(output.content));
    if (!result.ok || !result.taskId) throw new Error(result.error || 'automation was not created');
    return result.taskId as string;
  };
  const createdWithRunConversation = async (cid: string, updates: Record<string, unknown> = {}) => {
    const taskId = await createdFrom('cid_creator', updates);
    await seedSavedConversation(taskId, cid);
    return taskId;
  };

  it('opens a conversation on the first run of a task made in Auto and keeps every later run in it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    const taskId = 'at_70707070';
    expect((await createTask(TEST_UID, { id: taskId, title: 'Morning brief', content: 'summarize overnight mail', schedule: daily })).ok).toBe(true);

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    vi.setSystemTime(new Date(2026, 4, 22, 9, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);
    vi.setSystemTime(new Date(2026, 4, 22, 9, 30, 0));
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.createConversation).toHaveBeenCalledWith(TEST_UID, {
      kind: 'normal', title: 'Morning brief', originAutoTaskId: taskId, conversationId: expect.any(String),
    });
    expect(sentTo()).toEqual(['cid_auto', 'cid_auto', 'cid_auto']);
    expect(autoRuntime.send.mock.calls.map(([input]) => input.automationRecipient)).toEqual([
      { id: 'commander', initializeReplyTarget: true },
      { id: 'commander', initializeReplyTarget: false },
      { id: 'commander', initializeReplyTarget: false },
    ]);
    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      run_count: 3, last_run: { cid: 'cid_auto' }, previous_run: { cid: 'cid_auto' },
    });
    expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
  });

  it('runs automations created from a conversation in that conversation, from their first run', async () => {
    openConversation('cid_source');
    const firstId = await createdFrom('cid_source');
    const secondId = await createdFrom('cid_source', { content: 'summarize feedback' });
    const boundIds = async () => (await listTaskSearchRows(TEST_UID))
      .filter(row => row.conversation_id === 'cid_source').map(row => row.id).sort();
    expect(await boundIds()).toEqual([firstId, secondId].sort());


    expect(await runTaskNow(TEST_UID, firstId)).toEqual({ ok: true, cid: 'cid_source' });
    expect(await runTaskNow(TEST_UID, secondId)).toEqual({ ok: true, cid: 'cid_source' });
    expect(await runTaskNow(TEST_UID, firstId)).toEqual({ ok: true, cid: 'cid_source' });

    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(sentTo()).toEqual(['cid_source', 'cid_source', 'cid_source']);
    // The conversation keeps the reply target its owner chose.
    expect(autoRuntime.send.mock.calls.map(([input]) => input.automationRecipient)).toEqual([
      { id: 'commander', initializeReplyTarget: false },
      { id: 'commander', initializeReplyTarget: false },
      { id: 'commander', initializeReplyTarget: false },
    ]);
    expect(await getTask(TEST_UID, firstId)).toMatchObject({
      conversation_id: 'cid_source', run_count: 2, last_run: { cid: 'cid_source' },
    });
    expect(await getTask(TEST_UID, secondId)).toMatchObject({
      conversation_id: 'cid_source', run_count: 1, last_run: { cid: 'cid_source' },
    });
    expect(await boundIds()).toEqual([firstId, secondId].sort());
  });

  it.each([false, true])('keeps a saved creation-chat binding (previously run: %s)', async (previouslyRun) => {
    const cid = 'cid_legacy';
    const taskId = await createdFrom('cid_creator');
    openConversation(cid);
    await seedSavedConversation(taskId, cid, false);
    if (previouslyRun) {
      await recordRunStart(TEST_UID, taskId, cid, '2026-05-15T09:00:00.000Z');
      await recordRunTerminal(TEST_UID, taskId, cid, 'completed', '2026-05-15T09:04:00.000Z');
    }
    const previous = (await getTask(TEST_UID, taskId))?.last_run;

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid });
    const saved = await getTask(TEST_UID, taskId);
    expect(saved).toMatchObject({
      conversation_id: cid, last_run: { cid }, run_count: previouslyRun ? 2 : 1,
    });
    expect(saved?.previous_run).toEqual(previous);
    expect(sentTo()).toEqual([cid]);
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
  });

  it('continues a task without an explicit binding in its latest dedicated conversation', async () => {
    const taskId = 'at_71717171';
    const created = await createTask(TEST_UID, { id: taskId, content: 'weekly digest', schedule: daily });
    if (!created.ok) throw new Error(created.error);
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify({
      ...created.task, run_count: 4,
      last_run: { cid: 'cid_week_4', started_at: '2026-05-15T09:00:00.000Z', ended_at: '2026-05-15T09:04:00.000Z', status: 'completed' },
    }));
    openConversation('cid_week_4', undefined, taskId);
    expect(await listTaskSearchRows(TEST_UID)).toContainEqual(expect.objectContaining({
      id: taskId, conversation_id: 'cid_week_4',
    }));


    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_week_4' });
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      run_count: 5, previous_run: { cid: 'cid_week_4', status: 'completed' }, last_run: { cid: 'cid_week_4' },
    });
  });

  it('only accepts a reply-free cancellation for the matching unstarted automation', async () => {
    const taskId = await createdWithRunConversation('cid_source');
    admitsInto('busy_chat', 'queued_report');
    await runTaskNow(TEST_UID, taskId);
    const cancel = (source_msg_id: string, started_at?: string) => {
      for (const listen of autoRuntime.conversationListeners) listen({
        type: 'task_state', task: { source_msg_id, started_at, status: 'cancelled' },
      });
    };
    const complete = () => emitTerminal({ run_id: 'busy_chat', user_id: TEST_UID, conversation_id: 'cid_source',
      entry_point: 'chat_send', status: 'completed', finished_at_ms: Date.now() });
    cancel('queued_report');
    complete();
    expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe('cancelled');

    admitsInto('busy_chat', 'next_report');
    await runTaskNow(TEST_UID, taskId);
    cancel('other_message');
    cancel('next_report', new Date().toISOString());
    complete();
    expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe('completed');
    expect(autoRuntime.conversationListeners.size).toBe(0);
  });

  it.each([
    ['done', 'failed', 'failed', 'user', 'completed'],
    ['failed', 'done', 'completed', 'user', 'failed'],
    ['done', 'failed', 'failed', 'commander', 'failed'],
    ['done', 'failed', 'stopped', 'user', 'stopped'],
  ])('keeps the report %s distinct from a %s reply on a %s bus (%s)', async (report, other, status, owner, expected) => {
    const taskId = await createdWithRunConversation('cid_source');
    admitsInto('mixed_bus', 'report');
    await runTaskNow(TEST_UID, taskId);
    const send = (event: Record<string, unknown>) => {
      for (const listen of autoRuntime.conversationListeners) listen(event);
    };
    send({ type: 'message', turn_end: true, msg: {
      id: 'report_reply', source_message_id: 'report', to: ['user'],
    } });
    send({ type: 'task_state', task: {
      source_msg_id: 'report', result_msg_id: 'report_reply', status: report, created_by: 'user',
    } });
    send({ type: 'task_state', task: {
      source_msg_id: 'different', result_msg_id: 'other_reply', status: other, created_by: owner,
    } });
    emitTerminal({ run_id: 'mixed_bus', user_id: TEST_UID, conversation_id: 'cid_source',
      entry_point: 'automation', status, finished_at_ms: Date.now() });
    expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe(expected);
    expect(autoRuntime.conversationListeners.size).toBe(0);
  });

  it('retains a queued predecessor’s own failure when the later run succeeds', async () => {
    const taskId = await createdWithRunConversation('cid_source');
    admitsInto('shared_bus', 'message_first');
    await runTaskNow(TEST_UID, taskId);
    const first = (await getTask(TEST_UID, taskId))!.last_run!;
    admitsInto('shared_bus', 'message_second');
    await runTaskNow(TEST_UID, taskId);

    const sendEvent = (event: Record<string, unknown>) => {
      for (const listen of autoRuntime.conversationListeners) listen(event);
    };
    const endedAt = new Date().toISOString();
    sendEvent({ type: 'message', turn_end: true, msg: {
      id: 'reply_first', source_message_id: 'message_first', to: ['user'],
    } });
    sendEvent({ type: 'task_state', task: {
      source_msg_id: 'message_first', result_msg_id: 'other_reply', status: 'done', ended_at: endedAt,
    } });
    expect((await getTask(TEST_UID, taskId))?.previous_run).toEqual(first);

    sendEvent({ type: 'task_state', task: {
      source_msg_id: 'message_first', result_msg_id: 'reply_first', status: 'failed', ended_at: endedAt,
    } });
    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      previous_run: { ...first, status: 'failed', ended_at: endedAt },
      last_run: { status: 'running' },
    });
    expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe(taskId);
    sendEvent({ type: 'message', turn_end: true, msg: {
      id: 'reply_second', source_message_id: 'message_second', to: ['user'],
    } });
    sendEvent({ type: 'task_state', task: {
      source_msg_id: 'message_second', result_msg_id: 'reply_second', status: 'done', ended_at: endedAt,
    } });
    emitTerminal({ run_id: 'shared_bus', user_id: TEST_UID, conversation_id: 'cid_source',
      kind: 'automation', status: 'completed', finished_at_ms: Date.now() });
    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      previous_run: { ...first, status: 'failed', ended_at: endedAt }, last_run: { status: 'completed' },
    });
    expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe('');
    expect(autoRuntime.conversationListeners.size).toBe(0);
  });

  it('opens a new conversation when the run conversation was deleted, then continues there', async () => {
    const taskId = await createdWithRunConversation('cid_source');
    autoRuntime.conversations.delete('cid_source');

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ originAutoTaskId: taskId });
    expect(sentTo()).toEqual(['cid_auto', 'cid_auto']);
  });

  it('opens a conversation in the task scope when its conversation is in another scope', async () => {
    writeProject(TEST_UID, 'p_scope');
    openConversation('cid_outside_project');
    const taskId = 'at_56565454';
    expect(await createTask(TEST_UID, { id: taskId, content: 'daily digest', project_id: 'p_scope', schedule: daily })).toMatchObject({ ok: true });
    await seedSavedConversation(taskId, 'cid_outside_project', false);

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ projectId: 'p_scope', originAutoTaskId: taskId });
    // A conversation later moved out of the task's project is left as well.
    autoRuntime.conversations.set('cid_auto', { conversation_id: 'cid_auto', project_id: 'p_elsewhere' });
    autoRuntime.createConversation.mockImplementationOnce(createsConversation('cid_auto_2'));
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto_2' });
    expect(sentTo()).toEqual(['cid_auto', 'cid_auto_2']);
  });

  it('keeps a reused conversation when the run cannot be sent, and retries there next time', async () => {
    const taskId = await createdWithRunConversation('cid_source');
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    autoRuntime.send.mockImplementationOnce(async input => {
      await input.beforeDispatch?.({ runId: 'run_refused' });
      return { ok: false, error: 'dispatch unavailable' };
    });
    autoRuntime.send.mockImplementationOnce(async () => { throw new Error('bus unavailable'); });
    try {
      expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'send_not_ok', reason: 'unconfirmed' });
      expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'send_threw', reason: 'unconfirmed' });
    } finally { unsubscribe(); }

    expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
    expect(autoRuntime.conversations.has('cid_source')).toBe(true);
    expect(events.map((ev) => [ev.type, ev.cid, (ev as { error_code?: string }).error_code])).toEqual([
      ['fire_failed', 'cid_source', 'send_not_ok'],
      ['fire_failed', 'cid_source', 'send_threw'],
    ]);
    // The refused run is not left marked as running in the conversation.
    expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe('');
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_source' });
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
  });

  it('addresses the task recipient in a reused conversation, and Commander once that Agent is gone', async () => {
    autoRuntime.getAgent.mockResolvedValue({ agent_id: 'agent_codex', name: 'Codex' });
    const taskId = await createdWithRunConversation('cid_source', { recipient: { kind: 'agent', id: 'agent_codex', name: 'Codex' } });

    await runTaskNow(TEST_UID, taskId);
    autoRuntime.getAgent.mockResolvedValue(null);
    await runTaskNow(TEST_UID, taskId);

    expect(autoRuntime.send.mock.calls.map(([input]) => [input.text, input.automationRecipient])).toEqual([
      ['@Codex check the overnight replies', { id: 'agent_codex', initializeReplyTarget: false }],
      ['@Codex check the overnight replies', { id: 'commander', initializeReplyTarget: false }],
    ]);
  });

  it('adds the handoff directory to the tool roots the conversation already had', async () => {
    const conflictRoot = path.join(userRoot(TEST_UID), 'conflict-review');
    await setToolExtraRoots(TEST_UID, 'cid_source', [conflictRoot]);
    const taskId = await createdWithRunConversation('cid_source');

    await runTaskNow(TEST_UID, taskId);
    await runTaskNow(TEST_UID, taskId);

    const handoffDir = path.dirname(handoffNotePath(TEST_UID, (await getTask(TEST_UID, taskId))!));
    expect((await readState(TEST_UID, 'cid_source')).tool_extra_roots).toEqual([conflictRoot, handoffDir]);
  });

  it('closes a run on the terminal of the bus run its message joined, not of an earlier run there', async () => {
    const taskId = await createdWithRunConversation('cid_source');
    // The user is still working in the conversation: the scheduled message
    // joins that run, which the user's send opened.
    admitsInto('run_user_started');

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_source' });
    expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe(taskId);
    emitTerminal({ run_id: 'run_before', user_id: TEST_UID, conversation_id: 'cid_source',
       status: 'failed', finished_at_ms: Date.now() });
    await realDelay(20);
    expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe('running');
    emitTerminal({ run_id: 'run_user_started', user_id: TEST_UID, conversation_id: 'cid_source',
       status: 'completed', finished_at_ms: Date.now() });
    await vi.waitFor(async () => expect((await getTask(TEST_UID, taskId))?.last_run?.status).toBe('completed'));
    expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe('');
    expect(autoRuntime.terminalListeners.size).toBe(0);
  });

  it('counts a run whose send never named a bus run, without leaving a watcher or an in-progress mark', async () => {
    const taskId = await createdWithRunConversation('cid_source');
    autoRuntime.send.mockImplementationOnce(async () => ({ ok: true }));

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_source' });
    expect((await getTask(TEST_UID, taskId))?.run_count).toBe(1);
    expect(autoRuntime.terminalListeners.size).toBe(0);
    expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe('');
  });

  it('marks a run as in progress in its conversation from its start until its own end', async () => {
    const taskId = await createdFrom('cid_source');
    const ended = vi.fn(() => activeRunTaskId(TEST_UID, 'cid_source'));
    const unsubscribe = subscribeRunEnds(ended);
    try {
      expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe('');
      await recordRunStart(TEST_UID, taskId, 'cid_source', '2026-05-22T09:00:00.000Z');
      expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe(taskId);
      expect(activeRunTaskId('another-account', 'cid_source')).toBe('');
      // Only the recorded run can end the navigation association.
      await recordRunTerminal(TEST_UID, taskId, 'cid_source', 'completed', '2026-05-22T09:01:00.000Z', '2026-05-21T09:00:00.000Z');
      expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe(taskId);
      expect(ended).not.toHaveBeenCalled();
      await recordRunTerminal(TEST_UID, taskId, 'cid_source', 'completed', '2026-05-22T09:02:00.000Z', '2026-05-22T09:00:00.000Z');
      expect(activeRunTaskId(TEST_UID, 'cid_source')).toBe('');
      expect(ended).toHaveBeenCalledExactlyOnceWith({ userId: TEST_UID, cid: 'cid_source', taskId, projectId: null });
      expect(ended).toHaveReturnedWith('');
    } finally {
      unsubscribe();
    }
  });
});

describe('scheduler dispatch', () => {
  it.each(['due', 'admission', 'after dispatch'] as const)('keeps the daily schedule after a temporary config read failure at %s', async phase => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 59));
    const created = await createTask(TEST_UID, {
      content: 'Scheduled report', schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!created.ok) throw new Error('Daily fixture rejected');
    const id = created.task.id;
    const file = autoTaskConfigFile(TEST_UID, id);
    const claim = path.join(userLocalRoot(TEST_UID), 'auto_task_claims', id,
      new Date(2026, 4, 22, 9).getTime() + '.json');
    const read = nativeFs.promises.readFile;
    let dispatched = false;
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => {
      if (event.type === 'conv_created') dispatched = true;
    });
    let fault = false;
    const spy = vi.spyOn(nativeFs.promises, 'readFile').mockImplementation(async (name, options) => {
      if (!fault && name === file && (phase === 'due' || (phase === 'admission' ? fs.existsSync(claim) : dispatched))) {
        fault = true;
        throw Object.assign(new Error('Temporary read failure'), { code: 'EBUSY' });
      }
      return read(name, options);
    });
    syncBuiltinESMExports();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForSchedulerOutcome(() => fault && armedDueAtForTest(id) !== null, 'read recovery');
      expect(autoRuntime.send).toHaveBeenCalledTimes(phase === 'after dispatch' ? 1 : 0);
      await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
      const tomorrow = new Date(2026, 4, 23, 9).getTime();
      await waitForSchedulerOutcome(() => armedDueAtForTest(id) === tomorrow, 'the next daily occurrence');
      expect(autoRuntime.send).toHaveBeenCalledTimes(1);
      const { listAutomationRunsForUpdates } = await import('../../../src/main/features/auto_tasks');
      expect((await listAutomationRunsForUpdates(TEST_UID))[0]?.launchFailures).toBeUndefined();
      expect((await getTask(TEST_UID, id))?.last_run_at).toBe(
        new Date(2026, 4, 22, 9, phase === 'after dispatch' ? 0 : 1).toISOString());
    } finally {
      unsubscribe();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(['disable', 'reschedule', 'delete'] as const)('honors %s during delayed config read recovery', async action => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 59));
    const created = await createTask(TEST_UID, {
      content: 'Prepare a report', schedule: { type: 'one_time', at: new Date(2026, 4, 22, 9).toISOString() },
    });
    if (!created.ok) throw new Error('One-time fixture rejected');
    const id = created.task.id;
    const read = vi.spyOn(storage, 'readJson');
    try {
      const busy = Object.assign(new Error('Temporary read failure'), { code: 'EBUSY' });
      read.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForSchedulerOutcome(() => armedDueAtForTest(id) !== null, 'the first read retry');
      await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
      await waitForSchedulerOutcome(() => armedDueAtForTest(id) !== null, 'the next read retry');
      expect(armedDueAtForTest(id)).toBeGreaterThan(Date.now() + AUTO_TASK_CATCH_UP_DELAY_MS);
    } finally {
      read.mockRestore();
    }
    const at = new Date(2026, 4, 22, 10);
    if (action === 'disable') await setTaskEnabled(TEST_UID, id, false);
    else if (action === 'delete') await deleteTask(TEST_UID, id);
    else await updateTask(TEST_UID, id, { schedule: { type: 'one_time', at: at.toISOString() } });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(armedDueAtForTest(id)).toBe(action === 'reschedule' ? at.getTime() : null);
    expect(autoRuntime.send).not.toHaveBeenCalled();
  });

  it.each(['menu', 'editor'])('skips a one-time occurrence missed while disabled via the %s, then runs a new date', async entry => {
    vi.useFakeTimers();
    activateUser(TEST_UID);
    const id = 'at_88889999';
    const at = new Date(2026, 4, 22, 9);
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const schedule = { type: 'one_time' as const, at: at.toISOString() };
    expect(await createTask(TEST_UID, { id, content: 'Review inventory', schedule })).toMatchObject({ ok: true });
    await setTaskEnabled(TEST_UID, id, false);
    vi.setSystemTime(at.getTime() + 1);
    const enabled = entry === 'menu' ? await setTaskEnabled(TEST_UID, id, true)
      : await updateTask(TEST_UID, id, { enabled: true, schedule });
    expect(enabled).toMatchObject({ ok: true, task: { enabled: true, schedule } });
    expect(armedDueAtForTest(id)).toBeNull();
    await _onTimerFireForTest(TEST_UID, id); // A callback queued before the pause.
    await rescheduleAllAfterSyncForTest(TEST_UID);
    suspendSchedulerForTest();
    await resumeSchedulerForTest(TEST_UID);
    expect(armedDueAtForTest(id)).toBeNull();
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(await getTask(TEST_UID, id)).not.toHaveProperty('last_run_at');

    const future = new Date(2026, 4, 23, 10);
    await updateTask(TEST_UID, id, { schedule: { type: 'one_time', at: future.toISOString() } });
    expect(armedDueAtForTest(id)).toBe(future.getTime());
    vi.setSystemTime(future);
    await _onTimerFireForTest(TEST_UID, id);
    expect(autoRuntime.send).toHaveBeenCalledOnce();
    expect(await getTask(TEST_UID, id)).toMatchObject({ enabled: false, last_run_at: future.toISOString() });
  });

  it.each(['menu', 'editor'])('honors a one-time schedule enabled at its exact instant via the %s', async entry => {
    vi.useFakeTimers();
    const id = 'at_88889999';
    const at = new Date(2026, 4, 22, 9);
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const schedule = { type: 'one_time' as const, at: at.toISOString() };
    await createTask(TEST_UID, { id, content: 'Review inventory', schedule, enabled: false });
    vi.setSystemTime(at);
    if (entry === 'menu') await setTaskEnabled(TEST_UID, id, true);
    else await updateTask(TEST_UID, id, { enabled: true });
    expect(armedDueAtForTest(id)).toBe(at.getTime());
    await _onTimerFireForTest(TEST_UID, id);
    expect(autoRuntime.send).toHaveBeenCalledOnce();
  });

  it.each([
    { entry: 'menu', schedule: { type: 'daily', hour: 9, minute: 0 }, next: new Date(2026, 4, 23, 9) },
    { entry: 'editor', schedule: { type: 'daily', hour: 9, minute: 0 }, next: new Date(2026, 4, 23, 9) },
    { entry: 'menu', schedule: { type: 'weekly', weekday: 5, hour: 9, minute: 0 }, next: new Date(2026, 4, 29, 9) },
    { entry: 'menu', schedule: { type: 'monthly', day: 22, hour: 9, minute: 0 }, next: new Date(2026, 5, 22, 9) },
    { entry: 'menu', schedule: { type: 'hourly', interval_hours: 1 }, next: new Date(2026, 4, 22, 11, 15) },
  ] as const)('skips the disabled interval for a $schedule.type automation enabled from the $entry', async ({ entry, schedule, next }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const created = await createTask(TEST_UID, { content: 'Review the inventory', schedule,
      end_condition: { type: 'count', max_runs: 1 } });
    if (!created.ok) throw new Error('Failed to create the automation fixture');
    const id = created.task.id;
    expect(await setTaskEnabled(TEST_UID, id, false)).toMatchObject({ ok: true });
    expect(armedDueAtForTest(id)).toBeNull();
    const resumed = new Date(2026, 4, 22, 10, 15);
    vi.setSystemTime(resumed);
    const enabled = entry === 'menu' ? await setTaskEnabled(TEST_UID, id, true)
      : await updateTask(TEST_UID, id, { enabled: true, schedule });
    if (!enabled.ok) throw new Error('Failed to re-enable the automation fixture');
    expect(armedDueAtForTest(id)).toBe(next.getTime());
    expect(catchUpBoundaryForTest(enabled.task, resumed)).toBeNull();

    // The persisted enable choice must also protect a scheduler reconstructed
    // from disk or checking a stale callback before the next boundary.
    await rescheduleAllForTest(TEST_UID);
    expect(armedDueAtForTest(id)).toBe(next.getTime());
    vi.setSystemTime(new Date(next.getTime() - 1));
    await _onTimerFireForTest(TEST_UID, id);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(await getTask(TEST_UID, id)).toMatchObject({ scheduled_run_count: 0 });

    vi.setSystemTime(next);
    await _onTimerFireForTest(TEST_UID, id);
    expect(autoRuntime.send).toHaveBeenCalledOnce();
    expect(await getTask(TEST_UID, id)).toMatchObject({ scheduled_run_count: 1, last_run_at: next.toISOString() });
    expect(armedDueAtForTest(id)).toBeNull();
  });

  it('keeps the upcoming hourly occurrence and a repeated enable does not move an armed boundary', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const created = await createTask(TEST_UID, { content: 'Review the inventory', schedule: { type: 'hourly', interval_hours: 1 } });
    if (!created.ok) throw new Error('Failed to create the automation fixture');
    const id = created.task.id;
    expect(await setTaskEnabled(TEST_UID, id, false)).toMatchObject({ ok: true });
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30));
    expect(await setTaskEnabled(TEST_UID, id, true)).toMatchObject({ ok: true });
    const due = new Date(2026, 4, 22, 9);
    expect(armedDueAtForTest(id)).toBe(due.getTime());

    const now = new Date(2026, 4, 22, 9, 5);
    vi.setSystemTime(now);
    expect(await setTaskEnabled(TEST_UID, id, true)).toMatchObject({ ok: true });
    expect(armedDueAtForTest(id)).toBe(due.getTime());
    expect(catchUpBoundaryForTest((await getTask(TEST_UID, id))!, now)).toEqual(due);
    await _onTimerFireForTest(TEST_UID, id);
    expect(autoRuntime.send).toHaveBeenCalledOnce();
  });

  it.each([
    { schedule: { type: 'daily', hour: 9, minute: 0 }, next: new Date(2026, 4, 23, 9).getTime() },
    { schedule: { type: 'one_time', at: new Date(2026, 4, 22, 9).toISOString() }, next: null },
  ] as const)('drops an old $schedule.type boundary when sync delivers a newer disable and re-enable cycle', async ({ schedule, next }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const created = await createTask(TEST_UID, { content: 'Review the inventory', schedule });
    if (!created.ok) throw new Error('Failed to create the automation fixture');
    const id = created.task.id;
    expect(armedDueAtForTest(id)).toBe(new Date(2026, 4, 22, 9).getTime());

    const resumed = new Date(2026, 4, 22, 10);
    vi.setSystemTime(resumed);
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, id), JSON.stringify({ ...created.task,
      updated_at: resumed.toISOString(), enabled_change: { enabled: true, at: resumed.toISOString() } }));
    await rescheduleAllAfterSyncForTest(TEST_UID);
    expect(armedDueAtForTest(id)).toBe(next);
    await _onTimerFireForTest(TEST_UID, id);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect((await getTask(TEST_UID, id))?.last_run_at).toBeUndefined();
  });

  it.each([
    { kind: 'daily', catchUp: false },
    { kind: 'one_time', catchUp: false },
    { kind: 'one_time', catchUp: true },
  ] as const)('executes a newly selected one-time date after a $kind run (catch-up=$catchUp)', async ({ kind, catchUp }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 0));
    const taskId = 'at_6a9c14e2';
    const first = new Date(2026, 4, 22, 9, 0);
    const initial = await createTask(TEST_UID, {
      id: taskId, content: 'Prepare an inventory summary',
      schedule: kind === 'daily' ? { type: 'daily', hour: 9, minute: 0 } : { type: 'one_time', at: first.toISOString() },
    });
    expect(initial.ok).toBe(true);
    vi.setSystemTime(first);
    await _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    const old = (await getTask(TEST_UID, taskId))!;
    expect(old.last_run_at).toBe(first.toISOString());
    await recordRunTerminal(TEST_UID, taskId, 'cid_auto', 'completed', new Date(first.getTime() + 1000).toISOString(), old.last_run!.started_at);
    vi.setSystemTime(new Date(2026, 4, 22, 12, 0));
    const chosen = new Date(2026, 4, 23, 15, 0);
    const result = await updateTask(TEST_UID, taskId, {
      enabled: true, schedule: { type: 'one_time', at: chosen.toISOString() },
    });
    expect(result.ok).toBe(true);
    const saved = (await getTask(TEST_UID, taskId))!;
    expect(saved).toMatchObject({ enabled: true, schedule: { type: 'one_time', at: chosen.toISOString() }, last_run: { status: 'completed' } });
    const armed = armedDueAtForTest(taskId);
    expect(nextDueAfterRestoreForTest(saved, new Date())).toEqual(chosen);
    expect(catchUpBoundaryForTest(saved, new Date(chosen.getTime() + 60_000))).toEqual(chosen);
    const firedAt = catchUp ? new Date(chosen.getTime() + 60_000 + AUTO_TASK_CATCH_UP_DELAY_MS) : chosen;
    if (catchUp) {
      activateUser(TEST_UID);
      suspendSchedulerForTest();
      vi.setSystemTime(new Date(chosen.getTime() + 60_000));
      await resumeSchedulerForTest(TEST_UID);
      await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
      await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 2, 'the rescheduled one-time catch-up');
    } else {
      vi.setSystemTime(chosen);
      await _onTimerFireForTest(TEST_UID, taskId);
    }
    const after = (await getTask(TEST_UID, taskId))!;
    expect({ armed, sends: autoRuntime.send.mock.calls.length, enabled: after.enabled })
      .toEqual({ armed: chosen.getTime(), sends: 2, enabled: false });
    expect(after.last_run_at).toBe(firedAt.toISOString());
    expect(after.run_count).toBe(2);
    expect(after.previous_run).toMatchObject({ status: 'completed', started_at: old.last_run!.started_at });
    expect(await setTaskEnabled(TEST_UID, taskId, true)).toMatchObject({ ok: true });
    expect(armedDueAtForTest(taskId)).toBeNull();
    await _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
  });

  it('can edit an unexecuted one-time automation and deliver it once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 0));
    const taskId = 'at_6a9c14e2';
    const created = await createTask(TEST_UID, { id: taskId, content: 'Prepare an inventory summary',
      schedule: { type: 'one_time', at: new Date(2026, 4, 22, 9, 0).toISOString() } });
    expect(created.ok).toBe(true);
    const chosen = new Date(2026, 4, 23, 15, 0);
    expect(await updateTask(TEST_UID, taskId, { enabled: true, schedule: { type: 'one_time', at: chosen.toISOString() } })).toMatchObject({ ok: true });
    expect(armedDueAtForTest(taskId)).toBe(chosen.getTime());
    vi.setSystemTime(chosen);
    await _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.enabled).toBe(false);
    vi.setSystemTime(new Date(2026, 4, 24, 15, 0));
    await _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
  });

  it('keeps the new hourly cadence after a prior daily run and rebuilding timers', async () => {
    vi.useFakeTimers();
    activateUser(TEST_UID);
    vi.setSystemTime(new Date(2026, 4, 22, 8, 0));
    const taskId = 'at_6a9c14e2';
    const created = await createTask(TEST_UID, { id: taskId, content: 'Prepare an inventory summary',
      schedule: { type: 'daily', hour: 9, minute: 0 } });
    expect(created.ok).toBe(true);
    vi.setSystemTime(new Date(2026, 4, 22, 9, 0));
    await _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    const edit = new Date(2026, 4, 22, 10, 0);
    vi.setSystemTime(edit);
    expect(await updateTask(TEST_UID, taskId, { schedule: { type: 'hourly', interval_hours: 6 } })).toMatchObject({ ok: true });
    const beforeRestart = armedDueAtForTest(taskId);
    const saved = (await getTask(TEST_UID, taskId))!;
    expect(saved.schedule_anchor_at).toBe(edit.toISOString());
    vi.setSystemTime(new Date(2026, 4, 22, 11, 0));
    await rescheduleAllForTest(TEST_UID);
    const afterRestart = armedDueAtForTest(taskId);
    const expected = new Date(2026, 4, 22, 16, 0).getTime();
    expect({ beforeRestart, afterRestart }).toEqual({ beforeRestart: expected, afterRestart: expected });
    expect(catchUpBoundaryForTest(saved, new Date(expected - 30 * 60_000))).toBeNull();
    expect(catchUpBoundaryForTest(saved, new Date(expected + 60_000))?.getTime()).toBe(expected);
    vi.setSystemTime(new Date(expected - 60 * 60_000));
    expect(isDue(saved, new Date(), new Date(saved.last_run_at!))).toBe(false);
    vi.setSystemTime(new Date(expected));
    await _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
    expect(armedDueAtForTest(taskId)).toBe(expected + 6 * 60 * 60_000);
  });

  it('stops after the configured scheduled-run count and ignores manual runs for that count', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 0, 0));
    const taskId = 'at_54545454';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run twice on schedule',
      schedule: { type: 'hourly', interval_hours: 1 },
      end_condition: { type: 'count', max_runs: 2 },
    });
    expect(created.ok).toBe(true);

    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect((await getTask(TEST_UID, taskId))?.scheduled_run_count).toBe(0);

    vi.setSystemTime(new Date(2026, 4, 22, 9, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);
    expect((await getTask(TEST_UID, taskId))?.scheduled_run_count).toBe(1);

    vi.setSystemTime(new Date(2026, 4, 22, 10, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);
    expect((await getTask(TEST_UID, taskId))?.scheduled_run_count).toBe(2);
    expect((await getTask(TEST_UID, taskId))?.enabled).toBe(true);
    expect(armedDueAtForTest(taskId)).toBeNull();

    vi.setSystemTime(new Date(2026, 4, 22, 11, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);
    // Three runs, all in the conversation the first one opened.
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(3);
  });

  it('runs a boundary crossed during sleep once after wake, labeled as a catch-up, then keeps the next occurrence', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    activateUser(TEST_UID);
    setCurrentLang('en');
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_59595959';
    const created = await createTask(TEST_UID, {
      id: taskId,
      title: 'Reply check',
      content: 'check replies every morning',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    // The lid is closed across 09:00 and opened at 10:00.
    suspendSchedulerForTest();
    const wokeAt = new Date(2026, 4, 22, 10, 0, 0);
    vi.setSystemTime(wokeAt);
    await resumeSchedulerForTest(TEST_UID);
    await vi.advanceTimersByTimeAsync(0);
    // The late run waits for the settle delay instead of racing the network.
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBeUndefined();

    const nextBoundary = new Date(2026, 4, 23, 9, 0, 0);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(
      () => armedDueAtForTest(taskId) === nextBoundary.getTime(),
      'the missed occurrence to run after wake and re-arm',
    );
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ title: 'Reply check (catch-up)' });
    expect((await getTask(TEST_UID, taskId))?.last_run_at)
      .toBe(new Date(wokeAt.getTime() + AUTO_TASK_CATCH_UP_DELAY_MS).toISOString());

    await vi.advanceTimersByTimeAsync(nextBoundary.getTime() - Date.now());
    await waitForSchedulerOutcome(
      () => events.length === 2,
      'the next occurrence to run on time',
    );
    unsubscribe();

    // The on-time run continues in the conversation the late run opened.
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send.mock.calls.map(([input]) => input.cid)).toEqual(['cid_auto', 'cid_auto']);
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(nextBoundary.toISOString());
    expect(events.map((ev) => [ev.type, ev.catch_up === true])).toEqual([
      ['conv_created', true],
      ['conv_created', false],
    ]);
  });

  it('skips an occurrence missed more than 12 hours before wake without running or persisting it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    activateUser(TEST_UID);
    const taskId = 'at_59595960';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'missed too long ago',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    const configBefore = fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8');

    suspendSchedulerForTest();
    const missedAt = new Date(2026, 4, 22, 9, 0, 0).getTime();
    vi.setSystemTime(new Date(missedAt + AUTO_TASK_CATCH_UP_WINDOW_MS + 1000));
    await resumeSchedulerForTest(TEST_UID);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);

    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8')).toBe(configBefore);
    expect(armedDueAtForTest(taskId)).toBe(new Date(2026, 4, 23, 9, 0, 0).getTime());
  });

  it('runs an evening occurrence missed overnight the next morning, titled in the app language', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 22, 30, 0));
    activateUser(TEST_UID);
    setCurrentLang('zh');
    const taskId = 'at_59595961';
    const created = await createTask(TEST_UID, {
      id: taskId,
      title: '晚间汇总',
      content: 'summarize the day',
      schedule: { type: 'daily', hour: 23, minute: 0 },
    });
    expect(created.ok).toBe(true);

    suspendSchedulerForTest();
    const wokeAt = new Date(2026, 4, 23, 7, 0, 0);
    vi.setSystemTime(wokeAt);
    await resumeSchedulerForTest(TEST_UID);
    const tonight = new Date(2026, 4, 23, 23, 0, 0);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(
      () => armedDueAtForTest(taskId) === tonight.getTime(),
      'the overnight miss to run and tonight to stay armed',
    );

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ title: '晚间汇总（补跑）' });
    expect((await getTask(TEST_UID, taskId))?.last_run_at)
      .toBe(new Date(wokeAt.getTime() + AUTO_TASK_CATCH_UP_DELAY_MS).toISOString());
  });

  it('on startup runs only the occurrence missed within 12 hours while Orkas was closed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    setCurrentLang('en');
    const recentId = 'at_59595962';
    const staleId = 'at_59595963';
    expect((await createTask(TEST_UID, {
      id: recentId,
      title: 'Morning brief',
      content: 'morning',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).ok).toBe(true);
    expect((await createTask(TEST_UID, {
      id: staleId,
      title: 'Evening digest',
      content: 'evening',
      schedule: { type: 'daily', hour: 20, minute: 30 },
    })).ok).toBe(true);
    const staleConfig = fs.readFileSync(autoTaskConfigFile(TEST_UID, staleId), 'utf8');

    // Orkas stays closed until 09:30 the next day: the 09:00 brief was missed
    // 30 minutes ago, the 20:30 digest 13 hours ago.
    stopScheduler();
    vi.setSystemTime(new Date(2026, 4, 23, 9, 30, 0));
    activateUser(TEST_UID);
    startScheduler();
    await waitForSchedulerOutcome(
      () => armedDueAtForTest(recentId) !== null && armedDueAtForTest(staleId) !== null,
      'startup to arm both tasks',
    );
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(
      () => armedDueAtForTest(recentId) === new Date(2026, 4, 24, 9, 0, 0).getTime(),
      'the recent miss to run and re-arm',
    );

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ title: 'Morning brief (catch-up)' });
    expect(fs.readFileSync(autoTaskConfigFile(TEST_UID, staleId), 'utf8')).toBe(staleConfig);
    expect(armedDueAtForTest(staleId)).toBe(new Date(2026, 4, 23, 20, 30, 0).getTime());
  });

  it('runs a missed occurrence once even when the computer sleeps during the delay and wakes again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    activateUser(TEST_UID);
    const taskId = 'at_59595964';
    expect((await createTask(TEST_UID, {
      id: taskId,
      content: 'run the miss once',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).ok).toBe(true);
    const tomorrow = new Date(2026, 4, 23, 9, 0, 0).getTime();

    suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 10, 0, 0));
    await resumeSchedulerForTest(TEST_UID);
    // The lid closes again before the settle delay ends.
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS / 2);
    suspendSchedulerForTest();
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(2026, 4, 22, 10, 5, 0));
    await resumeSchedulerForTest(TEST_UID);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(
      () => armedDueAtForTest(taskId) === tomorrow,
      'the missed occurrence to run once',
    );

    // A later sleep and wake inside the window has nothing left to catch up.
    suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 10, 10, 0));
    await resumeSchedulerForTest(TEST_UID);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect(armedDueAtForTest(taskId)).toBe(tomorrow);
  });

  it('runs a one-time task missed during sleep once after wake and then disables it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    activateUser(TEST_UID);
    const taskId = 'at_59595965';
    expect((await createTask(TEST_UID, {
      id: taskId,
      content: 'one reminder',
      schedule: { type: 'one_time', at: new Date(2026, 4, 22, 9, 0, 0).toISOString() },
    })).ok).toBe(true);

    suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 10, 0, 0));
    await resumeSchedulerForTest(TEST_UID);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(
      () => autoRuntime.send.mock.calls.length === 1,
      'the missed reminder to run',
    );

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      enabled: false,
      last_run_at: new Date(2026, 4, 22, 10, 1, 0).toISOString(),
    });
    expect(armedDueAtForTest(taskId)).toBeNull();
  });

  it('dispatches a pending one-time catch-up with the latest saved title, instructions and attachment', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    activateUser(TEST_UID);
    setCurrentLang('en');
    const id = 'at_59595970';
    const schedule = { type: 'one_time' as const, at: new Date(2026, 4, 22, 9).toISOString() };
    expect(await createTask(TEST_UID, { id, content: 'Old brief', schedule })).toMatchObject({ ok: true });
    suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 10));
    await resumeSchedulerForTest(TEST_UID);
    const due = Date.now() + AUTO_TASK_CATCH_UP_DELAY_MS;
    expect(armedDueAtForTest(id)).toBe(due);

    await vi.advanceTimersByTimeAsync(15_000);
    const draftId = '6a979c52-4528-4887-a59c-2dc3274be2ac';
    const name = 'brief.txt';
    expect(await uploadAttachment(TEST_UID, id, name, Buffer.from('new input'), draftId)).toMatchObject({ ok: true });
    expect(await updateTask(TEST_UID, id, {
      title: 'New brief', content: 'Read the new input', schedule, attachments: [name],
      attachmentEdit: { draftId, added: [name], removed: [] },
    })).toMatchObject({ ok: true });
    expect(armedDueAtForTest(id)).toBe(due);
    await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1, 'the edited one-time catch-up');
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ title: 'New brief (catch-up)' });
    expect(autoRuntime.send.mock.calls[0][0]).toMatchObject({ text: 'Read the new input', attachments: [name] });
    expect(fs.readFileSync(path.join(chatAttachmentDir(TEST_UID, 'cid_auto'), name), 'utf8')).toBe('new input');
    expect(await getTask(TEST_UID, id)).toMatchObject({ enabled: false, last_run_at: new Date(due).toISOString() });
    expect(armedDueAtForTest(id)).toBeNull();
  });

  it('keeps a pending catch-up when sync rebuilds timers during the settle delay', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    activateUser(TEST_UID);
    setCurrentLang('en');
    const taskId = 'at_59595966';
    expect((await createTask(TEST_UID, {
      id: taskId,
      title: 'Sync safe',
      content: 'still late after sync',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).ok).toBe(true);

    suspendSchedulerForTest();
    const wokeAt = new Date(2026, 4, 22, 10, 0, 0);
    vi.setSystemTime(wokeAt);
    await resumeSchedulerForTest(TEST_UID);
    const lateRunAt = wokeAt.getTime() + AUTO_TASK_CATCH_UP_DELAY_MS;
    expect(armedDueAtForTest(taskId)).toBe(lateRunAt);

    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS / 2);
    await rescheduleAllAfterSyncForTest(TEST_UID);
    expect(armedDueAtForTest(taskId)).toBe(lateRunAt);

    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(
      () => autoRuntime.send.mock.calls.length === 1,
      'the preserved catch-up to run',
    );
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ title: 'Sync safe (catch-up)' });
  });

  it.each(['daily', 'hourly'] as const)('retries the same late %s run after the settle delay when recording it fails', async type => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    activateUser(TEST_UID);
    setCurrentLang('en');
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, (ev) => events.push(ev));
    const taskId = 'at_59595967';
    const schedule: Schedule = type === 'daily' ? { type, hour: 9, minute: 0 } : { type, interval_hours: 1 };
    expect((await createTask(TEST_UID, {
      id: taskId,
      title: 'Retry late',
      content: 'retry the late run',
      schedule,
    })).ok).toBe(true);

    suspendSchedulerForTest();
    const wokeAt = new Date(2026, 4, 22, 12);
    const original = type === 'daily' ? new Date(2026, 4, 22, 9) : new Date(2026, 4, 22, 11, 30);
    vi.setSystemTime(wokeAt);
    await resumeSchedulerForTest(TEST_UID);
    _setMarkRanFailureForTest(new Error('injected persistence failure'));
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(
      () => armedDueAtForTest(taskId) === wokeAt.getTime() + 2 * AUTO_TASK_CATCH_UP_DELAY_MS,
      'the failed late run to be re-armed',
    );
    _setMarkRanFailureForTest(null);
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(events).toEqual([expect.objectContaining({
      type: 'fire_failed',
      source: 'scheduled',
      catch_up: true,
      error_code: 'mark_ran_failed',
    })]);

    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(() => events.length >= 2, 'the retried late run');
    unsubscribe();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: 'conv_created', catch_up: true });
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({ title: 'Retry late (catch-up)' });
    expect(fs.readdirSync(path.join(userLocalRoot(TEST_UID), 'auto_task_claims', taskId)))
      .toEqual([`${original.getTime()}.json`]);
  });

  it('recovers a transient read failure when no timer exists yet', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 59));
    const created = await createTask(TEST_UID, {
      content: 'Daily report', schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!created.ok) throw new Error('Task fixture rejected');
    stopScheduler();
    const file = autoTaskConfigFile(TEST_UID, created.task.id);
    const read = nativeFs.promises.readFile;
    let fault = false;
    const spy = vi.spyOn(nativeFs.promises, 'readFile').mockImplementation(async (name, options) => {
      if (!fault && name === file) {
        fault = true;
        throw Object.assign(new Error('Temporary read failure'), { code: 'EIO' });
      }
      return read(name, options);
    });
    syncBuiltinESMExports();
    try { await rescheduleAllAfterSyncForTest(TEST_UID); }
    finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(fault).toBe(true);
    expect(armedDueAtForTest(created.task.id)).toBe(new Date(2026, 4, 22, 9).getTime());
    await vi.advanceTimersByTimeAsync(60_000);
    await waitForSchedulerOutcome(() => armedDueAtForTest(created.task.id) === new Date(2026, 4, 23, 9).getTime(), 'tomorrow');
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
  });

  it.each(['unchanged', 'moved earlier', 'disabled', 'deleted'] as const)(
    'rechecks an unreadable automation at its original due time after sync (%s)', async change => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 22, 8, 59));
      const due = new Date(2026, 4, 22, 9);
      const created = await createTask(TEST_UID, {
        content: 'Morning report', schedule: { type: 'one_time', at: due.toISOString() },
      });
      if (!created.ok) throw new Error('Task fixture rejected');
      const { task } = created;
      const sibling = await createTask(TEST_UID, {
        content: 'Second report', schedule: { type: 'daily', hour: 9, minute: 0 },
      });
      if (!sibling.ok) throw new Error('Sibling fixture rejected');
      const file = autoTaskConfigFile(TEST_UID, task.id);
      fs.writeFileSync(file, '{');
      await rescheduleAllAfterSyncForTest(TEST_UID);
      expect(armedDueAtForTest(task.id)).toBe(due.getTime());
      if (change === 'deleted') fs.unlinkSync(file);
      else fs.writeFileSync(file, JSON.stringify({
        ...task, enabled: change !== 'disabled',
        schedule: change === 'moved earlier' ? { type: 'one_time', at: new Date(due.getTime() - 1000).toISOString() } : task.schedule,
      }));
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForSchedulerOutcome(() => armedDueAtForTest(sibling.task.id) === new Date(2026, 4, 23, 9).getTime(), 'the unaffected schedule');
      if (change === 'unchanged') {
        await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 2, 'the recovered run');
        expect((await getTask(TEST_UID, task.id))?.last_run_at).toBe(due.toISOString());
      } else {
        expect((await getTask(TEST_UID, task.id))?.last_run_at).toBeUndefined();
      }
      expect(autoRuntime.send).toHaveBeenCalledTimes(change === 'unchanged' ? 2 : 1);
    });

  it('preserves an already-armed due boundary when live sync rebuilds timers before its callback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    const taskId = 'at_58585858';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run the armed occurrence',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    // setSystemTime moves the wall clock without first draining the 09:00
    // timer, reproducing sync winning the event-loop race after the boundary.
    // Live sync must retain that exact boundary instead of shifting it to the
    // rebuild time.
    vi.setSystemTime(new Date(2026, 4, 22, 9, 0, 1));
    await rescheduleAllAfterSyncForTest(TEST_UID);
    expect(armedDueAtForTest(taskId)).toBe(new Date(2026, 4, 22, 9, 0, 0).getTime());
    await _onTimerFireForTest(TEST_UID, taskId);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at)
      .toBe(new Date(2026, 4, 22, 9, 0, 1).toISOString());
  });

  it.each([
    ['daily', 'resume', 'title'],
    ['one_time', 'resume', 'content'],
    ['daily', 'restart', 'content'],
    ['one_time', 'restart', 'title'],
  ] as const)('restores a pending %s catch-up after %s following a %s edit', async (type, action, field) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    activateUser(TEST_UID);
    setCurrentLang('en');
    const id = 'at_59595980';
    const schedule = type === 'daily'
      ? { type, hour: 9, minute: 0 }
      : { type, at: new Date(2026, 4, 22, 9).toISOString() };
    expect(await createTask(TEST_UID, { id, title: 'Old', content: 'Original', schedule })).toMatchObject({ ok: true });
    suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 10));
    await resumeSchedulerForTest(TEST_UID);
    expect(armedDueAtForTest(id)).toBe(Date.now() + AUTO_TASK_CATCH_UP_DELAY_MS);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await updateTask(TEST_UID, id, { [field]: 'Edited', schedule })).toMatchObject({ ok: true });
    if (action === 'restart') stopScheduler();
    else suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 10, 30));
    if (action === 'restart') {
      startScheduler();
      await waitForSchedulerOutcome(() => armedDueAtForTest(id) !== null, 'startup after editing');
    } else await resumeSchedulerForTest(TEST_UID);
    expect(armedDueAtForTest(id)).toBe(Date.now() + AUTO_TASK_CATCH_UP_DELAY_MS);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1
      && (type === 'one_time' || armedDueAtForTest(id) !== null), 'the restored catch-up and reschedule');
    expect(autoRuntime.createConversation.mock.calls[0][1]).toMatchObject({
      title: field === 'title' ? 'Edited (catch-up)' : 'Old (catch-up)',
    });
    expect(autoRuntime.send.mock.calls[0][0]).toMatchObject({ text: field === 'content' ? 'Edited' : 'Original' });
    expect(await getTask(TEST_UID, id)).toMatchObject({ enabled: type === 'daily', last_run_at: new Date().toISOString() });
    suspendSchedulerForTest();
    await resumeSchedulerForTest(TEST_UID);
    expect(armedDueAtForTest(id)).toBe(type === 'daily' ? new Date(2026, 4, 23, 9).getTime() : null);
  });

  it.each(['reschedule', 're-enable', 'cutoff', 'expire'])(
    'does not revive a pending catch-up after %s and another content edit', async action => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 22, 8));
      activateUser(TEST_UID);
      const id = 'at_59595981';
      const schedule = { type: 'daily' as const, hour: 9, minute: 0 };
      expect(await createTask(TEST_UID, { id, content: 'Original', schedule })).toMatchObject({ ok: true });
      suspendSchedulerForTest();
      vi.setSystemTime(new Date(2026, 4, 22, 10));
      await resumeSchedulerForTest(TEST_UID);
      expect(await updateTask(TEST_UID, id, { title: 'Edited' })).toMatchObject({ ok: true });
      if (action === 'reschedule') {
        expect(await updateTask(TEST_UID, id, { schedule: { ...schedule, minute: 30 } })).toMatchObject({ ok: true });
      } else if (action === 're-enable') {
        await setTaskEnabled(TEST_UID, id, false);
        await setTaskEnabled(TEST_UID, id, true);
      } else if (action === 'cutoff') {
        expect(await updateTask(TEST_UID, id, { end_condition: { type: 'count', max_runs: 2 } })).toMatchObject({ ok: true });
      }
      expect(await updateTask(TEST_UID, id, { content: 'Final' })).toMatchObject({ ok: true });
      suspendSchedulerForTest();
      vi.setSystemTime(new Date(2026, 4, 22, action === 'expire' ? 22 : 11));
      await resumeSchedulerForTest(TEST_UID);
      expect(armedDueAtForTest(id)).toBe(new Date(2026, 4, 23, 9, action === 'reschedule' ? 30 : 0).getTime());
      expect(autoRuntime.send).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['resume', -60_000], ['resume', -30_000], ['resume', 0], ['resume', 1], ['restart', 0],
  ] as const)('checks the 12-hour catch-up window at %s with offset %i ms', async (action, offset) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    activateUser(TEST_UID);
    const id = 'at_59595982';
    const schedule = action === 'restart'
      ? { type: 'one_time' as const, at: new Date(2026, 4, 22, 9).toISOString() }
      : { type: 'daily' as const, hour: 9, minute: 0 };
    expect(await createTask(TEST_UID, { id, content: 'Morning', schedule })).toMatchObject({ ok: true });
    if (action === 'restart') stopScheduler();
    else suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 21).getTime() + offset);
    if (action === 'restart') {
      startScheduler();
      await waitForSchedulerOutcome(() => armedDueAtForTest(id) !== null, 'startup at the cutoff');
    } else await resumeSchedulerForTest(TEST_UID);
    const tomorrow = new Date(2026, 4, 23, 9).getTime();
    expect(armedDueAtForTest(id)).toBe(offset > 0 ? tomorrow : Date.now() + AUTO_TASK_CATCH_UP_DELAY_MS);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS - 1);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    if (offset <= 0) await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1
      && (action === 'restart' || armedDueAtForTest(id) !== null), 'catch-up dispatch and reschedule');
    expect(armedDueAtForTest(id)).toBe(action === 'restart' ? null : tomorrow);
    expect(autoRuntime.send).toHaveBeenCalledTimes(offset > 0 ? 0 : 1);
  });

  it('replaces a pending catch-up when the user changes the scheduled time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    activateUser(TEST_UID);
    const id = 'at_59595971';
    expect(await createTask(TEST_UID, {
      id, content: 'Morning report', schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toMatchObject({ ok: true });
    suspendSchedulerForTest();
    vi.setSystemTime(new Date(2026, 4, 22, 10));
    await resumeSchedulerForTest(TEST_UID);
    expect(armedDueAtForTest(id)).toBe(Date.now() + AUTO_TASK_CATCH_UP_DELAY_MS);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await updateTask(TEST_UID, id, { schedule: { type: 'daily', hour: 11, minute: 0 } })).toMatchObject({ ok: true });
    const due = new Date(2026, 4, 22, 11).getTime();
    expect(armedDueAtForTest(id)).toBe(due);
    await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1, 'the rescheduled report');
    expect((await getTask(TEST_UID, id))?.last_run_at).toBe(new Date(due).toISOString());
  });

  it('keeps a restored hourly boundary across title and content edits and sends only the latest instructions', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const id = 'at_57585859';
    const schedule = { type: 'hourly' as const, interval_hours: 6 };
    expect(await createTask(TEST_UID, { id, content: 'Old inventory', schedule })).toMatchObject({ ok: true });
    vi.setSystemTime(new Date(2026, 4, 22, 15));
    await rescheduleAllForTest(TEST_UID);
    const due = new Date(2026, 4, 22, 21).getTime();
    expect(armedDueAtForTest(id)).toBe(due);

    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(await updateTask(TEST_UID, id, { title: 'Inventory', schedule })).toMatchObject({ ok: true });
    expect(armedDueAtForTest(id)).toBe(due);
    expect(await updateTask(TEST_UID, id, { content: 'Check current inventory' })).toMatchObject({ ok: true });
    expect(armedDueAtForTest(id)).toBe(due);
    await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const next = due + 6 * 60 * 60 * 1000;
    await waitForSchedulerOutcome(() => armedDueAtForTest(id) === next, 'the next six-hour interval');
    expect(autoRuntime.send).toHaveBeenCalledOnce();
    expect(autoRuntime.send.mock.calls[0][0].text).toBe('Check current inventory');
    expect((await getTask(TEST_UID, id))?.last_run_at).toBe(new Date(due).toISOString());
  });

  it('keeps a restored hourly boundary across repeated live syncs and fires it automatically', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 0, 0));
    const taskId = 'at_57585858';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'keep the recovered hourly cadence stable',
      schedule: { type: 'hourly', interval_hours: 6 },
    });
    expect(created.ok).toBe(true);

    // The 14:00 boundary was missed while this account was inactive. Restore
    // without catch-up (an account switch) starts a fresh six-hour interval.
    vi.setSystemTime(new Date(2026, 4, 22, 20, 0, 0));
    await rescheduleAllForTest(TEST_UID);
    const recoveredDueAt = new Date(2026, 4, 23, 2, 0, 0).getTime();
    expect(armedDueAtForTest(taskId)).toBe(recoveredDueAt);

    // Sync updates the task's content without changing its schedule. The
    // already recovered boundary must stay fixed, and dispatch must use the
    // latest persisted content when that boundary arrives.
    const firstSyncAt = new Date(2026, 4, 22, 21, 0, 0);
    vi.setSystemTime(firstSyncAt);
    const syncedTask = await getTask(TEST_UID, taskId);
    expect(syncedTask).not.toBeNull();
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), `${JSON.stringify({
      ...syncedTask,
      content: 'use the latest synced instructions',
      updated_at: firstSyncAt.toISOString(),
    }, null, 2)}\n`);
    await rescheduleAllAfterSyncForTest(TEST_UID);
    expect(armedDueAtForTest(taskId)).toBe(recoveredDueAt);

    // Repeated sync notifications used to restart the six-hour interval each
    // time, so frequent sync traffic could postpone the task indefinitely.
    for (const syncAt of [
      new Date(2026, 4, 22, 22, 0, 0),
      new Date(2026, 4, 22, 23, 0, 0),
    ]) {
      vi.setSystemTime(syncAt);
      await rescheduleAllAfterSyncForTest(TEST_UID);
      expect(armedDueAtForTest(taskId)).toBe(recoveredDueAt);
    }

    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    await waitForSchedulerOutcome(
      // Conversation creation precedes dispatch completion and timer rearming.
      () => armedDueAtForTest(taskId) === new Date(2026, 4, 23, 8, 0, 0).getTime(),
      'the sync-stable hourly occurrence to dispatch and rearm',
    );

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledWith(expect.objectContaining({
      text: 'use the latest synced instructions',
    }));
    expect((await getTask(TEST_UID, taskId))?.last_run_at)
      .toBe(new Date(recoveredDueAt).toISOString());
    expect(armedDueAtForTest(taskId))
      .toBe(new Date(2026, 4, 23, 8, 0, 0).getTime());
  });

  it('starts a changed daily schedule at the next boundary instead of back-filling today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 4, 8, 30, 0));
    const taskId = 'at_57575757';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run once per scheduled day',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    vi.setSystemTime(new Date(2026, 7, 4, 9, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);
    const firstRunAt = new Date(2026, 7, 4, 9, 0, 0).toISOString();
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(firstRunAt);

    vi.setSystemTime(new Date(2026, 7, 4, 12, 32, 27));
    const updated = await updateTask(TEST_UID, taskId, {
      schedule: { type: 'daily', hour: 10, minute: 0 },
    });
    expect(updated.ok).toBe(true);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(firstRunAt);
    expect(armedDueAtForTest(taskId))
      .toBe(new Date(2026, 7, 5, 10, 0, 0).getTime());

    vi.setSystemTime(new Date(2026, 7, 4, 13, 0, 0));
    const renamed = await updateTask(TEST_UID, taskId, {
      title: 'Renamed after the schedule change',
      schedule: { type: 'daily', hour: 10, minute: 0 },
    });
    expect(renamed.ok).toBe(true);
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(firstRunAt);
    expect(armedDueAtForTest(taskId))
      .toBe(new Date(2026, 7, 5, 10, 0, 0).getTime());
  });

  it('starts a changed hourly schedule one full interval after the edit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 4, 8, 0, 0));
    const taskId = 'at_53535353';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'switch to an elapsed cadence',
      schedule: { type: 'daily', hour: 18, minute: 0 },
    });
    expect(created.ok).toBe(true);

    const editedAt = new Date(2026, 7, 4, 12, 30, 0);
    vi.setSystemTime(editedAt);
    const updated = await updateTask(TEST_UID, taskId, {
      schedule: { type: 'hourly', interval_hours: 6 },
    });
    expect(updated.ok).toBe(true);
    expect(armedDueAtForTest(taskId)).toBe(editedAt.getTime() + 6 * 60 * 60 * 1000);
    if (!updated.ok) return;
    expect(updated.task.schedule_anchor_at).toBe(editedAt.toISOString());
    expect(nextDueAtForTest(updated.task, new Date(2026, 7, 4, 13, 0, 0))?.getTime())
      .toBe(editedAt.getTime() + 6 * 60 * 60 * 1000);
  });

  it('keeps a changed daily schedule on the same day when its boundary is still ahead', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 4, 8, 30, 0));
    const taskId = 'at_56575757';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run at the newly selected future time',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    vi.setSystemTime(new Date(2026, 7, 4, 8, 45, 0));
    const updated = await updateTask(TEST_UID, taskId, {
      schedule: { type: 'daily', hour: 10, minute: 0 },
    });
    expect(updated.ok).toBe(true);
    expect(armedDueAtForTest(taskId))
      .toBe(new Date(2026, 7, 4, 10, 0, 0).getTime());

    vi.setSystemTime(new Date(2026, 7, 4, 10, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at)
      .toBe(new Date(2026, 7, 4, 10, 0, 0).toISOString());
  });

  it('preserves an already-due occurrence when a normal edit resubmits the same schedule', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 4, 8, 30, 0));
    const taskId = 'at_55575757';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'keep the pending occurrence',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    const editAt = new Date(2026, 7, 4, 9, 0, 1);
    vi.setSystemTime(editAt);
    const updated = await updateTask(TEST_UID, taskId, {
      title: 'Renamed without changing the schedule',
      schedule: { minute: 0, type: 'daily', hour: 9 },
    });
    expect(updated.ok).toBe(true);
    expect(armedDueAtForTest(taskId)).toBe(editAt.getTime());

    await _onTimerFireForTest(TEST_UID, taskId);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(editAt.toISOString());
  });

  it('fires a runnable due task while the screen is locked', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    let finishConversation!: (conversation: { conversation_id: string }) => void;
    autoRuntime.createConversation.mockReturnValueOnce(new Promise(resolve => {
      finishConversation = resolve;
    }));
    const taskId = 'at_60606060';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run while the screen is locked',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    electronRuntime.idleState = 'locked';
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await waitForSchedulerOutcome(
      () => autoRuntime.createConversation.mock.calls.length === 1,
      'the locked-screen occurrence to dispatch',
    );
    expect(autoRuntime.send).not.toHaveBeenCalled();
    finishConversation({ conversation_id: 'cid_auto' });
    // Creation starts before handoff preparation and dispatch. Wait for the
    // completed occurrence and its next boundary before inspecting or cleaning it.
    await waitForSchedulerOutcome(
      () => armedDueAtForTest(taskId) === new Date(2026, 4, 23, 9, 0, 0).getTime(),
      'the locked-screen occurrence to finish and rearm',
    );

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at)
      .toBe(new Date(2026, 4, 22, 9, 0, 0).toISOString());
  });

  it('fires normally when the computer is idle but not locked', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    const taskId = 'at_62626262';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'idle is still awake',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    vi.setSystemTime(new Date(2026, 4, 22, 9, 0, 0));
    electronRuntime.idleState = 'idle';
    await _onTimerFireForTest(TEST_UID, taskId);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at)
      .toBe(new Date(2026, 4, 22, 9, 0, 0).toISOString());
  });

  it('does not persist state or create a conversation for an overdue task restored without catch-up (account switch)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    const taskId = 'at_61616161';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'do not catch this up',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    const configBefore = fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8');
    vi.setSystemTime(new Date(2026, 4, 22, 10, 0, 0));
    await rescheduleAllForTest(TEST_UID);

    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(await getTask(TEST_UID, taskId)).toMatchObject({ enabled: true });
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBeUndefined();
    expect(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8')).toBe(configBefore);
  });

  it('does not mistake the one-hour cap wake-up for the restored task due time', async () => {
    vi.useFakeTimers();
    const restoredAt = new Date(2026, 4, 22, 18, 57, 59);
    vi.setSystemTime(restoredAt);
    const taskId = 'at_64646464';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run at seven tomorrow',
      schedule: { type: 'daily', hour: 7, minute: 0 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const priorRunAt = new Date(2026, 4, 19, 7, 0, 0).toISOString();
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify({
      ...created.task,
      last_run_at: priorRunAt,
    }));
    await rescheduleAllForTest(TEST_UID);

    const actualDueAt = new Date(2026, 4, 23, 7, 0, 0);
    expect(armedDueAtForTest(taskId)).toBe(actualDueAt.getTime());

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(priorRunAt);
    expect(armedDueAtForTest(taskId)).toBe(actualDueAt.getTime());
  });

  it('does not disable or mutate an expired one-time task during a restore without catch-up (account switch)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T08:30:00.000Z'));
    const taskId = 'at_63636363';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'do not restore this occurrence',
      schedule: { type: 'one_time', at: '2026-05-22T09:00:00.000Z' },
    });
    expect(created.ok).toBe(true);

    const configBefore = fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8');
    vi.setSystemTime(new Date('2026-05-22T10:00:00.000Z'));
    await rescheduleAllForTest(TEST_UID);

    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(await getTask(TEST_UID, taskId)).toMatchObject({ enabled: true });
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBeUndefined();
    expect(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8')).toBe(configBefore);
  });

  it('runs manually without changing schedule state, enabled state, device binding, or last run', async () => {
    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_65656565';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run on demand',
      enabled: false,
      schedule: { type: 'one_time', at: '2099-05-22T09:00:00.000Z' },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const persisted = {
      ...created.task,
      device_id: '11:22:33:44:55:66',
      device_name: 'Remote workstation',
      last_run_at: '2026-05-21T09:00:00.000Z',
    };
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify(persisted));
    const configBefore = fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8');

    const result = await runTaskNow(TEST_UID, taskId);
    unsubscribe();

    expect(result).toEqual({ ok: true, cid: 'cid_auto' });
    expect(autoRuntime.createConversation).toHaveBeenCalledWith(TEST_UID, {
      kind: 'normal',
      title: 'run on demand',
      conversationId: expect.any(String),
      originAutoTaskId: taskId,
    });
    expect(autoRuntime.send).toHaveBeenCalledWith({
      userId: TEST_UID,
      cid: 'cid_auto',
      text: 'run on demand',
      notificationKind: 'automation',
      automationRecipient: { id: 'commander', initializeReplyTarget: true },
      beforeDispatch: expect.any(Function),
      retryBeforeEnqueue: expect.any(Function),
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'conv_created',
      source: 'manual',
      user_id: TEST_UID,
      cid: 'cid_auto',
      task_id: taskId,
    });
    // The admitted run is counted and remembered, with the conversation later
    // runs continue in; everything else in the record, including the
    // scheduled-occurrence stamp, is untouched.
    const { run_count, last_run, conversation_id, ...untouched } = JSON.parse(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId), 'utf8'));
    expect(untouched).toEqual(JSON.parse(configBefore));
    expect(run_count).toBe(1);
    expect(last_run).toMatchObject({ cid: 'cid_auto', status: 'running' });
    expect(conversation_id).toBe('cid_auto');
    expect(await getTask(TEST_UID, taskId)).toMatchObject({
      enabled: false,
      device_id: '11:22:33:44:55:66',
      last_run_at: '2026-05-21T09:00:00.000Z',
      schedule: { type: 'one_time', at: '2099-05-22T09:00:00.000Z' },
    });
  });

  it('emits one manual failure terminal when the requested task is invalid or stale', async () => {
    const events: any[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, (ev) => events.push(ev));

    expect(await runTaskNow(TEST_UID, 'not-a-task-id')).toEqual({
      ok: false,
      error: 'invalid_id',
    });
    expect(await runTaskNow(TEST_UID, 'at_12121212')).toEqual({
      ok: false,
      error: 'not_found',
    });
    unsubscribe();

    expect(events).toEqual([
      expect.objectContaining({
        type: 'fire_failed',
        source: 'manual',
        error_code: 'invalid_id',
      }),
      expect.objectContaining({
        type: 'fire_failed',
        source: 'manual',
        error_code: 'not_found',
      }),
    ]);
  });

  it.each(['delete', 'disable', 'reschedule', 'edit'] as const)(
    'uses the committed task after a concurrent %s before scheduled admission', async mutation => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
      const taskId = 'at_61616161';
      expect((await createTask(TEST_UID, {
        id: taskId, content: 'old report',
        schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
      })).ok).toBe(true);
      const configFile = autoTaskConfigFile(TEST_UID, taskId);
      const readJson = storage.readJson;
      let release!: () => void;
      let captured = false;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      const spy = vi.spyOn(storage, 'readJson').mockImplementation(async (...args) => {
        const result = await readJson(...args);
        if (!captured && args[0] === configFile) {
          captured = true;
          await barrier;
        }
        return result;
      });
      const firing = _onTimerFireForTest(TEST_UID, taskId);
      try {
        await waitForSchedulerOutcome(() => captured, 'the scheduler task read');
        if (mutation === 'delete') expect(await deleteTask(TEST_UID, taskId)).toEqual({ ok: true });
        if (mutation === 'disable') expect((await setTaskEnabled(TEST_UID, taskId, false)).ok).toBe(true);
        if (mutation === 'reschedule') expect((await updateTask(TEST_UID, taskId, {
          schedule: { type: 'one_time', at: '2026-05-23T09:00:00.000Z' },
        })).ok).toBe(true);
        if (mutation === 'edit') expect((await updateTask(TEST_UID, taskId, { content: 'new report' })).ok).toBe(true);
        expect(autoRuntime.send).not.toHaveBeenCalled();
        release();
        await firing;
        const saved = await getTask(TEST_UID, taskId);
        if (mutation === 'edit') {
          expect(autoRuntime.send).toHaveBeenCalledExactlyOnceWith({
            userId: TEST_UID, cid: 'cid_auto', text: 'new report', notificationKind: 'automation',
            automationRecipient: { id: 'commander', initializeReplyTarget: true },
            beforeDispatch: expect.any(Function),
            retryBeforeEnqueue: expect.any(Function),
          });
          expect(saved?.last_run_at).toBe('2026-05-22T09:00:00.000Z');
        } else {
          expect(autoRuntime.createConversation).not.toHaveBeenCalled();
          expect(autoRuntime.send).not.toHaveBeenCalled();
          expect(saved?.last_run_at).toBeUndefined();
          if (mutation === 'delete') expect(saved).toBeNull();
        }
      } finally {
        release();
        await firing;
        spy.mockRestore();
      }
    },
  );

  it('fires a due one-time task, copies attachments, emits an event, and disables the task', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));

    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_66666666';
    writeProject(TEST_UID, 'p_auto_project', ['agent_codex']);
    autoRuntime.getAgent.mockResolvedValue({ agent_id: 'agent_codex', name: 'Codex' });
    await uploadAttachment(TEST_UID, taskId, '../brief.md', Buffer.from('brief'));
    await uploadAttachment(TEST_UID, taskId, 'z-first.txt', Buffer.from('first'));
    await uploadAttachment(TEST_UID, taskId, 'a-last.txt', Buffer.from('last'));

    const created = await createTask(TEST_UID, {
      id: taskId,
      title: 'Morning run',
      content: 'send the morning report',
      project_id: 'p_auto_project',
      attachments: ['z-first.txt', 'brief.md', 'a-last.txt'],
      recipient: { kind: 'agent', id: 'agent_codex', name: 'Codex' },
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(autoRuntime.createConversation).toHaveBeenCalledWith(TEST_UID, {
      kind: 'normal',
      title: 'Morning run',
      projectId: 'p_auto_project',
      conversationId: expect.any(String),
      originAutoTaskId: taskId,
    });
    expect(autoRuntime.send).toHaveBeenCalledWith({
      userId: TEST_UID,
      cid: 'cid_auto',
      text: '@Codex send the morning report',
      notificationKind: 'automation',
      automationRecipient: { id: 'agent_codex', initializeReplyTarget: true },
      beforeDispatch: expect.any(Function),
      retryBeforeEnqueue: expect.any(Function),
      attachments: ['z-first.txt', 'brief.md', 'a-last.txt'],
    });
    expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'conv_created',
      source: 'scheduled',
      user_id: TEST_UID,
      cid: 'cid_auto',
      task_id: taskId,
    });
    expect(events[0].duration_ms).toEqual(expect.any(Number));
    expect(fs.readFileSync(path.join(projectChatAttachmentDir(TEST_UID, 'p_auto_project', 'cid_auto'), 'brief.md'), 'utf8')).toBe('brief');

    const task = await getTask(TEST_UID, taskId);
    expect(task?.enabled).toBe(false);
    expect(task?.last_run_at).toBe('2026-05-22T09:00:00.000Z');
  });

  it('resolves the current Agent name by stable id when a scheduled task fires after a rename', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    autoRuntime.getAgent.mockResolvedValue({
      agent_id: 'agent_codex',
      name: 'Codex Renamed',
    });

    const taskId = 'at_67676767';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'send the renamed-agent report',
      recipient: { kind: 'agent', id: 'agent_codex', name: 'Old Codex Name' },
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);

    expect(autoRuntime.getAgent).toHaveBeenCalledWith('agent_codex');
    expect(autoRuntime.send).toHaveBeenCalledWith({
      userId: TEST_UID,
      cid: 'cid_auto',
      text: '@Codex Renamed send the renamed-agent report',
      notificationKind: 'automation',
      automationRecipient: { id: 'agent_codex', initializeReplyTarget: true },
      beforeDispatch: expect.any(Function),
      retryBeforeEnqueue: expect.any(Function),
    });
  });

  it('rolls back the empty conversation and emits a failure fire event when dispatch fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    autoRuntime.send.mockResolvedValue({ ok: false, error: 'conversation unavailable', admission_rejected: true });

    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_77777777';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run once',
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.deleteConversation).toHaveBeenCalledWith(TEST_UID, 'cid_auto', null, expect.any(Function));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'fire_failed',
      source: 'scheduled',
      user_id: TEST_UID,
      cid: 'cid_auto',
      task_id: taskId,
      error_code: 'send_not_ok',
    });
    expect(events[0].duration_ms).toEqual(expect.any(Number));
    const task = await getTask(TEST_UID, taskId);
    expect(task?.enabled).toBe(false);
    expect(task?.conversation_id).toBeUndefined();
    expect(task?.last_run_at).toBe('2026-05-22T09:00:00.000Z');
  });

  it.each(['agent_disabled', 'unknown', 'threw'] as const)('records only the scheduled %s failure without storing the raw error', async mode => {
    const { listAutomationRunsForUpdates } = await import('../../../src/main/features/auto_tasks');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00Z'));
    const taskId = 'at_88441122';
    const secret = 'private failure detail';
    if (mode === 'threw') autoRuntime.send.mockRejectedValue(new Error(secret));
    else autoRuntime.send.mockResolvedValue({ ok: false, error: secret,
      ...(mode === 'agent_disabled' ? { admission_rejected: true, rejection_code: mode } : {}) });
    expect((await createTask(TEST_UID, {
      id: taskId, content: 'Morning report', schedule: { type: 'one_time', at: '2026-05-22T08:59:00Z' },
    })).ok).toBe(true);
    expect(await runTaskNow(TEST_UID, taskId)).toMatchObject({
      ok: false, reason: mode === 'agent_disabled' ? 'agent_disabled' : 'unconfirmed',
    });
    expect(await listAutomationRunsForUpdates(TEST_UID)).toEqual([]);
    await _onTimerFireForTest(TEST_UID, taskId);
    const rows = await listAutomationRunsForUpdates(TEST_UID);
    expect(rows).toMatchObject([{ id: taskId, launchFailures: [
      { reason: mode === 'agent_disabled' ? 'agent_disabled' : 'unconfirmed', atMs: Date.now() },
    ] }]);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
    expect(await getTask(TEST_UID, taskId)).not.toHaveProperty('last_run');
  });

  it.each(['manual', 'scheduled'] as const)('retries %s conversation creation and dispatches the resulting task only once', async source => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    activateUser(TEST_UID);
    const taskId = 'at_46464646';
    expect((await createTask(TEST_UID, {
      id: taskId, content: 'Prepare the roster',
      schedule: { type: 'one_time', at: source === 'manual' ? '2026-05-22T10:00:00.000Z' : '2026-05-22T08:59:00.000Z' },
    })).ok).toBe(true);
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    let attempts = 0;
    autoRuntime.createConversation.mockImplementation(async (_uid, opts) => {
      const conversation = openConversation(opts.conversationId || 'initially-created', opts.projectId);
      if (++attempts === 1) throw Object.assign(new Error('temporarily locked after index write'), { code: 'EBUSY' });
      return conversation;
    });
    try {
      const firing = source === 'manual' ? runTaskNow(TEST_UID, taskId) : _onTimerFireForTest(TEST_UID, taskId);
      await waitForSchedulerOutcome(() => attempts === 1, 'the failed conversation creation');
      expect(autoRuntime.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      await firing;
      expect(attempts).toBe(2);
      expect(autoRuntime.conversations.size).toBe(1);
      expect(autoRuntime.send).toHaveBeenCalledOnce();
      expect(events.map(event => event.type)).toEqual(['conv_created']);
      const stored = await getTask(TEST_UID, taskId);
      expect(stored?.run_count).toBe(1);
      expect(stored?.enabled).toBe(source === 'manual');
    } finally { unsubscribe(); }
  });

  it.each(['busy', 'denied', 'deleted'] as const)('ends a failed trigger once when creation is %s', async failure => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    activateUser(TEST_UID);
    const taskId = 'at_47474747';
    expect((await createTask(TEST_UID, {
      id: taskId, content: 'Prepare the roster',
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    })).ok).toBe(true);
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    autoRuntime.createConversation.mockRejectedValue(Object.assign(new Error('creation refused'), {
      code: failure === 'denied' ? 'EACCES' : 'EBUSY',
    }));
    try {
      const firing = _onTimerFireForTest(TEST_UID, taskId);
      await waitForSchedulerOutcome(() => autoRuntime.createConversation.mock.calls.length === 1, 'the failed creation');
      if (failure === 'deleted') expect((await deleteTask(TEST_UID, taskId)).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      if (failure === 'busy') {
        await waitForSchedulerOutcome(() => autoRuntime.createConversation.mock.calls.length === 2, 'the first retry');
        await vi.advanceTimersByTimeAsync(3000);
      }
      await firing;
      expect(autoRuntime.createConversation).toHaveBeenCalledTimes(failure === 'busy' ? 3 : 1);
      expect(autoRuntime.send).not.toHaveBeenCalled();
      expect(events.map(event => event.type)).toEqual(['fire_failed']);
      expect((await getTask(TEST_UID, taskId))?.run_count).toBeUndefined();
    } finally { unsubscribe(); }
  });

  it('delivers fire events only to listeners for the owning account', async () => {
    const ownEvents: any[] = [];
    const foreignEvents: any[] = [];
    const unsubscribeOwn = subscribeFiresForUser(TEST_UID, (ev) => ownEvents.push(ev));
    const unsubscribeForeign = subscribeFiresForUser('another-account', (ev) => foreignEvents.push(ev));
    const taskId = 'at_78787878';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'account scoped delivery',
      enabled: false,
      schedule: { type: 'one_time', at: '2099-05-22T09:00:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await runTaskNow(TEST_UID, taskId);
    unsubscribeOwn();
    unsubscribeForeign();

    expect(ownEvents).toEqual([
      expect.objectContaining({
        type: 'conv_created',
        source: 'manual',
        user_id: TEST_UID,
        task_id: taskId,
        cid: 'cid_auto',
      }),
    ]);
    expect(foreignEvents).toEqual([]);
  });

  it('claims a due boundary so concurrent schedulers cannot double-fire it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    autoRuntime.createConversation
      .mockImplementationOnce(createsConversation('cid_auto_1'))
      .mockImplementationOnce(createsConversation('cid_auto_2'));

    const taskId = 'at_88888888';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'daily run',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    vi.setSystemTime(new Date(2026, 4, 22, 9, 0, 0));
    await Promise.all([
      _onTimerFireForTest(TEST_UID, taskId),
      _onTimerFireForTest(TEST_UID, taskId),
    ]);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    let task = await getTask(TEST_UID, taskId);
    expect(task?.last_run_at).toBe(new Date(2026, 4, 22, 9, 0, 0).toISOString());

    vi.setSystemTime(new Date(2026, 4, 23, 9, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);

    // The next day's run continues in the first day's conversation.
    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send.mock.calls.map(([input]) => input.cid)).toEqual(['cid_auto_1', 'cid_auto_1']);
    task = await getTask(TEST_UID, taskId);
    expect(task?.last_run_at).toBe(new Date(2026, 4, 23, 9, 0, 0).toISOString());
  });

  it.each(['one_time', 'hourly', 'daily'] as const)('spaces out failed admissions and dispatches the original %s occurrence once after recovery', async type => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const due = new Date(2026, 4, 22, 9);

    const taskId = 'at_99999999';
    const schedule: Schedule = type === 'one_time' ? { type, at: due.toISOString() }
      : type === 'hourly' ? { type, interval_hours: 1 } : { type, hour: 9, minute: 0 };
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'Scheduled report',
      schedule,
    });
    expect(created.ok).toBe(true);

    const claimFile = path.join(userLocalRoot(TEST_UID), 'auto_task_claims', taskId, `${due.getTime()}.json`);
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    const failed = expect.objectContaining({ type: 'fire_failed', source: 'scheduled',
      task_id: taskId, error_code: 'mark_ran_failed' });
    try {
      _setMarkRanFailureForTest(new Error('injected persistence failure'));
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await waitForSchedulerOutcome(() => events.length > 0 && armedDueAtForTest(taskId) !== null, 'the first delayed retry');
      expect(armedDueAtForTest(taskId)).toBe(due.getTime() + AUTO_TASK_CATCH_UP_DELAY_MS);
      await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS - 1);
      expect(events).toEqual([failed]);
      expect(autoRuntime.createConversation).not.toHaveBeenCalled();
      expect((await getTask(TEST_UID, taskId))?.last_run_at).toBeUndefined();
      expect(fs.existsSync(claimFile)).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await waitForSchedulerOutcome(() => events.length > 1 && armedDueAtForTest(taskId) !== null, 'the second delayed retry');
      const recoveryAt = due.getTime() + 2 * AUTO_TASK_CATCH_UP_DELAY_MS;
      expect(armedDueAtForTest(taskId)).toBe(recoveryAt);
      // A content save and a live sync may both rebuild timers while the run waits.
      expect((await updateTask(TEST_UID, taskId, { title: 'Updated report' })).ok).toBe(true);
      await rescheduleAllAfterSyncForTest(TEST_UID);
      expect(armedDueAtForTest(taskId)).toBe(recoveryAt);

      _setMarkRanFailureForTest(null);
      await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
      await waitForSchedulerOutcome(() => events.length > 2, 'the recovered dispatch');
      expect(events).toEqual([failed, failed, expect.objectContaining({ type: 'conv_created', task_id: taskId })]);
      expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
      expect(autoRuntime.send).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(claimFile)).toBe(true);
      expect(await getTask(TEST_UID, taskId)).toMatchObject({ enabled: type !== 'one_time',
        last_run_at: new Date(recoveryAt).toISOString(), run_count: 1 });
    } finally {
      _setMarkRanFailureForTest(null);
      unsubscribe();
    }
  });

  it.each(['disabled', 'expired'] as const)('drops an admission retry when the occurrence is %s', async outcome => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8));
    const due = new Date(2026, 4, 22, 8, 1);
    const schedule: Schedule = outcome === 'disabled'
      ? { type: 'one_time', at: due.toISOString() } : { type: 'daily', hour: 8, minute: 1 };
    const created = await createTask(TEST_UID, { content: 'Scheduled reminder', schedule });
    if (!created.ok) throw new Error('Schedule fixture rejected');
    const id = created.task.id;
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    try {
      _setMarkRanFailureForTest(new Error('injected persistence failure'));
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForSchedulerOutcome(() => events.length > 0 && armedDueAtForTest(id) !== null, 'the first delayed retry');
      expect(armedDueAtForTest(id)).toBe(due.getTime() + AUTO_TASK_CATCH_UP_DELAY_MS);
      _setMarkRanFailureForTest(null);
      if (outcome === 'disabled') {
        expect((await setTaskEnabled(TEST_UID, id, false)).ok).toBe(true);
      } else {
        vi.setSystemTime(due.getTime() + AUTO_TASK_CATCH_UP_WINDOW_MS);
      }
      await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
      const next = outcome === 'disabled' ? null : new Date(2026, 4, 23, 8, 1).getTime();
      await waitForSchedulerOutcome(() => armedDueAtForTest(id) === next, 'the stale retry to be discarded');
      expect(autoRuntime.createConversation).not.toHaveBeenCalled();
      expect(autoRuntime.send).not.toHaveBeenCalled();
      expect(events).toEqual([expect.objectContaining({ type: 'fire_failed', error_code: 'mark_ran_failed' })]);
      expect((await getTask(TEST_UID, id))?.last_run_at).toBeUndefined();
    } finally {
      _setMarkRanFailureForTest(null);
      unsubscribe();
    }
  });
});

describe('isDue: one_time', () => {
  it('fires when now >= at and no prior run', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' });
    expect(isDue(task, new Date('2026-05-22T09:00:00.000Z'), null)).toBe(true);
    expect(isDue(task, new Date('2026-05-22T09:00:30.000Z'), null)).toBe(true);
  });

  it('does not fire before `at`', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' });
    expect(isDue(task, new Date('2026-05-22T08:59:00.000Z'), null)).toBe(false);
  });

  it('never re-fires after a prior run', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' });
    const lastRun = new Date('2026-05-22T09:00:30.000Z');
    expect(isDue(task, new Date('2026-05-22T09:01:00.000Z'), lastRun)).toBe(false);
    expect(isDue(task, new Date('2026-05-23T09:00:00.000Z'), lastRun)).toBe(false);
  });

  it('disabled task does not fire even when due', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' }, { enabled: false });
    expect(isDue(task, new Date('2026-05-22T09:00:00.000Z'), null)).toBe(false);
  });
});

describe('isDue: daily', () => {
  // Use local-time fixed values: the boundary is computed in local time by
  // _crossedTodayBoundary. Build Date objects via Date(year, m, d, h, m).
  const sched: Schedule = { type: 'daily', hour: 9, minute: 0 };

  it('fires at the boundary on first run', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 22, 9, 0, 0); // local 09:00
    expect(isDue(task, now, null)).toBe(true);
  });

  it('does not fire before the boundary', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 22, 8, 59, 0);
    expect(isDue(task, now, null)).toBe(false);
  });

  it('does not re-fire after firing past the boundary', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 22, 9, 30, 0);
    const lastRun = new Date(2026, 4, 22, 9, 0, 30); // already ran at boundary
    expect(isDue(task, now, lastRun)).toBe(false);
  });

  it('fires the next day after the new boundary is crossed', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 23, 9, 0, 0);
    const lastRun = new Date(2026, 4, 22, 9, 0, 30);
    expect(isDue(task, now, lastRun)).toBe(true);
  });
});

describe('isDue: hourly and end conditions', () => {
  it('uses create / last-run time as the hourly interval baseline', () => {
    const createdAt = new Date(2026, 4, 22, 8, 0, 0);
    const task = makeTask(
      { type: 'hourly', interval_hours: 6 },
      { created_at: createdAt.toISOString(), updated_at: createdAt.toISOString() },
    );
    expect(isDue(task, new Date(2026, 4, 22, 13, 59, 59), createdAt)).toBe(false);
    expect(isDue(task, new Date(2026, 4, 22, 14, 0, 0), createdAt)).toBe(true);
    expect(nextDueAtForTest(task, createdAt)?.getTime())
      .toBe(new Date(2026, 4, 22, 14, 0, 0).getTime());
  });

  it('includes the local end date and blocks later dates or exhausted counts', () => {
    const schedule: Schedule = { type: 'daily', hour: 9, minute: 0 };
    const dateLimited = makeTask(schedule, {
      end_condition: { type: 'date', date: '2026-05-22' },
    });
    expect(isDue(dateLimited, new Date(2026, 4, 22, 9, 0, 0), null)).toBe(true);
    expect(isDue(dateLimited, new Date(2026, 4, 23, 9, 0, 0), null)).toBe(false);
    expect(nextDueAtForTest(dateLimited, new Date(2026, 4, 23, 8, 0, 0))).toBeNull();

    const countLimited = makeTask(schedule, {
      end_condition: { type: 'count', max_runs: 2 },
      scheduled_run_count: 2,
    });
    expect(isDue(countLimited, new Date(2026, 4, 22, 9, 0, 0), null)).toBe(false);
    expect(nextDueAtForTest(countLimited, new Date(2026, 4, 22, 8, 0, 0))).toBeNull();
  });
});

describe('scheduler next due: recurring creation baseline', () => {
  it('does not schedule disabled tasks or completed one-time tasks', () => {
    const now = new Date(2026, 4, 27, 8, 30, 0);
    expect(nextDueAtForTest(
      makeTask({ type: 'daily', hour: 9, minute: 0 }, { enabled: false }),
      now,
    )).toBeNull();
    expect(nextDueAtForTest(
      makeTask(
        { type: 'one_time', at: new Date(2026, 4, 27, 9, 0, 0).toISOString() },
        { last_run_at: new Date(2026, 4, 27, 9, 0, 1).toISOString() },
      ),
      now,
    )).toBeNull();
  });

  it('does not immediately run a daily task created after today boundary', () => {
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 4, 27, 20, 7, 50).toISOString(),
        updated_at: new Date(2026, 4, 27, 20, 7, 50).toISOString(),
      },
    );
    const now = new Date(2026, 4, 27, 20, 7, 51);
    const next = nextDueAtForTest(task, now);
    expect(next?.getFullYear()).toBe(2026);
    expect(next?.getMonth()).toBe(4);
    expect(next?.getDate()).toBe(28);
    expect(next?.getHours()).toBe(9);
    expect(next?.getMinutes()).toBe(0);
  });

  it('still runs a daily task created before today boundary at the boundary', () => {
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 4, 27, 8, 30, 0).toISOString(),
        updated_at: new Date(2026, 4, 27, 8, 30, 0).toISOString(),
      },
    );
    const now = new Date(2026, 4, 27, 8, 30, 1);
    const next = nextDueAtForTest(task, now);
    expect(next?.getDate()).toBe(27);
    expect(next?.getHours()).toBe(9);
    expect(next?.getMinutes()).toBe(0);
  });

  it('projects weekly tasks to the matching weekday and then the next week after a run', () => {
    const task = makeTask(
      { type: 'weekly', weekday: 5, hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 4, 18, 8, 0, 0).toISOString(), // Monday
        updated_at: new Date(2026, 4, 18, 8, 0, 0).toISOString(),
      },
    );
    const next = nextDueAtForTest(task, new Date(2026, 4, 18, 10, 0, 0));
    expect(next?.getDay()).toBe(5);
    expect(next?.getDate()).toBe(22);
    expect(next?.getHours()).toBe(9);

    const afterRun = nextDueAtForTest(
      { ...task, last_run_at: new Date(2026, 4, 22, 9, 0, 1).toISOString() },
      new Date(2026, 4, 22, 10, 0, 0),
    );
    expect(afterRun?.getDate()).toBe(29);
    expect(afterRun?.getHours()).toBe(9);
  });

  it('projects day=31 monthly tasks to the next month last day after a run', () => {
    const task = makeTask(
      { type: 'monthly', day: 31, hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 0, 31, 8, 0, 0).toISOString(),
        updated_at: new Date(2026, 0, 31, 8, 0, 0).toISOString(),
        last_run_at: new Date(2026, 0, 31, 9, 0, 1).toISOString(),
      },
    );
    const next = nextDueAtForTest(task, new Date(2026, 0, 31, 10, 0, 0));
    expect(next?.getMonth()).toBe(1);
    expect(next?.getDate()).toBe(28);
    expect(next?.getHours()).toBe(9);
  });
});

// The no-backfill baseline still applies whenever no catch-up is owed: account
// switches, sync, edits, and misses outside the catch-up window.
describe('scheduler restore without catch-up starts at the next boundary', () => {
  it('starts a fresh hourly interval instead of back-filling missed intervals', () => {
    const now = new Date(2026, 4, 27, 20, 0, 0);
    const next = nextDueAfterRestoreForTest(
      makeTask(
        { type: 'hourly', interval_hours: 6 },
        {
          created_at: new Date(2026, 4, 27, 8, 0, 0).toISOString(),
          updated_at: new Date(2026, 4, 27, 8, 0, 0).toISOString(),
        },
      ),
      now,
    );

    expect(next?.getTime()).toBe(new Date(2026, 4, 28, 2, 0, 0).getTime());
  });

  it('schedules the next day instead of back-filling a missed daily task', () => {
    const now = new Date(2026, 4, 27, 10, 30, 0);
    const next = nextDueAfterRestoreForTest(
      makeTask(
        { type: 'daily', hour: 9, minute: 0 },
        { last_run_at: new Date(2026, 4, 26, 9, 0, 0).toISOString() },
      ),
      now,
    );

    expect(next?.getDate()).toBe(28);
    expect(next?.getHours()).toBe(9);
    expect(next?.getMinutes()).toBe(0);
  });

  it('keeps a future same-day boundary when the app opens before it', () => {
    const now = new Date(2026, 4, 27, 8, 30, 0);
    const next = nextDueAfterRestoreForTest(
      makeTask({ type: 'daily', hour: 9, minute: 0 }),
      now,
    );

    expect(next?.getDate()).toBe(27);
    expect(next?.getHours()).toBe(9);
    expect(next?.getMinutes()).toBe(0);
  });

  it('does not back-fill an expired one-time task', () => {
    const now = new Date(2026, 4, 27, 10, 30, 0);
    expect(nextDueAfterRestoreForTest(
      makeTask({ type: 'one_time', at: new Date(2026, 4, 27, 9, 0, 0).toISOString() }),
      now,
    )).toBeNull();
  });
});

describe('catch-up eligibility after wake or startup', () => {
  const daily9 = (overrides: Partial<AutoTask> = {}) => makeTask(
    { type: 'daily', hour: 9, minute: 0 },
    { last_run_at: new Date(2026, 4, 21, 9, 0, 0).toISOString(), ...overrides },
  );

  it('finds the latest missed occurrence across midnight, week, and month ends', () => {
    expect(catchUpBoundaryForTest(
      makeTask({ type: 'daily', hour: 23, minute: 0 }, {
        last_run_at: new Date(2026, 4, 21, 23, 0, 0).toISOString(),
      }),
      new Date(2026, 4, 23, 7, 0, 0),
    )?.getTime()).toBe(new Date(2026, 4, 22, 23, 0, 0).getTime());

    // Friday 18:15 missed, checked early Saturday.
    expect(catchUpBoundaryForTest(
      makeTask({ type: 'weekly', weekday: 5, hour: 18, minute: 15 }, {
        last_run_at: new Date(2026, 4, 15, 18, 15, 0).toISOString(),
      }),
      new Date(2026, 4, 23, 5, 0, 0),
    )?.getTime()).toBe(new Date(2026, 4, 22, 18, 15, 0).getTime());

    // day=31 falls on April 30; the miss is found from May 1.
    expect(catchUpBoundaryForTest(
      makeTask({ type: 'monthly', day: 31, hour: 23, minute: 0 }, {
        last_run_at: new Date(2026, 2, 31, 23, 0, 0).toISOString(),
      }),
      new Date(2026, 4, 1, 6, 0, 0),
    )?.getTime()).toBe(new Date(2026, 3, 30, 23, 0, 0).getTime());

    // Only the latest of several missed hourly intervals runs.
    expect(catchUpBoundaryForTest(
      makeTask({ type: 'hourly', interval_hours: 2 }, {
        created_at: new Date(2026, 4, 22, 8, 0, 0).toISOString(),
        updated_at: new Date(2026, 4, 22, 8, 0, 0).toISOString(),
      }),
      new Date(2026, 4, 22, 13, 30, 0),
    )?.getTime()).toBe(new Date(2026, 4, 22, 12, 0, 0).getTime());
  });

  it('includes an occurrence exactly 12 hours old and skips anything older', () => {
    const missed = new Date(2026, 4, 22, 9, 0, 0).getTime();
    expect(catchUpBoundaryForTest(daily9(), new Date(missed + AUTO_TASK_CATCH_UP_WINDOW_MS))?.getTime())
      .toBe(missed);
    expect(catchUpBoundaryForTest(daily9(), new Date(missed + AUTO_TASK_CATCH_UP_WINDOW_MS + 1))).toBeNull();
  });

  it('does not resurrect an occurrence covered by a run, creation, or unversioned edit', () => {
    const wokeAt = new Date(2026, 4, 22, 10, 0, 0);
    const afterBoundary = new Date(2026, 4, 22, 9, 30, 0).toISOString();
    expect(catchUpBoundaryForTest(daily9(), wokeAt)).not.toBeNull();
    expect(catchUpBoundaryForTest(daily9({ last_run_at: new Date(2026, 4, 22, 9, 0, 5).toISOString() }), wokeAt))
      .toBeNull();
    expect(catchUpBoundaryForTest(daily9({ last_run_at: undefined, created_at: afterBoundary }), wokeAt))
      .toBeNull();
    // A schedule edit or re-enable after 09:00 never scheduled that occurrence.
    expect(catchUpBoundaryForTest(daily9({ updated_at: afterBoundary }), wokeAt)).toBeNull();
    // A client unaware of the marker may preserve it when changing the schedule.
    expect(catchUpBoundaryForTest(daily9({
      updated_at: afterBoundary, definition_updated_at: afterBoundary,
      catch_up_since: { at: new Date(2026, 4, 22, 7).toISOString(), definition_at: new Date(2026, 4, 22, 8).toISOString() },
    }), wokeAt)).toBeNull();
  });

  it('respects end conditions, the enabled switch, and device ownership', () => {
    const wokeAt = new Date(2026, 4, 22, 10, 0, 0);
    expect(catchUpBoundaryForTest(
      daily9({ end_condition: { type: 'count', max_runs: 3 }, scheduled_run_count: 3 }),
      wokeAt,
    )).toBeNull();
    expect(catchUpBoundaryForTest(daily9({ enabled: false }), wokeAt)).toBeNull();
    expect(catchUpBoundaryForTest(daily9({ device_id: 'another-installation' }), wokeAt)).toBeNull();
    // The last allowed day's occurrence still runs late the next morning.
    expect(catchUpBoundaryForTest(
      makeTask({ type: 'daily', hour: 23, minute: 0 }, {
        last_run_at: new Date(2026, 4, 21, 23, 0, 0).toISOString(),
        end_condition: { type: 'date', date: '2026-05-22' },
      }),
      new Date(2026, 4, 23, 7, 0, 0),
    )?.getTime()).toBe(new Date(2026, 4, 22, 23, 0, 0).getTime());
  });

  it('runs a missed one-time task once and only if it was scheduled ahead of time', () => {
    const at = new Date(2026, 4, 22, 9, 0, 0);
    const oneTime = (overrides: Partial<AutoTask> = {}) => makeTask(
      { type: 'one_time', at: at.toISOString() },
      { created_at: new Date(2026, 4, 22, 8, 0, 0).toISOString(), ...overrides },
    );
    const wokeAt = new Date(2026, 4, 22, 10, 0, 0);
    expect(catchUpBoundaryForTest(oneTime(), wokeAt)?.getTime()).toBe(at.getTime());
    expect(catchUpBoundaryForTest(oneTime({ last_run_at: at.toISOString() }), wokeAt)).toBeNull();
    expect(catchUpBoundaryForTest(
      oneTime({ created_at: new Date(2026, 4, 22, 9, 30, 0).toISOString() }),
      wokeAt,
    )).toBeNull();
    expect(catchUpBoundaryForTest(oneTime(), new Date(at.getTime() + AUTO_TASK_CATCH_UP_WINDOW_MS + 1)))
      .toBeNull();
  });
});

describe('isDue: weekly', () => {
  const sched: Schedule = { type: 'weekly', weekday: 5, hour: 18, minute: 15 }; // Friday 18:15

  it('does not fire on a non-matching weekday', () => {
    const task = makeTask(sched);
    const monday = new Date(2026, 4, 18, 18, 15, 0); // 2026-05-18 was a Monday
    expect(isDue(task, monday, null)).toBe(false);
  });

  it('fires on the matching weekday past the boundary', () => {
    const task = makeTask(sched);
    const friday = new Date(2026, 4, 22, 18, 15, 0); // 2026-05-22 is a Friday
    expect(friday.getDay()).toBe(5);
    expect(isDue(task, friday, null)).toBe(true);
  });

  it('does not fire on the matching weekday before the boundary', () => {
    const task = makeTask(sched);
    const fridayMorning = new Date(2026, 4, 22, 9, 0, 0);
    expect(isDue(task, fridayMorning, null)).toBe(false);
  });
});

describe('isDue: monthly', () => {
  it('fires on the specified day of month past the boundary', () => {
    const task = makeTask({ type: 'monthly', day: 15, hour: 12, minute: 0 });
    const now = new Date(2026, 4, 15, 12, 0, 0);
    expect(isDue(task, now, null)).toBe(true);
  });

  it('does not fire on the wrong day of month', () => {
    const task = makeTask({ type: 'monthly', day: 15, hour: 12, minute: 0 });
    const now = new Date(2026, 4, 14, 12, 0, 0);
    expect(isDue(task, now, null)).toBe(false);
  });

  it('day=31 falls back to last day of shorter months', () => {
    const task = makeTask({ type: 'monthly', day: 31, hour: 9, minute: 0 });
    // April 2026 has 30 days. Last day is the 30th.
    const apr30 = new Date(2026, 3, 30, 9, 0, 0);
    expect(isDue(task, apr30, null)).toBe(true);
    // April 29 should NOT fire.
    const apr29 = new Date(2026, 3, 29, 9, 0, 0);
    expect(isDue(task, apr29, null)).toBe(false);
  });

  it('day=31 fires on the 31st of months that have one', () => {
    const task = makeTask({ type: 'monthly', day: 31, hour: 9, minute: 0 });
    const may31 = new Date(2026, 4, 31, 9, 0, 0);
    expect(isDue(task, may31, null)).toBe(true);
  });

  it('day=31 falls back to Feb 28 (non-leap year)', () => {
    const task = makeTask({ type: 'monthly', day: 31, hour: 9, minute: 0 });
    // 2026 is not a leap year → Feb has 28 days.
    const feb28 = new Date(2026, 1, 28, 9, 0, 0);
    expect(isDue(task, feb28, null)).toBe(true);
  });

  it('does not re-fire after firing past the boundary on the same day', () => {
    const task = makeTask({ type: 'monthly', day: 15, hour: 12, minute: 0 });
    const now = new Date(2026, 4, 15, 12, 30, 0);
    const lastRun = new Date(2026, 4, 15, 12, 0, 30);
    expect(isDue(task, now, lastRun)).toBe(false);
  });
});

describe('fire-boundary claim retention', () => {
  const claimsRoot = () => path.join(userLocalRoot(TEST_UID), 'auto_task_claims');

  function writeClaim(taskId: string, boundaryMs: number) {
    const dir = path.join(claimsRoot(), taskId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${boundaryMs}.json`), '{}', 'utf8');
  }

  it('deleteTask removes the task\'s local claim directory with it', async () => {
    const created = await createTask(TEST_UID, {
      id: 'at_77777771',
      content: 'x',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    writeClaim('at_77777771', Date.now());
    expect(fs.existsSync(path.join(claimsRoot(), 'at_77777771'))).toBe(true);

    const res = await deleteTask(TEST_UID, 'at_77777771');
    expect(res.ok).toBe(true);
    // Without this, a deleted task orphaned its claim files forever.
    expect(fs.existsSync(path.join(claimsRoot(), 'at_77777771'))).toBe(false);
  });

  it('prunes claims older than the retention window and keeps recent ones', () => {
    const now = Date.now();
    const old = now - 8 * 24 * 60 * 60 * 1000;   // > 7d: dead — boundary can never recur
    const recent = now - 60 * 60 * 1000;         // same-day: still guards double-fire
    writeClaim('at_88888881', old);
    writeClaim('at_88888881', recent);
    writeClaim('at_88888882', old);            // all-old dir → removed entirely

    pruneFireBoundaryClaimsForTest(TEST_UID);

    const dir1 = path.join(claimsRoot(), 'at_88888881');
    expect(fs.readdirSync(dir1)).toEqual([`${recent}.json`]);
    expect(fs.existsSync(path.join(claimsRoot(), 'at_88888882'))).toBe(false);
  });
});


describe('automation › failed enable recovery', () => {
  it('keeps a failed enable disabled and unarmed, then preserves concurrent edits on retry', async () => {
    const created = await createTask(TEST_UID, {
      title: 'Release reminder', content: 'Check release', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    if (!created.ok) throw new Error('automation fixture failed');
    const id = created.task.id;
    const file = autoTaskConfigFile(TEST_UID, id);
    const before = fs.readFileSync(file, 'utf8');
    const rename = nativeFs.promises.rename.bind(nativeFs.promises);
    const fault = Object.assign(new Error('injected disk full'), { code: 'ENOSPC' });
    const spy = vi.spyOn(nativeFs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === file) throw fault;
      await rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await expect(updateTask(TEST_UID, id, { enabled: true })).rejects.toThrow(fault);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect((await getTask(TEST_UID, id))?.enabled).toBe(false);
      expect(armedDueAtForTest(id)).toBeNull();
      expect(autoRuntime.send).not.toHaveBeenCalled();
      expect(fs.readdirSync(path.dirname(file))).toEqual(['config.json']);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    const results = await Promise.all([
      updateTask(TEST_UID, id, { content: 'Check release and owner' }),
      updateTask(TEST_UID, id, { enabled: true }),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(await getTask(TEST_UID, id)).toMatchObject({ enabled: true, content: 'Check release and owner' });
    expect(armedDueAtForTest(id)).not.toBeNull();
    expect(autoRuntime.send).not.toHaveBeenCalled();
    stopScheduler();
    await rescheduleAllForTest(TEST_UID);
    expect(armedDueAtForTest(id)).not.toBeNull();
    expect(await listTasks(TEST_UID)).toHaveLength(1);
  });
});

describe('automation › daylight-saving calendar boundaries', () => {
  const priorTimezone = process.env.TZ;
  const priorLocalTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  beforeEach(() => { process.env.TZ = 'America/New_York'; });
  afterEach(() => restoreTestTimezone(priorTimezone, priorLocalTimezone));

  it.each([
    ['spring', '2026-03-07T14:00:00Z', '2026-03-08T13:00:00.000Z', 23],
    ['fall', '2026-10-31T13:00:00Z', '2026-11-01T14:00:00.000Z', 25],
  ])('keeps daily 09:00 local across the %s transition', (_season, previous, expected, hours) => {
    const now = new Date(previous);
    expect(now.getHours()).toBe(9);
    const task = makeTask({ type: 'daily', hour: 9, minute: 0 }, { last_run_at: previous });
    const next = nextDueAtForTest(task, now)!;
    expect(next.toISOString()).toBe(expected);
    expect(next.getHours()).toBe(9);
    expect(next.getTime() - now.getTime()).toBe(Number(hours) * 60 * 60 * 1000);
  });

  it('fires the missing daily 02:30 at 03:30, then re-arms at 02:30 even after restoration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-08T06:30:00Z'));
    const taskId = 'at_18181820';
    const transitionRun = Date.parse('2026-03-08T07:30:00Z');
    const nextDayRun = Date.parse('2026-03-09T06:30:00Z');
    expect((await createTask(TEST_UID, {
      id: taskId,
      content: 'Daily briefing',
      schedule: { type: 'daily', hour: 2, minute: 30 },
    })).ok).toBe(true);
    expect(armedDueAtForTest(taskId)).toBe(transitionRun);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 1);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitForSchedulerOutcome(() => (armedDueAtForTest(taskId) ?? 0) > transitionRun, 'next daily timer');
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe('2026-03-08T07:30:00.000Z');
    expect.soft(armedDueAtForTest(taskId)).toBe(nextDayRun);

    stopScheduler();
    await rescheduleAllForTest(TEST_UID);
    expect(armedDueAtForTest(taskId)).toBe(nextDayRun);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { weekday: 0, expected: '2026-03-15T06:30:00.000Z' },
    { weekday: 1, expected: '2026-03-09T06:30:00.000Z' },
  ])('schedules the next weekly 02:30 on weekday $weekday from a spring-forward Sunday', ({ weekday, expected }) => {
    const now = new Date('2026-03-08T07:30:00Z');
    const task = makeTask({ type: 'weekly', weekday, hour: 2, minute: 30 }, {
      last_run_at: weekday === 0 ? now.toISOString() : '2026-03-02T07:30:00.000Z',
    });
    expect.soft(nextDueAtForTest(task, now)?.toISOString()).toBe(expected);
    expect(nextDueAfterRestoreForTest(task, now)?.toISOString()).toBe(expected);
  });

  it('schedules the monthly 02:30 on the 15th even if the first of that month skips 02:30', () => {
    process.env.TZ = 'Australia/Sydney';
    const now = new Date('2023-09-14T16:30:00Z');
    const task = makeTask({ type: 'monthly', day: 15, hour: 2, minute: 30 }, { last_run_at: now.toISOString() });
    const expected = '2023-10-14T15:30:00.000Z';
    expect.soft(nextDueAtForTest(task, now)?.toISOString()).toBe(expected);
    expect(nextDueAfterRestoreForTest(task, now)?.toISOString()).toBe(expected);
  });

  it('does not execute the repeated 01:30 twice after a fall-back or restoration', () => {
    const task = makeTask({ type: 'daily', hour: 1, minute: 30 }, {
      last_run_at: '2026-11-01T05:30:00.000Z',
    });
    const repeated = new Date('2026-11-01T06:30:00Z');
    expect(repeated.getHours()).toBe(1);
    expect(isDue(task, repeated, new Date(task.last_run_at!))).toBe(false);
    expect(nextDueAtForTest(task, repeated)?.toISOString()).toBe('2026-11-02T06:30:00.000Z');
    expect(nextDueAfterRestoreForTest(task, repeated)?.toISOString()).toBe('2026-11-02T06:30:00.000Z');
  });
});

describe('automation › recovery discovery sequences', () => {
  it.each(['success', 'failure'] as const)('preserves the claimed occurrence across restoration before a late %s', async outcome => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30));
    const taskId = 'at_18181818';
    expect((await createTask(TEST_UID, { id: taskId, content: 'Recovery discovery',
      schedule: { type: 'daily', hour: 9, minute: 0 } })).ok).toBe(true);
    stopScheduler();
    let complete!: (value: {ok: boolean; error?: string; admission_rejected?: boolean}) => void;
    autoRuntime.send.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    try {
      vi.setSystemTime(new Date(2026, 4, 22, 9, 0));
      const firing = _onTimerFireForTest(TEST_UID, taskId);
      await waitForSchedulerOutcome(() => !!complete, 'pending admitted send');
      const persisted = fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId));
      expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(new Date(2026, 4, 22, 9, 0).toISOString());
      expect(events).toEqual([]);
      stopScheduler();
      await rescheduleAllForTest(TEST_UID);
      expect(armedDueAtForTest(taskId)).toBe(new Date(2026, 4, 23, 9, 0).getTime());
      expect(autoRuntime.send).toHaveBeenCalledTimes(1);
      complete(outcome === 'success' ? {ok:true} : {ok:false,error:'injected late refusal',admission_rejected:true});
      await firing;
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe(outcome === 'success' ? 'conv_created' : 'fire_failed');
      expect(autoRuntime.deleteConversation).toHaveBeenCalledTimes(outcome === 'success' ? 0 : 1);
      // Only an admitted run adds run facts; the claimed occurrence and the
      // rest of the record survive restoration either way.
      const withoutRunFacts = (buffer: Buffer) => {
        const { run_count, last_run, previous_run, conversation_id, ...rest } = JSON.parse(buffer.toString('utf8'));
        return rest;
      };
      expect(withoutRunFacts(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId)))).toEqual(withoutRunFacts(persisted));
      expect((await getTask(TEST_UID, taskId))?.run_count).toBe(outcome === 'success' ? 1 : undefined);
      stopScheduler();
      await rescheduleAllForTest(TEST_UID);
      await _onTimerFireForTest(TEST_UID, taskId);
      expect(autoRuntime.send).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(2026, 4, 23, 9, 0));
      await _onTimerFireForTest(TEST_UID, taskId);
      expect(autoRuntime.send).toHaveBeenCalledTimes(2);
      expect(events).toHaveLength(2);
      expect(events[1].type).toBe('conv_created');
      expect((await getTask(TEST_UID, taskId))?.last_run_at).toBe(new Date(2026, 4, 23, 9, 0).toISOString());
    } finally { unsubscribe(); }
  });

  it.each([false, true])('retries a failed migration from the latest source and rejects obsolete scoped mutations (rollback failure: %s)', async rollbackFails => {
    const taskId='at_18181819', projectId='p_daily_recovery';
    writeProject(TEST_UID, projectId);
    expect((await createTask(TEST_UID, {id:taskId,project_id:projectId,content:'Original briefing',enabled:false,
      schedule:{type:'daily',hour:18,minute:0},attachments:['source.txt']})).ok).toBe(true);
    await uploadAttachment(TEST_UID,taskId,'source.txt',Buffer.from('revision one'));
    const source=projectAutoTaskConfigFile(TEST_UID,projectId,taskId), target=autoTaskDir(TEST_UID,taskId);
    const targetAttachments=autoTaskAttachmentsDir(TEST_UID,taskId);
    fs.mkdirSync(targetAttachments,{recursive:true});
    fs.writeFileSync(path.join(targetAttachments,'draft.txt'),'unrelated draft');
    const initial=fs.readFileSync(source);
    const rename=nativeFs.promises.rename.bind(nativeFs.promises);
    const fault=Object.assign(new Error('injected activation failure'),{code:'ENOSPC'});
    const spy=vi.spyOn(nativeFs.promises,'rename').mockImplementation(async(from,to)=>{
      if(String(to)===target && (rollbackFails || !String(from).endsWith('.previous')))throw fault;
      return rename(from,to);
    });
    syncBuiltinESMExports();
    try {
      await expect(updateTask(TEST_UID,taskId,{project_id:null})).rejects.toThrow(fault);
      expect(fs.readFileSync(source)).toEqual(initial);
      expect(fs.existsSync(autoTaskConfigFile(TEST_UID,taskId))).toBe(false);
      if (rollbackFails) {
        expect(fs.existsSync(target)).toBe(false);
        const backups=fs.readdirSync(path.dirname(target)).filter(name=>name.startsWith(`.${taskId}.install-`)&&name.endsWith('.previous'));
        expect(backups).toHaveLength(1);
        expect(fs.readFileSync(path.join(path.dirname(target),backups[0],'attachments','draft.txt'),'utf8')).toBe('unrelated draft');
      } else expect(fs.readdirSync(targetAttachments)).toEqual(['draft.txt']);
    } finally {spy.mockRestore();syncBuiltinESMExports();}
    expect((await updateTask(TEST_UID,taskId,{content:'Accepted revised briefing'},projectId)).ok).toBe(true);
    await uploadAttachment(TEST_UID,taskId,'source.txt',Buffer.from('revision two'));
    expect((await updateTask(TEST_UID,taskId,{project_id:null})).ok).toBe(true);
    const durable=fs.readFileSync(autoTaskConfigFile(TEST_UID,taskId));
    expect(await setTaskEnabled(TEST_UID,taskId,true,projectId)).toEqual({ok:false,error:'not_found'});
    expect(await deleteTask(TEST_UID,taskId,projectId)).toEqual({ok:false});
    expect(fs.readFileSync(autoTaskConfigFile(TEST_UID,taskId))).toEqual(durable);
    stopScheduler();await rescheduleAllForTest(TEST_UID);
    expect(await listTasks(TEST_UID)).toMatchObject([{id:taskId,content:'Accepted revised briefing',enabled:false}]);
    expect(await listTasks(TEST_UID)).toHaveLength(1);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(targetAttachments,'source.txt'),'utf8')).toBe('revision two');
    expect(fs.readFileSync(path.join(targetAttachments,'draft.txt'),'utf8')).toBe('unrelated draft');
    expect(fs.readdirSync(path.dirname(target)).filter(name=>name.includes('.install-')||name.includes('.old-'))).toEqual([]);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(armedDueAtForTest(taskId)).toBeNull();
  });

  it('preserves the original task and destination draft when migration commit and rollback deletion fail', async () => {
    const taskId='at_19191919', projectId='p_rollback_cleanup';
    writeProject(TEST_UID,projectId);
    expect((await createTask(TEST_UID,{id:taskId,project_id:projectId,content:'Keep this schedule',enabled:false,
      schedule:{type:'daily',hour:18,minute:0},attachments:['source.txt']})).ok).toBe(true);
    await uploadAttachment(TEST_UID,taskId,'source.txt',Buffer.from('source attachment'));
    const source=path.dirname(projectAutoTaskConfigFile(TEST_UID,projectId,taskId));
    const target=autoTaskDir(TEST_UID,taskId), attachments=autoTaskAttachmentsDir(TEST_UID,taskId);
    fs.mkdirSync(attachments,{recursive:true});fs.writeFileSync(path.join(attachments,'draft.txt'),'only draft');
    const rename=nativeFs.renameSync.bind(nativeFs),rm=nativeFs.promises.rm.bind(nativeFs.promises);
    const renameSpy=vi.spyOn(nativeFs,'renameSync').mockImplementation((from,to)=>{
      if(String(from)===source)throw new Error('source retirement denied');
      return rename(from,to);
    });
    const rmSpy=vi.spyOn(nativeFs.promises,'rm').mockImplementation(async(file,options)=>{
      if(String(file)===target)throw new Error('rollback cleanup denied');
      return rm(file,options);
    });
    syncBuiltinESMExports();
    try {await expect(updateTask(TEST_UID,taskId,{project_id:null})).rejects.toThrow('source retirement denied');}
    finally {renameSpy.mockRestore();rmSpy.mockRestore();syncBuiltinESMExports();}
    expect(await getTask(TEST_UID,taskId)).toMatchObject({project_id:projectId,enabled:false});
    expect(fs.existsSync(autoTaskConfigFile(TEST_UID,taskId))).toBe(false);
    expect(fs.readFileSync(path.join(attachments,'draft.txt'),'utf8')).toBe('only draft');
    expect((await updateTask(TEST_UID,taskId,{project_id:null})).ok).toBe(true);
    stopScheduler();await rescheduleAllForTest(TEST_UID);
    expect(await listTasks(TEST_UID)).toMatchObject([{id:taskId,enabled:false}]);
    expect(await listTasks(TEST_UID)).toHaveLength(1);
    expect(fs.readFileSync(path.join(attachments,'draft.txt'),'utf8')).toBe('only draft');
    expect(fs.readFileSync(path.join(attachments,'source.txt'),'utf8')).toBe('source attachment');
    expect(fs.existsSync(source)).toBe(false);expect(autoRuntime.send).not.toHaveBeenCalled();
  });
});


describe('exit protection reads the automation owner before scheduler startup', () => {
  it('uses enabled/device configuration even for distant dates and rejects malformed configs as unknown', async () => {
    const created = await createTask(TEST_UID, { id: 'at_deadbeef', content: 'future check', enabled: true, schedule: { type: 'one_time', at: '2099-12-01T09:00:00.000Z' } });
    expect(created.ok).toBe(true);
    expect(await hasEnabledLocalAutomations(TEST_UID)).toBe(true);
    await setTaskEnabled(TEST_UID, 'at_deadbeef', false);
    expect(await hasEnabledLocalAutomations(TEST_UID)).toBe(false);
    const file = autoTaskConfigFile(TEST_UID, 'at_deadbeef');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...stored, enabled: true, device_id: 'another-device' }));
    expect(await hasEnabledLocalAutomations(TEST_UID)).toBe(false);
    fs.writeFileSync(file, '{bad');
    await expect(hasEnabledLocalAutomations(TEST_UID)).rejects.toThrow();
  });
});

describe('calendar multi-selection journeys', () => {
  it('persists non-contiguous weekly/monthly choices and legacy single selections without conversion', async () => {
    for (const schedule of [
      { type: 'weekly', weekdays: [1, 3], hour: 9, minute: 0 },
      { type: 'weekly', weekday: 'workdays', hour: 9, minute: 0 },
      { type: 'monthly', days: [1, 8, 19], hour: 9, minute: 0 },
      { type: 'monthly', days: [15], hour: 9, minute: 0 },
      { type: 'weekly', weekday: 2, hour: 9, minute: 0 },
    ]) {
      const created = await createTask(TEST_UID, { content: 'Calendar selection', schedule: schedule as Schedule });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error('Calendar fixture rejected');
      expect((await getTask(TEST_UID, created.task.id))?.schedule).toEqual(schedule);
      await updateTask(TEST_UID, created.task.id, { title: 'Edited title' });
      expect((await getTask(TEST_UID, created.task.id))?.schedule).toEqual(schedule);
    }
  });

  it.each([
    { type: 'weekly', weekdays: [] }, { type: 'weekly', weekdays: [1, 7] },
    { type: 'weekly', weekdays: [1, 1] }, { type: 'weekly', weekday: 1, weekdays: [3] },
    { type: 'monthly', days: [] }, { type: 'monthly', days: [0, 8] },
    { type: 'monthly', days: [1, 32] }, { type: 'monthly', days: ['8'] },
    { type: 'monthly', day: 1, days: [8] },
  ])('rejects ambiguous or invalid selection %j before writing', async selection => {
    expect(await createTask(TEST_UID, { content: 'Must not save', schedule: { ...selection, hour: 9, minute: 0 } as Schedule }))
      .toEqual({ ok: false, error: 'invalid_schedule' });
    expect(await listTasks(TEST_UID)).toEqual([]);
  });

  it('runs Monday/Wednesday only and advances through a week rollover', () => {
    const task = makeTask({ type: 'weekly', weekdays: [3, 1], hour: 9, minute: 0 } as Schedule);
    const monday = new Date(2026, 10, 2, 9);
    expect(isDue(task, monday, null)).toBe(true);
    expect(isDue(task, new Date(2026, 10, 3, 9), monday)).toBe(false);
    task.last_run_at = monday.toISOString();
    expect(nextDueAtForTest(task, monday)?.getTime()).toBe(new Date(2026, 10, 4, 9).getTime());
    task.last_run_at = new Date(2026, 10, 4, 9).toISOString();
    expect(nextDueAtForTest(task, new Date(2026, 10, 5, 10))?.getTime()).toBe(new Date(2026, 10, 9, 9).getTime());
  });

  it('treats workdays as Monday through Friday and skips the weekend', () => {
    const task = makeTask({ type: 'weekly', weekday: 'workdays', hour: 9, minute: 0 } as Schedule);
    expect(isDue(task, new Date(2026, 10, 6, 9), null)).toBe(true);
    expect(isDue(task, new Date(2026, 10, 7, 9), null)).toBe(false);
    expect(isDue(task, new Date(2026, 10, 8, 9), null)).toBe(false);
    task.last_run_at = new Date(2026, 10, 6, 9).toISOString();
    expect(nextDueAtForTest(task, new Date(2026, 10, 6, 10))?.getTime()).toBe(new Date(2026, 10, 9, 9).getTime());
  });

  it('preserves non-contiguous monthly days, clamps short months once and finds the latest missed date', () => {
    const task = makeTask({ type: 'monthly', days: [1, 8, 19], hour: 9, minute: 0 } as Schedule);
    const first = new Date(2026, 10, 1, 9);
    task.last_run_at = first.toISOString();
    expect(nextDueAtForTest(task, first)?.getTime()).toBe(new Date(2026, 10, 8, 9).getTime());
    expect(isDue(task, new Date(2026, 10, 9, 9), first)).toBe(false);
    expect(catchUpBoundaryForTest(task, new Date(2026, 10, 19, 10))?.getTime()).toBe(new Date(2026, 10, 19, 9).getTime());
    const clamped = makeTask({ type: 'monthly', days: [29, 30, 31], hour: 9, minute: 0 } as Schedule);
    const febEnd = new Date(2027, 1, 28, 9);
    expect(isDue(clamped, febEnd, null)).toBe(true);
    expect(isDue(clamped, new Date(2027, 1, 28, 10), febEnd)).toBe(false);
    clamped.last_run_at = febEnd.toISOString();
    expect(nextDueAtForTest(clamped, febEnd)?.getTime()).toBe(new Date(2027, 2, 29, 9).getTime());
    const leap = new Date(2028, 1, 29, 9);
    expect(isDue(clamped, leap, febEnd)).toBe(true);
  });

  it('dispatches coincident month-end selections once and consumes one scheduled run', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 1, 28, 8, 59));
    const created = await createTask(TEST_UID, { content: 'Month-end report',
      schedule: { type: 'monthly', days: [29, 30, 31], hour: 9, minute: 0 } as Schedule,
      end_condition: { type: 'count', max_runs: 2 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('Month-end fixture rejected');
    stopScheduler();
    vi.setSystemTime(new Date(2027, 1, 28, 9));
    await _onTimerFireForTest(TEST_UID, created.task.id);
    await _onTimerFireForTest(TEST_UID, created.task.id);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect((await getTask(TEST_UID, created.task.id))?.scheduled_run_count).toBe(1);
    expect(armedDueAtForTest(created.task.id)).toBe(new Date(2027, 2, 29, 9).getTime());
  });

  it('recomputes an armed calendar boundary after the device timezone changes while awake', async () => {
    const previous = process.env.TZ;
    const previousLocalTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    try {
      process.env.TZ = 'Asia/Shanghai';
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 10, 4, 8));
      activateUser(TEST_UID);
      const created = await createTask(TEST_UID, { content: 'Local morning report', schedule: { type: 'daily', hour: 9, minute: 0 } });
      if (!created.ok) throw new Error('Clock fixture rejected');
      startScheduler();
      await waitForSchedulerOutcome(() => armedDueAtForTest(created.task.id) === new Date(2026, 10, 4, 9).getTime(), 'initial local boundary');
      process.env.TZ = 'Asia/Bangkok';
      await vi.advanceTimersByTimeAsync(31_000);
      const target = new Date(2026, 10, 4, 9).getTime();
      await waitForSchedulerOutcome(() => armedDueAtForTest(created.task.id) === target, 'new device timezone boundary');
      expect(autoRuntime.send).not.toHaveBeenCalled();
    } finally {
      stopScheduler();
      restoreTestTimezone(previous, previousLocalTimezone);
    }
  });
});

describe('multi-selection recovery and clock changes', () => {
  it('preserves an armed occurrence through reordered selections and live sync, then advances once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 2, 8));
    const created = await createTask(TEST_UID, { content: 'Two weekly dates',
      schedule: { type: 'weekly', weekdays: [1, 3], hour: 9, minute: 0 },
    });
    if (!created.ok) throw new Error('Weekly fixture rejected');
    const due = new Date(2026, 10, 2, 9);
    vi.setSystemTime(due);
    await updateTask(TEST_UID, created.task.id, { schedule: { type: 'weekly', weekdays: [3, 1], hour: 9, minute: 0 } });
    await rescheduleAllAfterSyncForTest(TEST_UID);
    expect(armedDueAtForTest(created.task.id)).toBe(due.getTime());
    await _onTimerFireForTest(TEST_UID, created.task.id);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect(armedDueAtForTest(created.task.id)).toBe(new Date(2026, 10, 4, 9).getTime());
  });

  it('keeps date/count cutoffs and restore no-backfill for multi-selection schedules', () => {
    const task = makeTask({ type: 'weekly', weekdays: [1, 3], hour: 9, minute: 0 }, {
      last_run_at: new Date(2026, 10, 2, 9).toISOString(), end_condition: { type: 'date', date: '2026-11-03' },
    });
    expect(nextDueAtForTest(task, new Date(2026, 10, 2, 10))).toBeNull();
    task.end_condition = { type: 'count', max_runs: 1 };task.scheduled_run_count = 1;
    expect(isDue(task, new Date(2026, 10, 4, 9), new Date(task.last_run_at!))).toBe(false);
    delete task.end_condition;
    expect(nextDueAfterRestoreForTest(task, new Date(2026, 10, 4, 10))?.getTime()).toBe(new Date(2026, 10, 9, 9).getTime());
  });

  it('catches up only the latest selected day after waking and keeps the remaining schedule', async () => {
    vi.useFakeTimers();vi.setSystemTime(new Date(2026, 10, 1, 8));activateUser(TEST_UID);
    const created = await createTask(TEST_UID, { content: 'Selected monthly days',
      schedule: { type: 'monthly', days: [1, 8, 19], hour: 9, minute: 0 },
    });
    if (!created.ok) throw new Error('Monthly fixture rejected');
    suspendSchedulerForTest();vi.setSystemTime(new Date(2026, 10, 19, 10));
    await resumeSchedulerForTest(TEST_UID);
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1, 'one latest selected-day catch-up');
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    await waitForSchedulerOutcome(() => armedDueAtForTest(created.task.id) === new Date(2026, 11, 1, 9).getTime(), 'next selected month');
  });

  it('does not re-arm after shutdown while an admission-failure read is pending', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 2, 8));
    activateUser(TEST_UID);
    const created = await createTask(TEST_UID, { content: 'Stop during failure recovery', schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!created.ok) throw new Error('Scheduler failure fixture rejected');
    startScheduler();
    await rescheduleAllForTest(TEST_UID);
    vi.setSystemTime(new Date(2026, 10, 2, 9));
    const events: any[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    let release!: () => void;
    let paused = false;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const readJson = storage.readJson;
    const spy = vi.spyOn(storage, 'readJson').mockImplementation(async (...args) => {
      const value = await readJson(...args);
      if (!paused && args[0] === autoTaskConfigFile(TEST_UID, created.task.id)
        && events.some(event => event.type === 'fire_failed')) {
        paused = true;
        await pending;
      }
      return value;
    });
    _setMarkRanFailureForTest(new Error('injected admission failure'));
    const firing = _onTimerFireForTest(TEST_UID, created.task.id);
    try {
      await waitForSchedulerOutcome(() => paused, 'the failure recovery read to pause');
      stopScheduler();
      release();
      await firing;
      expect(armedDueAtForTest(created.task.id)).toBeNull();
      expect(autoRuntime.send).not.toHaveBeenCalled();
      expect(events).toEqual([expect.objectContaining({ type: 'fire_failed', task_id: created.task.id, error_code: 'mark_ran_failed' })]);
      expect((await getTask(TEST_UID, created.task.id))?.last_run_at).toBeUndefined();
    } finally {
      release();
      await firing;
      spy.mockRestore();
      _setMarkRanFailureForTest(null);
      unsubscribe();
    }
  });

  it('does not re-arm a stopped scheduler after an admitted dispatch finishes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 2, 8));
    activateUser(TEST_UID);
    const created = await createTask(TEST_UID, { content: 'Stop during dispatch', schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!created.ok) throw new Error('Scheduler stop fixture rejected');
    startScheduler();
    await rescheduleAllForTest(TEST_UID);
    vi.setSystemTime(new Date(2026, 10, 2, 9));
    let release!: () => void;
    let admitted = false;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const send = autoRuntime.send.getMockImplementation()!;
    autoRuntime.send.mockImplementationOnce(async input => {
      const result = await send(input);
      admitted = true;
      await pending;
      return result;
    });
    const firing = _onTimerFireForTest(TEST_UID, created.task.id);
    try {
      await waitForSchedulerOutcome(() => admitted, 'the admitted dispatch to pause');
      stopScheduler();
      expect(armedDueAtForTest(created.task.id)).toBeNull();
      release();
      await firing;
      expect(armedDueAtForTest(created.task.id)).toBeNull();
      expect(autoRuntime.send).toHaveBeenCalledTimes(1);
      expect((await getTask(TEST_UID, created.task.id))?.last_run_at).toBe(new Date(2026, 10, 2, 9).toISOString());
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await firing;
    }
  });

  it('detects a forward wall-clock correction, catches up once and stops monitoring on shutdown', async () => {
    vi.useFakeTimers();vi.setSystemTime(new Date(2026, 10, 2, 8));activateUser(TEST_UID);
    const created = await createTask(TEST_UID, { content: 'Clock correction', schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!created.ok) throw new Error('Clock fixture rejected');
    startScheduler();
    await rescheduleAllForTest(TEST_UID);
    vi.setSystemTime(new Date(2026, 10, 2, 10));
    await vi.advanceTimersByTimeAsync(30_000);
    await waitForSchedulerOutcome(() => armedDueAtForTest(created.task.id) === Date.now() + AUTO_TASK_CATCH_UP_DELAY_MS, 'clock-change catch-up timer');
    await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
    await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length === 1, 'clock-change run');
    stopScheduler();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(armedDueAtForTest(created.task.id)).toBeNull();
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
  });
});

describe('automation search projection freshness', () => {
  it('returns current scoped content after edits and drops a deleted automation', async () => {
    const created = await createTask(TEST_UID, { title: 'Original', content: 'Read-only search content', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!created.ok) throw new Error('Projection fixture rejected');
    expect(await listTaskSearchRows(TEST_UID)).toEqual([{ id: created.task.id, title: 'Original',
      content: 'Read-only search content', enabled: false, project_id: undefined }]);
    await updateTask(TEST_UID, created.task.id, { title: 'Revised' });
    expect((await listTaskSearchRows(TEST_UID))[0].title).toBe('Revised');
    await deleteTask(TEST_UID, created.task.id);
    expect(await listTaskSearchRows(TEST_UID)).toEqual([]);
  });
});

it('ends the host in-progress marker when its run finishes after the automation was deleted', async () => {
  const taskId = 'at_93939393', cid = 'cid-deleted-automation-terminal', runId = 'run-deleted-automation-terminal';
  autoRuntime.createConversation.mockImplementationOnce(createsConversation(cid));
  const created = await createTask(TEST_UID, { id: taskId, content: 'Finish this admitted run', enabled: false,
    schedule: { type: 'daily', hour: 9, minute: 0 },
  });
  expect(created.ok).toBe(true);
  admitsInto(runId);
  expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid });
  expect(activeRunTaskId(TEST_UID, cid)).toBe(taskId);
  expect((await deleteTask(TEST_UID, taskId)).ok).toBe(true);
  for (const listener of [...autoRuntime.terminalListeners]) listener({
    run_id: runId, user_id: TEST_UID, conversation_id: cid, status: 'completed', finished_at_ms: Date.now(),
  });
  await vi.waitFor(() => expect(activeRunTaskId(TEST_UID, cid)).toBe(''), { timeout: 2000 });
  expect(autoRuntime.terminalListeners.size).toBe(0);
  expect(await getTask(TEST_UID, taskId)).toBeNull();
  expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
});

it('keeps the newer in-progress run when the same task receives an earlier run terminal', async () => {
  const taskId = 'at_94949494', cid = 'cid-late-same-task-terminal';
  autoRuntime.createConversation.mockImplementationOnce(createsConversation(cid));
  expect((await createTask(TEST_UID, { id: taskId, content: 'Keep the admitted run', enabled: false,
    schedule: { type: 'daily', hour: 9, minute: 0 },
  })).ok).toBe(true);
  admitsInto('run_old_identity');
  expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid });
  const first = (await getTask(TEST_UID, taskId))!.last_run!;
  await realDelay(2);
  admitsInto('run_new_identity');
  expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid });
  const latest = (await getTask(TEST_UID, taskId))!.last_run!;
  expect(latest.started_at).not.toBe(first.started_at);
  for (const listener of [...autoRuntime.terminalListeners]) listener({
    run_id: 'run_old_identity', user_id: TEST_UID, conversation_id: cid, status: 'failed', finished_at_ms: Date.now(),
  });
  await realDelay(10);
  expect(activeRunTaskId(TEST_UID, cid)).toBe(taskId);
  expect((await getTask(TEST_UID, taskId))?.last_run).toEqual(latest);
  for (const listener of [...autoRuntime.terminalListeners]) listener({
    run_id: 'run_new_identity', user_id: TEST_UID, conversation_id: cid, status: 'completed', finished_at_ms: Date.now(),
  });
  await vi.waitFor(() => expect(activeRunTaskId(TEST_UID, cid)).toBe(''));
  expect(autoRuntime.terminalListeners.size).toBe(0);
});

it('ends actual run ownership when terminal persistence fails while preserving the last durable record and diagnostics', async () => {
  const taskId = 'at_95959595', cid = 'cid-terminal-disk-failure', runId = 'run-terminal-disk-failure';
  autoRuntime.createConversation.mockImplementationOnce(createsConversation(cid));
  expect((await createTask(TEST_UID, { id: taskId, content: 'Keep durable evidence', enabled: false,
    schedule: { type: 'daily', hour: 9, minute: 0 },
  })).ok).toBe(true);
  admitsInto(runId);
  expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid });
  const bytes = fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId));
  const actual = storage.writeJson;
  const failedWrite = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value) => {
    if (file === autoTaskConfigFile(TEST_UID, taskId) && (value as any).last_run?.status === 'completed') {
      throw Object.assign(new Error('Synthetic terminal persistence failure'), { code: 'EACCES' });
    }
    return actual(file, value);
  });
  try {
    for (const listener of [...autoRuntime.terminalListeners]) listener({
      run_id: runId, user_id: TEST_UID, conversation_id: cid, status: 'completed', finished_at_ms: Date.now(),
    });
    await vi.waitFor(() => expect(automationLogs.records.some(row => String(row[0]).startsWith('run terminal record failed'))).toBe(true));
    expect(activeRunTaskId(TEST_UID, cid)).toBe('');
    expect(fs.readFileSync(autoTaskConfigFile(TEST_UID, taskId))).toEqual(bytes);
    expect(autoRuntime.terminalListeners.size).toBe(0);
  } finally { failedWrite.mockRestore(); }
});

describe('delayed calendar timers', () => {
  const nightly = { type: 'daily', hour: 23, minute: 59 } as const;
  const midnight = new Date(2026, 11, 14, 23, 59);
  const threeMinutes = 3 * 60_000;
  const dailyNext = new Date(2026, 11, 15, 23, 59);

  it.each([
    { name: 'a slightly delayed run on the same day', schedule: { type: 'daily', hour: 22, minute: 59 } as const,
      due: new Date(2026, 11, 14, 22, 59), next: new Date(2026, 11, 15, 22, 59), delay: threeMinutes, dispatch: true },
    { name: 'a daily run after midnight', schedule: nightly, due: midnight, next: dailyNext, delay: threeMinutes, dispatch: true },
    { name: 'a weekly run after its selected day', schedule: { type: 'weekly', weekday: 1, hour: 23, minute: 59 } as const,
      due: midnight, next: new Date(2026, 11, 21, 23, 59), delay: threeMinutes, dispatch: true },
    { name: 'a clamped month-end run in the next month', schedule: { type: 'monthly', day: 31, hour: 23, minute: 59 } as const,
      due: new Date(2027, 1, 28, 23, 59), next: new Date(2027, 2, 31, 23, 59), delay: threeMinutes, dispatch: true },
    { name: 'the last run allowed by its end date', schedule: nightly, due: midnight, next: null, delay: threeMinutes, dispatch: true,
      endCondition: { type: 'date', date: '2026-12-14' } as const },
    { name: 'a run at the catch-up cutoff', schedule: nightly, due: midnight, next: dailyNext,
      delay: AUTO_TASK_CATCH_UP_WINDOW_MS, dispatch: true },
    { name: 'an expired run even before midnight', schedule: { type: 'daily', hour: 9, minute: 0 } as const,
      due: new Date(2026, 11, 14, 9), next: new Date(2026, 11, 15, 9), delay: AUTO_TASK_CATCH_UP_WINDOW_MS + 60_000, dispatch: false },
  ])('applies the original occurrence to $name', async ({ schedule, due, next, endCondition, delay, dispatch }) => {
    vi.useFakeTimers();
    vi.setSystemTime(due.getTime() - 60_000);
    activateUser(TEST_UID);
    const created = await createTask(TEST_UID, { content: 'Prepare the scheduled report', schedule, end_condition: endCondition });
    if (!created.ok) throw new Error('Calendar fixture rejected');
    const id = created.task.id;
    expect(armedDueAtForTest(id)).toBe(due.getTime());

    // Deliver the already-armed timer late, without a startup or wake event.
    const callbackAt = due.getTime() + delay;
    vi.setSystemTime(callbackAt - 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    if (next) await waitForSchedulerOutcome(() => armedDueAtForTest(id) === next.getTime(), 'the next calendar occurrence');
    else await waitForSchedulerOutcome(() => autoRuntime.send.mock.calls.length > 0, 'the final calendar occurrence');

    expect(autoRuntime.send).toHaveBeenCalledTimes(dispatch ? 1 : 0);
    expect((await getTask(TEST_UID, id))?.last_run_at).toBe(dispatch ? new Date(callbackAt).toISOString() : undefined);
    const claim = path.join(userLocalRoot(TEST_UID), 'auto_task_claims', id, `${due.getTime()}.json`);
    expect(fs.existsSync(claim)).toBe(dispatch);
    expect(armedDueAtForTest(id)).toBe(next?.getTime() ?? null);
  });

  it('releases a failed admission and retries the same original occurrence once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(midnight.getTime() - 60_000);
    activateUser(TEST_UID);
    const created = await createTask(TEST_UID, { content: 'Prepare the scheduled report', schedule: nightly,
      end_condition: { type: 'count', max_runs: 1 } });
    if (!created.ok) throw new Error('Calendar fixture rejected');
    const id = created.task.id;
    const callbackAt = midnight.getTime() + threeMinutes;
    const retryAt = callbackAt + AUTO_TASK_CATCH_UP_DELAY_MS;
    const claim = path.join(userLocalRoot(TEST_UID), 'auto_task_claims', id, `${midnight.getTime()}.json`);
    const events: AutoFireEvent[] = [];
    const unsubscribe = subscribeFiresForUser(TEST_UID, event => events.push(event));
    try {
      _setMarkRanFailureForTest(new Error('injected admission failure'));
      vi.setSystemTime(callbackAt - 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForSchedulerOutcome(() => armedDueAtForTest(id) === retryAt, 'the original occurrence to retry');
      expect(fs.existsSync(claim)).toBe(false);
      expect(autoRuntime.send).not.toHaveBeenCalled();
      expect((await getTask(TEST_UID, id))?.scheduled_run_count).toBe(0);

      _setMarkRanFailureForTest(null);
      await vi.advanceTimersByTimeAsync(AUTO_TASK_CATCH_UP_DELAY_MS);
      await waitForSchedulerOutcome(() => events.some(event => event.type === 'conv_created'), 'the retry to dispatch');
      expect(events).toEqual([
        expect.objectContaining({ type: 'fire_failed', error_code: 'mark_ran_failed', catch_up: true }),
        expect.objectContaining({ type: 'conv_created', catch_up: true }),
      ]);
      expect(autoRuntime.send).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(claim)).toBe(true);
      expect(await getTask(TEST_UID, id)).toMatchObject({ last_run_at: new Date(retryAt).toISOString(), scheduled_run_count: 1 });
      expect(armedDueAtForTest(id)).toBeNull();
    } finally {
      _setMarkRanFailureForTest(null);
      unsubscribe();
    }
  });

  it.each(['disable', 'reschedule'] as const)('discards a late timer changed by %s during admission', async change => {
    vi.useFakeTimers();
    vi.setSystemTime(midnight.getTime() - 60_000);
    activateUser(TEST_UID);
    const created = await createTask(TEST_UID, { content: 'Prepare the scheduled report', schedule: nightly });
    if (!created.ok) throw new Error('Calendar fixture rejected');
    const id = created.task.id;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const readJson = storage.readJson;
    let paused = false;
    let mutationSaved = false;
    let recheckRead = false;
    const spy = vi.spyOn(storage, 'readJson').mockImplementation(async (...args) => {
      const result = await readJson(...args);
      if (args[0] === autoTaskConfigFile(TEST_UID, id)) {
        if (!paused) {
          paused = true;
          await gate;
        } else if (mutationSaved) {
          recheckRead = true;
        }
      }
      return result;
    });
    try {
      vi.setSystemTime(midnight.getTime() + threeMinutes - 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForSchedulerOutcome(() => paused, 'the late callback to read the old schedule');
      const result = change === 'disable'
        ? await setTaskEnabled(TEST_UID, id, false)
        : await updateTask(TEST_UID, id, { schedule: { type: 'daily', hour: 8, minute: 0 } });
      expect(result.ok).toBe(true);
      mutationSaved = true;
      release();
      const expectedNext = change === 'disable' ? null : new Date(2026, 11, 15, 8).getTime();
      await waitForSchedulerOutcome(() => recheckRead, 'the delayed callback to re-read the saved change');
      expect(armedDueAtForTest(id)).toBe(expectedNext);
      expect((await getTask(TEST_UID, id))?.last_run_at).toBeUndefined();
      expect(autoRuntime.send).not.toHaveBeenCalled();
    } finally {
      release();
      spy.mockRestore();
    }
  });
});

describe('automation editor concurrency', () => {
  const id = 'at_01020304';
  const schedule = { type: 'daily', hour: 9, minute: 0 } as const;
  async function existing(title = 'Report') {
    activateUser(TEST_UID);
    expect(await createTask(TEST_UID, { id, title, enabled: true, content: 'Review report', schedule })).toMatchObject({ ok: true });
  }

  it('merges a rename with later pause and reschedule without restoring the old timer', async () => {
    await existing('First');
    const editorBase = (await getTask(TEST_UID, id))!;
    await updateTask(TEST_UID, id, { content: 'new request', schedule: { ...schedule, hour: 17 }, enabled: false });
    const result = await updateTask(TEST_UID, id, { title: 'Second', editorBase });
    expect(result).toMatchObject({ ok: true, task: { title: 'Second', content: 'new request',
      schedule: { ...schedule, hour: 17 }, enabled: false } });
    expect(armedDueAtForTest(id)).toBeNull();
  });

  it('rejects a competing save atomically, accepts the same value, and leaves no-op saves untouched', async () => {
    await existing();
    const editorBase = (await getTask(TEST_UID, id))!;
    const a = await updateTask(TEST_UID, id, { editorBase, title: 'A' });
    const b = await updateTask(TEST_UID, id, { editorBase, title: 'B' });
    expect(a).toMatchObject({ ok: true, task: { title: 'A' } });
    expect(b).toMatchObject({ ok: false, error: 'edit_conflict' });
    const before = await getTask(TEST_UID, id);
    expect(await updateTask(TEST_UID, id, { editorBase, title: 'A' })).toMatchObject({ ok: true });
    expect(await updateTask(TEST_UID, id, { editorBase })).toMatchObject({ ok: true });
    expect(await getTask(TEST_UID, id)).toEqual(before);
  });

  it('rejects a stale message or attachment edit before changing other fields or consuming a draft', async () => {
    await existing();
    const editorBase = (await getTask(TEST_UID, id))!;
    await updateTask(TEST_UID, id, { skill: { id: 'report', name: 'Report' } });
    await updateTask(TEST_UID, id, { attachments: ['receipt.txt'] });
    const before = await getTask(TEST_UID, id);
    for (const patch of [
      { content: 'second request', message_parts: null, skill: null, connector: null },
      { attachments: [], attachmentEdit: { draftId: 'not-consumed', added: [], removed: [] } },
    ]) {
      expect(await updateTask(TEST_UID, id, { editorBase, ...patch, title: 'lost' }))
        .toMatchObject({ ok: false, error: 'edit_conflict' });
      expect(await getTask(TEST_UID, id)).toEqual(before);
    }
  });

  it('never clears a concurrent cutoff by switching a recurring task to one-time', async () => {
    await existing();
    const editorBase = (await getTask(TEST_UID, id))!;
    await updateTask(TEST_UID, id, { end_condition: { type: 'count', max_runs: 2 } });
    const before = await getTask(TEST_UID, id);
    expect(await updateTask(TEST_UID, id, { editorBase, schedule: { type: 'one_time', at: '2099-05-01T09:00:00Z' } }))
      .toEqual({ ok: false, error: 'edit_conflict' });
    expect(await getTask(TEST_UID, id)).toEqual(before);
  });
});
