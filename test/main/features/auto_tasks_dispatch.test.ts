import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chatAttachmentDir, projectMetaFile, userRoot } from '../../../src/main/paths';
import { activateUser } from '../../../src/main/features/users';
import { setCurrentLang } from '../../../src/main/i18n';
import * as tasks from '../../../src/main/features/auto_tasks';
import { createAutoTasksTool } from '../../../src/main/features/auto_tasks_tool';

const host = vi.hoisted(() => ({
  send: vi.fn(), lookup: vi.fn(),
  terminals: new Set<(event: Record<string, unknown>) => void>(),
}));
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
}) }));
vi.mock('../../../src/main/features/agents', () => ({ getAgent: host.lookup }));
vi.mock('../../../src/main/features/projects', () => ({ isAgentAvailableInProject: async () => true }));
vi.mock('../../../src/main/features/web_assist', () => ({ bindHostStartedWebAssistConversation: () => false }));
vi.mock('../../../src/main/features/chats', () => ({
  getBoundAutomationConversation: async (_uid: string, cid: string, projectId?: string) => ({
    conversation_id: cid, project_id: projectId, origin_auto_task_id: 'at_01020304',
  }),
}));
vi.mock('../../../src/main/features/group_chat', () => ({
  send: host.send,
  subscribeTaskTerminals(listener: (event: Record<string, unknown>) => void) {
    host.terminals.add(listener);
    return () => host.terminals.delete(listener);
  },
}));

const uid = 'dispatch-probe', id = 'at_01020304', cid = 'cid_automation';
const schedule = { type: 'daily', hour: 9, minute: 0 } as const;
const recipient = { kind: 'agent', id: 'agent_a', name: 'Research' } as const;
const tool = createAutoTasksTool({ userId: uid, projectId: null });
const edit = async (patch: Record<string, unknown>) => {
  const reply = await tool.execute({ action: 'update', task_id: id, ...patch }, { state: {} } as any);
  expect(JSON.parse(String(reply.content))).toMatchObject({ ok: true, kind: 'updated' });
};
beforeEach(() => {
  activateUser(uid);
  setCurrentLang('en');
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 4, 22, 8));
  host.lookup.mockReset().mockResolvedValue({ agent_id: recipient.id, name: recipient.name });
  host.send.mockReset().mockImplementation(async input => {
    await input.beforeDispatch({ runId: 'run_now' });
    return { ok: true };
  });
});
afterEach(async () => {
  tasks.stopScheduler();
  for (const listener of host.terminals) listener({ user_id: uid, conversation_id: cid,
    run_id: 'run_now', status: 'completed', finished_at_ms: Date.now() });
  await tasks.getTask(uid, id);
  vi.useRealTimers();
  host.terminals.clear();
  fs.rmSync(userRoot(uid), { recursive: true, force: true });
});

async function existing(extra: Partial<tasks.TaskDraft> = {}) {
  if (extra.project_id) {
    const file = projectMetaFile(uid, extra.project_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ project_id: extra.project_id, name: 'Project' }));
  }
  expect(await tasks.createTask(uid, { id, content: 'old brief', schedule, recipient, ...extra })).toMatchObject({ ok: true });
  await tasks.recordRunStart(uid, id, cid, new Date().toISOString());
  await tasks.recordRunTerminal(uid, id, cid, 'completed', new Date().toISOString());
  vi.setSystemTime(new Date(2026, 4, 22, 9));
}

it.each(['pause', 'delete', 'edit', 'project edit', 'reschedule'])(
  'does not dispatch stale work in an existing conversation after %s during preparation', async change => {
    await existing(change === 'project edit' ? { project_id: 'p_example' } : {});
    let saved = false;
    host.lookup.mockImplementationOnce(async () => {
      const result = change === 'delete' ? await tasks.deleteTask(uid, id)
        : change === 'pause' ? await tasks.setTaskEnabled(uid, id, false)
        : await tasks.updateTask(uid, id, change === 'reschedule' ? { schedule: { ...schedule, hour: 11 } }
          : { content: 'updated brief', recipient: { kind: 'commander' } });
      saved = result.ok;
      return { agent_id: recipient.id, name: recipient.name };
    });
    await tasks._onTimerFireForTest(uid, id);
    expect(saved).toBe(true);
    expect(host.send).not.toHaveBeenCalled();
    const task = await tasks.getTask(uid, id);
    if (change === 'delete') expect(task).toBeNull();
    else expect(task).toMatchObject({ run_count: 1, last_run: { status: 'completed' } });
    if (change === 'reschedule') expect(tasks.armedDueAtForTest(id)).toBe(new Date(2026, 4, 22, 11).getTime());
    if (change === 'edit' || change === 'pause') {
      expect(await tasks.runTaskNow(uid, id)).toMatchObject({ ok: true, cid });
      expect(host.send).toHaveBeenCalledOnce();
      if (change === 'edit') expect(host.send.mock.calls[0][0]).toMatchObject({
        text: 'updated brief', automationRecipient: { id: 'commander' },
      });
      else expect((await tasks.getTask(uid, id))?.enabled).toBe(false);
    }
  });

it.each(['throw', 'negative'])('rejects a stale send before admission (%s) without starting a run', async mode => {
  await existing();
  let admitted = false;
  host.send.mockImplementationOnce(async input => {
    await edit({ content: 'replacement' });
    try {
      await input.beforeDispatch({ runId: 'late' });
    } catch (error) {
      if (mode === 'throw') throw error;
      return { ok: false, error: 'not admitted' };
    }
    admitted = true;
    return { ok: true };
  });
  expect(await tasks.runTaskNow(uid, id)).toMatchObject({ ok: false, error: 'send_not_ok', reason: 'not_sent' });
  expect(admitted).toBe(false);
  expect(await tasks.getTask(uid, id)).toMatchObject({ content: 'replacement', run_count: 1, last_run: { status: 'completed' } });
  expect(host.terminals.size).toBe(0);
});

it.each(['negative', 'throw', 'completed first', 'no run id'])(
  'closes only the matching start when dispatch returns %s', async mode => {
    await existing();
    host.send.mockImplementationOnce(async input => {
      if (mode === 'no run id') return { ok: true };
      await input.beforeDispatch({ runId: 'this_run' });
      if (mode === 'completed first') {
        for (const listener of host.terminals) listener({ user_id: uid, conversation_id: cid,
          run_id: 'this_run', status: 'completed', finished_at_ms: Date.now() });
      }
      if (mode === 'throw') throw new Error('connection unavailable');
      return { ok: false, error: 'unconfirmed' };
    });
    expect((await tasks.runTaskNow(uid, id)).ok).toBe(mode === 'no run id');
    expect(host.send).toHaveBeenCalledOnce();
    expect(await tasks.getTask(uid, id)).toMatchObject({ run_count: 2, previous_run: { status: 'completed' },
      last_run: { status: mode === 'completed first' ? 'completed' : 'unknown', ended_at: expect.any(String) } });
    expect(tasks.activeRunTaskId(uid, cid)).toBe('');
    expect(host.terminals.size).toBe(0);
  });

it('edits only the requested resources and passes the surviving ordered selection to the next run', async () => {
  const a = { id: 's_a', name: 'Research' }, b = { id: 's_b', name: 'Writer' };
  const connector = { id: 'c', name: 'GitHub' };
  const parts: tasks.TaskMessagePart[] = [
    { type: 'use', kind: 'skill', ...a }, { type: 'text', text: ' research ' },
    { type: 'use', kind: 'skill', ...b }, { type: 'text', text: ' write ' },
    { type: 'use', kind: 'connector', ...connector },
  ];
  await existing({ message_parts: parts, skill: a, connector, enabled: false, recipient: { kind: 'commander' } });
  await edit({ connector: null });
  expect((await tasks.getTask(uid, id))?.message_parts).toEqual(parts.slice(0, 4));
  await edit({ content: 'new brief' });
  expect(await tasks.runTaskNow(uid, id)).toMatchObject({ ok: true });
  expect(host.send.mock.calls[0][0].text).toMatch(/Research.*Writer.*new brief/);
  expect(host.send.mock.calls[0][0].text).not.toMatch(/GitHub|research write/);
  expect(await tasks.getTask(uid, id)).toMatchObject({ enabled: false, content: 'new brief' });
  await edit({ skill: null });
  const cleared = await tasks.getTask(uid, id);
  expect(cleared?.message_parts).toBeUndefined();
  expect(cleared?.skill).toBeUndefined();
  expect(cleared?.connector).toBeUndefined();
});

it('replaces the first Skill in place and keeps the connector and other Skill through a text edit', async () => {
  const first = { id: 's1', name: 'First' }, next = { id: 's3', name: 'Replacement' };
  const connector = { id: 'c', name: 'GitHub' };
  const parts: tasks.TaskMessagePart[] = [
    { type: 'use', kind: 'skill', ...first }, { type: 'text', text: ' review ' },
    { type: 'use', kind: 'connector', ...connector }, { type: 'text', text: ' then ' },
    { type: 'use', kind: 'skill', id: 's2', name: 'Writer' },
  ];
  await existing({ message_parts: parts, skill: first, connector, recipient: { kind: 'commander' } });
  await edit({ skill: next });
  expect((await tasks.getTask(uid, id))?.message_parts).toEqual([
    { type: 'use', kind: 'skill', ...next }, ...parts.slice(1),
  ]);
  await edit({ content: 'publish summary' });
  expect(await tasks.runTaskNow(uid, id)).toMatchObject({ ok: true });
  expect(host.send.mock.calls[0][0].text).toMatch(/Replacement.*GitHub.*Writer.*publish summary/);
  expect(host.send.mock.calls[0][0].text).not.toMatch(/First|review|then/);
});

it('merges a rename with later pause and reschedule without restoring the old timer', async () => {
  await existing({ title: 'First' });
  const editorBase = (await tasks.getTask(uid, id))!;
  await edit({ content: 'new request', schedule: { ...schedule, hour: 17 }, enabled: false });
  const result = await tasks.updateTask(uid, id, { title: 'Second', editorBase });
  expect(result).toMatchObject({ ok: true, task: { title: 'Second', content: 'new request',
    schedule: { ...schedule, hour: 17 }, enabled: false, run_count: 1 } });
  expect(tasks.armedDueAtForTest(id)).toBeNull();
});

it('rejects a competing save atomically, accepts the same value, and leaves no-op saves untouched', async () => {
  await existing();
  const editorBase = (await tasks.getTask(uid, id))!;
  const [a, b] = await Promise.all(['A', 'B'].map(title => tasks.updateTask(uid, id, { editorBase, title })));
  expect(a).toMatchObject({ ok: true, task: { title: 'A' } });
  expect(b).toMatchObject({ ok: false, error: 'edit_conflict' });
  const before = await tasks.getTask(uid, id);
  expect(await tasks.updateTask(uid, id, { editorBase, title: 'A' })).toMatchObject({ ok: true });
  expect(await tasks.updateTask(uid, id, { editorBase })).toMatchObject({ ok: true });
  expect(await tasks.getTask(uid, id)).toEqual(before);
});

it('rejects a stale message or attachment edit before changing other fields or consuming a draft', async () => {
  await existing();
  const editorBase = (await tasks.getTask(uid, id))!;
  await edit({ skill: { id: 'report', name: 'Report' } });
  await tasks.updateTask(uid, id, { attachments: ['receipt.txt'] });
  const before = await tasks.getTask(uid, id);
  for (const patch of [
    { content: 'second request', message_parts: null, skill: null, connector: null },
    { attachments: [], attachmentEdit: { draftId: 'not-consumed', added: [], removed: [] } },
  ]) {
    expect(await tasks.updateTask(uid, id, { editorBase, ...patch, title: 'lost' }))
      .toMatchObject({ ok: false, error: 'edit_conflict' });
    expect(await tasks.getTask(uid, id)).toEqual(before);
  }
});

it('never clears a concurrent cutoff by switching a recurring task to one-time', async () => {
  await existing();
  const editorBase = (await tasks.getTask(uid, id))!;
  await edit({ end_condition: { type: 'count', max_runs: 2 } });
  const before = await tasks.getTask(uid, id);
  expect(await tasks.updateTask(uid, id, { editorBase, schedule: { type: 'one_time', at: '2099-05-01T09:00:00Z' } }))
    .toEqual({ ok: false, error: 'edit_conflict' });
  expect(await tasks.getTask(uid, id)).toEqual(before);
});

it.each(['editor', 'menu', 'editor with rename', 'rename', 'no change'])(
  'checks actual dispatch when a one-time task is already claimed before %s', async action => {
    await existing({ title: 'First', schedule: { type: 'one_time', at: new Date(2026, 4, 22, 9).toISOString() } });
    const before = (await tasks.getTask(uid, id))!;
    const paused = action !== 'rename' && action !== 'no change';
    let claimed: tasks.AutoTask | null = null;
    let saved = false;
    host.lookup.mockImplementationOnce(async () => {
      claimed = await tasks.getTask(uid, id);
      if (action === 'menu') saved = (await tasks.setTaskEnabled(uid, id, false)).ok;
      else if (action !== 'no change') saved = (await tasks.updateTask(uid, id, {
        editorBase: { created_at: before.created_at, enabled: before.enabled, title: before.title },
        ...(paused ? { enabled: false } : {}),
        ...(action.includes('rename') ? { title: 'Second' } : {}),
      })).ok;
      return { agent_id: recipient.id, name: recipient.name };
    });
    await tasks._onTimerFireForTest(uid, id);
    expect(before.enabled).toBe(true);
    expect(claimed).toMatchObject({ enabled: false, enabled_change: { enabled: true } });
    expect(saved).toBe(action !== 'no change');
    expect(host.send).toHaveBeenCalledTimes(paused ? 0 : 1);
    expect(await tasks.getTask(uid, id)).toMatchObject({
      enabled: false, enabled_change: { enabled: !paused }, run_count: paused ? 1 : 2,
    });
    expect(tasks.armedDueAtForTest(id)).toBeNull();
  });

it.each(['rename', 'rename and change content', 'rename and change recipient'])(
  'checks a final %s before queuing the only scheduled run', async action => {
    await existing({ title: 'First', end_condition: { type: 'count', max_runs: 1 } });
    let admitted = false;
    let saved = false;
    host.send.mockImplementationOnce(async input => {
      saved = (await tasks.updateTask(uid, id, {
        title: 'Second',
        ...(action.endsWith('content') ? { content: 'A different request' } : {}),
        ...(action.endsWith('recipient') ? { recipient: { kind: 'commander' as const } } : {}),
      })).ok;
      await input.beforeDispatch({ runId: 'run_now' });
      admitted = true;
      return { ok: true };
    });
    await tasks._onTimerFireForTest(uid, id);
    expect(saved).toBe(true);
    expect(admitted).toBe(action === 'rename');
    expect(await tasks.getTask(uid, id)).toMatchObject({
      title: 'Second', run_count: admitted ? 2 : 1, scheduled_run_count: 1,
    });
    expect(tasks.armedDueAtForTest(id)).toBeNull();
  });

it('rejects the already prepared file when a rename includes a same-name replacement', async () => {
  const name = 'input.txt';
  const draftId = 'de63b503-7da8-4705-86ae-9546ba9619fd';
  expect(await tasks.uploadAttachment(uid, id, name, Buffer.from('first'))).toMatchObject({ ok: true });
  await existing({ title: 'Original', attachments: [name] });
  expect(await tasks.uploadAttachment(uid, id, name, Buffer.from('second'), draftId)).toMatchObject({ ok: true });
  let replaced = false;
  host.lookup.mockImplementationOnce(async () => {
    replaced = (await tasks.updateTask(uid, id, { title: 'New', attachments: [name],
      attachmentEdit: { draftId, added: [name], removed: [] } })).ok;
    return { agent_id: recipient.id, name: recipient.name };
  });
  await tasks._onTimerFireForTest(uid, id);
  expect(replaced).toBe(true);
  expect(host.send).not.toHaveBeenCalled();
  expect(await tasks.runTaskNow(uid, id)).toMatchObject({ ok: true, cid });
  expect(host.send).toHaveBeenCalledOnce();
  const sent = host.send.mock.calls[0][0].attachments[0];
  expect(fs.readFileSync(path.join(chatAttachmentDir(uid, cid), sent), 'utf8')).toBe('second');
});
