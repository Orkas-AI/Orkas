import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';

const logProbe = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: logProbe.warn }),
}));

let root: string;
let previous: string | undefined;
const uid = 'automation-tool-user';
let tasks: typeof import('../../../src/main/features/auto_tasks');
let createTool: typeof import('../../../src/main/features/auto_tasks_tool').createAutoTasksTool;
let pid: string;
let other: string;
beforeEach(async () => {
  previous = process.env.ORKAS_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-auto-tool-'));
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(uid);
  const projects = await import('../../../src/main/features/projects');
  const a = await projects.createProject(uid, 'Current');
  const b = await projects.createProject(uid, 'Other');
  if (!a.ok || !b.ok) throw new Error('fixture failed');
  pid = a.project.project_id; other = b.project.project_id;
  tasks = await import('../../../src/main/features/auto_tasks');
  createTool = (await import('../../../src/main/features/auto_tasks_tool')).createAutoTasksTool;
});
afterEach(() => {
  tasks?.stopScheduler();
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT; else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
const draft = { content: 'Prepare the daily report', schedule: { type: 'daily', hour: 9, minute: 0 }, enabled: false };
const run = async (tool: ReturnType<typeof createTool>, args: Record<string, unknown>) => {
  const result = await tool.execute(args, { state: {} });
  return { ...JSON.parse(result.content), isError: !!result.isError };
};

describe('auto_tasks shared tool', () => {
  it('enables an expired one-time automation without replaying it and accepts a future time', async () => {
    const tool = createTool({ userId: uid, projectId: pid });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-05-22T08:00:00Z'));
      const schedule = { type: 'one_time', at: '2026-05-22T09:00:00Z' };
      const { taskId } = await run(tool, { action: 'create', ...draft, schedule });
      vi.setSystemTime(new Date('2026-05-23T10:00:00Z'));
      expect(await run(tool, { action: 'enable', task_id: taskId })).toMatchObject({
        ok: true, kind: 'enabled', task: { enabled: true },
      });
      expect(tasks.armedDueAtForTest(taskId)).toBeNull();
      const at = '2026-05-24T11:00:00Z';
      expect(await run(tool, { action: 'update', task_id: taskId, schedule: { ...schedule, at } })).toMatchObject({ ok: true });
      expect(tasks.armedDueAtForTest(taskId)).toBe(Date.parse(at));
    } finally { vi.useRealTimers(); }
  });

  it('publishes the scheduled instruction limit and its counting unit in every scope', async () => {
    const { toToolDefinition } = await import('../../../src/core-agent/src/tools/base');
    for (const projectId of [undefined, null, pid]) {
      const { inputSchema } = toToolDefinition(createTool({ userId: uid, projectId }));
      const field = (inputSchema.properties as any).content;
      expect(field.maxLength).toBe(8000);
      expect(field.description).toMatch(/8000 UTF-16 code units/i);
      expect(field.description).toMatch(/required (?:on|for) create/i);
      expect(field.description).toMatch(/optional (?:on|for) update/i);
    }
  });

  it('publishes the exact toggle inputs and the write scope visible to each caller', async () => {
    const { toToolDefinition } = await import('../../../src/core-agent/src/tools/base');
    for (const projectId of [undefined, null, pid]) {
      const { inputSchema } = toToolDefinition(createTool({ userId: uid, projectId }));
      const fields = inputSchema.properties as any;
      expect(fields.task_id.description).toMatch(/enable.*disable.*only action and task_id/i);
      if (projectId === undefined) {
        expect(fields.project_id.description).toMatch(/global.*created for this conversation.*this turn.*read-only/i);
      } else {
        expect(fields).not.toHaveProperty('project_id');
        expect(fields.action.description).toMatch(/current project.*global.*outside a project/i);
      }
    }
  });

  it.each(['disable', 'enable'])('names extra fields without applying %s or exposing their values', async (action) => {
    const onSaved = vi.fn();
    const tool = createTool({ userId: uid, projectId: pid, onSaved });
    const enabled = action === 'disable';
    const { taskId } = await run(tool, { action: 'create', ...draft, enabled });
    const args = { action, task_id: taskId };
    onSaved.mockClear();
    const rejected = await run(tool, { ...args, enabled: !enabled, content: 'Private instructions' });
    expect(rejected).toMatchObject({ ok: false, isError: true });
    expect(rejected.error).toContain('content, enabled');
    expect(rejected.error).toContain(`Allowed for ${action}: action, task_id`);
    expect(rejected.error).not.toContain('Private instructions');
    expect(onSaved).not.toHaveBeenCalled();
    expect(await tasks.getTask(uid, taskId)).toMatchObject({ enabled, content: draft.content });
    expect(await run(tool, args)).toMatchObject({ ok: true, task: { enabled: !enabled } });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('only advertises allowed fields in the active scope on an invalid list request', async () => {
    for (const projectId of [undefined, null, pid]) {
      const result = await run(createTool({ userId: uid, projectId }), { action: 'list', title: 'Private title' });
      expect(result.isError).toBe(true);
      expect(result.error).toContain('title');
      expect(result.error.includes('project_id')).toBe(projectId === undefined);
    }
  });

  it('preserves the last character at the UTF-16 limit and rejects longer creates and edits', async () => {
    const tool = createTool({ userId: uid, projectId: pid });
    const content = '文'.repeat(7998) + '📌';
    const tooLong = content + 'x';
    expect((await run(tool, { ...draft, action: 'create', content: tooLong })).isError).toBe(true);
    expect((await run(tool, { action: 'list' })).total).toBe(0);
    const created = await run(tool, { ...draft, action: 'create', content });
    expect(created.ok).toBe(true);
    const edit = { action: 'update', task_id: created.taskId, schedule: { ...draft.schedule, hour: 10 } };
    expect((await run(tool, { ...edit, content: tooLong })).isError).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ content, schedule: draft.schedule });
    expect((await run(tool, edit)).ok).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ content, schedule: edit.schedule });
  });

  it('distinguishes elapsed hours from a fixed daily time in every scope', async () => {
    const { toToolDefinition } = await import('../../../src/core-agent/src/tools/base');
    for (const projectId of [undefined, null, pid]) {
      const { inputSchema } = toToolDefinition(createTool({ userId: uid, projectId }));
      const schedule = (inputSchema.properties as any).schedule;
      expect(schedule.properties.interval_hours.description).toMatch(/first run.*between runs/i);
      expect(schedule.description).toMatch(/daily runs once.*specified time/i);
    }
  });

  it('refuses titles that would be shortened before creating or updating the automation', async () => {
    const tool = createTool({ userId: uid, projectId: null });
    expect((tool.inputSchema.properties as any).title.description).toMatch(/60 display units/);
    const title = '核'.repeat(30);
    const overLimit = `${title}验`;
    expect((await run(tool, { ...draft, action: 'create', title: overLimit }))).toMatchObject({
      ok: false, error: expect.stringContaining('60'),
    });
    expect((await run(tool, { action: 'list' })).total).toBe(0);

    const created = await run(tool, { ...draft, action: 'create', title });
    expect(created.ok).toBe(true);
    expect((await run(tool, { action: 'update', task_id: created.taskId, title: overLimit, content: 'changed' }))).toMatchObject({ ok: false });
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ title, content: draft.content });

    const asciiTitle = 'A'.repeat(60);
    expect((await run(tool, { action: 'update', task_id: created.taskId, title: asciiTitle })).ok).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ title: asciiTitle });
  });

  it('exposes union-free definitions for each scope while retaining types, bounds and nullable clears', () => {
    const validator = new AjvJsonSchemaValidator();
    for (const projectId of [undefined, null, pid]) {
      const schema = createTool({ userId: uid, projectId }).inputSchema;
      expect(JSON.stringify(schema)).not.toMatch(/"(?:anyOf|oneOf|\$ref)":/);
      const accepts = validator.getValidator(schema);
      for (const args of [
        { action: 'create', ...draft },
        ...[
          { type: 'weekly', weekday: 'workdays' },
          { type: 'weekly', weekdays: [0, 1, 2, 3, 4, 5, 6] },
          { type: 'monthly', days: Array.from({ length: 31 }, (_, i) => i + 1) },
        ].map(selection => ({ action: 'create', ...draft, schedule: { ...selection, hour: 9, minute: 0 } })),
        { action: 'update', skill: null, connector: null, end_condition: null },
        { action: 'update', skill: { id: 's1', name: 'Skill' }, connector: { id: 'c1', name: 'Connector' } },
        { action: 'update', recipient: { kind: 'agent', id: 'a1', name: 'Agent' } },
      ]) expect(accepts(args).valid).toBe(true);
      for (const fields of [
        { schedule: null }, { schedule: { type: 'daily', hour: 24 } },
        { schedule: { type: 'weekly', weekday: 'Monday' } },
        { schedule: { type: 'weekly', weekdays: [] } },
        { schedule: { type: 'weekly', weekdays: [1, 7] } },
        { schedule: { type: 'weekly', weekdays: [1, 1] } },
        { schedule: { type: 'monthly', days: [0, 32] } },
        { schedule: { type: 'monthly', days: [8, 8] } },
        { recipient: null }, { skill: {} }, { connector: { id: '', name: 'Invalid' } },
        { end_condition: { type: 'count', max_runs: 0 } }, { unknown: true },
      ]) expect(accepts({ action: 'update', ...fields }).valid).toBe(false);
      expect(accepts({ action: 'list', project_id: null }).valid).toBe(projectId === undefined);
      expect(accepts({ action: 'list', project_id: '' }).valid).toBe(false);
    }
  });

  it.each([
    { type: 'one_time', at: '2099-01-01T09:00:00+08:00' },
    { type: 'hourly', interval_hours: 2 },
    { type: 'daily', hour: 9, minute: 5 },
    { type: 'weekly', weekday: 1, hour: 9, minute: 5 },
    { type: 'weekly', weekday: 0, hour: 9, minute: 5 },
    { type: 'weekly', weekday: 'workdays', hour: 9, minute: 5 },
    { type: 'weekly', weekdays: [3, 1], hour: 9, minute: 5 },
    { type: 'weekly', weekdays: [0], hour: 9, minute: 5 },
    { type: 'monthly', day: 31, hour: 9, minute: 5 },
    { type: 'monthly', days: [1, 8, 31], hour: 9, minute: 5 },
    { type: 'monthly', days: [31], hour: 9, minute: 5 },
  ])('saves and reads the $type schedule through the real executor', async schedule => {
    const tool = createTool({ userId: uid, projectId: pid });
    const result = await run(tool, { action: 'create', ...draft, schedule });
    expect(result).toMatchObject({ ok: true, isError: false });
    expect(await tasks.getTask(uid, result.taskId)).toMatchObject({ schedule, enabled: false, project_id: pid });
    expect((await run(tool, { action: 'get', task_id: result.taskId })).task.schedule).toEqual(schedule);
  });

  it('switches existing schedules between multiple, workday and scalar selections without losing task settings', async () => {
    const tool = createTool({ userId: uid, projectId: null });
    const created = await run(tool, { action: 'create', ...draft, end_condition: { type: 'count', max_runs: 3 } });
    expect(created.ok).toBe(true);
    for (const selection of [
      { type: 'weekly', weekdays: [1, 4] },
      { type: 'weekly', weekday: 'workdays' },
      { type: 'monthly', days: [1, 19, 31] },
      { type: 'monthly', day: 31 },
      { type: 'weekly', weekday: 0 },
    ]) {
      const schedule = { ...selection, hour: 9, minute: 0 };
      expect(await run(tool, { action: 'update', task_id: created.taskId, schedule })).toMatchObject({ ok: true });
      expect(await run(tool, { action: 'update', task_id: created.taskId, title: 'Renamed report' })).toMatchObject({ ok: true });
      tasks.stopScheduler();
      vi.resetModules();
      tasks = await import('../../../src/main/features/auto_tasks');
      expect(await tasks.getTask(uid, created.taskId)).toMatchObject({
        schedule, content: draft.content, enabled: false, end_condition: { type: 'count', max_runs: 3 },
      });
      expect((await run(tool, { action: 'list' })).tasks[0].schedule).toEqual(schedule);
      expect((await run(tool, { action: 'get', task_id: created.taskId })).task.schedule).toEqual(schedule);
    }
  });

  it.each([
    { connector: null }, { skill: null }, { connector: null, skill: null },
  ])('creates exactly one disabled automation with absent optional associations from %j', async references => {
    const tool = createTool({ userId: uid, projectId: null });
    const input = { action: 'create', ...draft, ...references };
    const accepts = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
    expect(accepts(input).valid).toBe(true);
    const result = await run(tool, input);
    expect(result).toMatchObject({ ok: true, isError: false, kind: 'created' });
    tasks.stopScheduler();
    vi.resetModules();
    tasks = await import('../../../src/main/features/auto_tasks');
    const persisted = await tasks.getTask(uid, result.taskId);
    expect(persisted).toMatchObject({ content: draft.content, schedule: draft.schedule, enabled: false });
    for (const field of ['skill', 'connector', 'last_run_at']) expect(persisted).not.toHaveProperty(field);
    expect((await tasks.listTasks(uid)).map(task => task.id)).toEqual([result.taskId]);
    for (const invalid of [{ connector: {} }, { skill: { id: '', name: 'Invalid' } }]) {
      expect(await run(tool, { action: 'create', ...draft, ...invalid })).toMatchObject({ ok: false, isError: true });
      expect((await tasks.listTasks(uid)).map(task => task.id)).toEqual([result.taskId]);
    }
  });

  it('rejects conditional omissions and mixed variants without changing saved state, then clears nullable fields', async () => {
    const tool = createTool({ userId: uid, projectId: pid });
    const created = await run(tool, { action: 'create', ...draft, end_condition: { type: 'count', max_runs: 3 } });
    expect(created.ok).toBe(true);
    const before = await tasks.getTask(uid, created.taskId);
    for (const fields of [
      { schedule: { type: 'one_time' } }, { schedule: { type: 'hourly' } },
      { schedule: { type: 'daily', hour: 9 } }, { schedule: { type: 'weekly', hour: 9, minute: 0 } },
      { schedule: { type: 'monthly', hour: 9, minute: 0 } },
      { schedule: { type: 'daily', hour: 9, minute: 0, day: 1 } },
      ...[
        { type: 'weekly', weekday: 'Monday' },
        { type: 'weekly', weekdays: [] },
        { type: 'weekly', weekdays: [1, 7] },
        { type: 'weekly', weekdays: [1, 1] },
        { type: 'weekly', weekdays: ['workdays'] },
        { type: 'weekly', weekday: 'workdays', weekdays: [1, 2, 3, 4, 5] },
        { type: 'weekly', weekday: 1, weekdays: [3] },
        { type: 'monthly', days: [] },
        { type: 'monthly', days: [0, 32] },
        { type: 'monthly', days: [1, 1] },
        { type: 'monthly', days: ['8'] },
        { type: 'monthly', day: 1, days: [8] },
        { type: 'daily', weekdays: [1] },
      ].map(selection => ({ schedule: { ...selection, hour: 9, minute: 0 } })),
      { end_condition: { type: 'count' } }, { end_condition: { type: 'date' } },
      { end_condition: { type: 'count', max_runs: 2, date: '2099-01-01' } },
      { recipient: { kind: 'agent' } }, { recipient: { kind: 'commander', id: 'unrelated' } },
      { skill: { id: 's1' } }, { connector: { name: 'Missing id' } },
    ]) {
      expect((await run(tool, { action: 'update', task_id: created.taskId, ...fields })).isError).toBe(true);
      expect(await tasks.getTask(uid, created.taskId)).toEqual(before);
      expect((await run(tool, { action: 'create', ...draft, ...fields })).isError).toBe(true);
      expect((await tasks.listTasks(uid)).map(task => task.id)).toEqual([created.taskId]);
    }
    expect((await run(tool, { action: 'update', task_id: created.taskId, end_condition: { type: 'date', date: '2099-01-01' } })).ok).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ end_condition: { type: 'date', date: '2099-01-01' } });
    expect((await run(tool, { action: 'update', task_id: created.taskId, end_condition: null, skill: null, connector: null })).ok).toBe(true);
    const cleared = await tasks.getTask(uid, created.taskId);
    for (const name of ['end_condition', 'skill', 'connector']) expect(cleared).not.toHaveProperty(name);
    expect(cleared).toMatchObject({ schedule: draft.schedule, content: draft.content, enabled: false, project_id: pid });
  });

  it('reports a saved automation for the host click-through, and a delete only as a withdrawal', async () => {
    // The retired `<auto-task>` container had the bus stage this offer; the tool
    // is the only writer now, so it reports the save (2026-09-13, review P3-2).
    // A delete never counts as a save; it is reported separately so the host can
    // drop a link staged earlier in the same turn (2026-10-10 duplicate-chip fix).
    const saved: unknown[] = [];
    const deletedIds: string[] = [];
    const tool = createTool({
      userId: uid, cid: 'cid-auto-nav',
      onSaved: (id, title) => saved.push([id, title]),
      onDeleted: (id) => deletedIds.push(id),
    });
    const created = await run(tool, {
      action: 'create',
      title: 'Nightly digest',
      content: 'Summarize the day.',
      schedule: { type: 'daily', hour: 22, minute: 0 },
    });
    expect(created.ok).toBe(true);
    expect(saved).toEqual([[created.taskId, 'Nightly digest']]);
    expect((await run(tool, { action: 'update', task_id: created.taskId, title: 'Updated digest' })).ok).toBe(true);
    expect(saved).toEqual([[created.taskId, 'Nightly digest'], [created.taskId, 'Updated digest']]);
    const before = saved.slice();
    await run(tool, { action: 'get', task_id: created.taskId });
    expect((await run(tool, { action: 'update', task_id: 'missing', title: 'Rejected' })).isError).toBe(true);

    expect(deletedIds).toEqual([]);

    expect((await run(tool, { action: 'delete', task_id: 'missing' })).isError).toBe(true);
    expect(deletedIds).toEqual([]);
    const deleted = await run(tool, { action: 'delete', task_id: created.taskId });
    expect(deleted.ok).toBe(true);
    expect(saved).toEqual(before);
    expect(deletedIds).toEqual([created.taskId]);
  });

  it('binds an automation to the conversation that created it, and an edit from elsewhere leaves that binding alone', async () => {
    const creating = createTool({ userId: uid, cid: 'cid-created-here' });
    const created = await run(creating, { action: 'create', ...draft });
    expect(created.ok).toBe(true);
    expect((await tasks.getTask(uid, created.taskId))?.conversation_id).toBe('cid-created-here');
    // The binding is host bookkeeping: the model-facing task view is unchanged.
    expect(created.task).not.toHaveProperty('conversation_id');
    expect((await run(creating, { action: 'get', task_id: created.taskId })).task).not.toHaveProperty('conversation_id');

    const elsewhere = createTool({ userId: uid, cid: 'cid-other-chat' });
    expect((await run(elsewhere, { action: 'update', task_id: created.taskId, title: 'Renamed' })).ok).toBe(true);
    expect((await tasks.getTask(uid, created.taskId))?.conversation_id).toBe('cid-created-here');
    // A host with no conversation saves an unbound automation, like the Auto editor.
    const unbound = await run(createTool({ userId: uid }), { action: 'create', ...draft });
    expect(await tasks.getTask(uid, unbound.taskId)).not.toHaveProperty('conversation_id');
  });

  it('keeps scoped and global automation creation independent across rejection, edit and deletion', async () => {
    const scoped = createTool({ userId: uid, projectId: pid });
    const created = await run(scoped, { action: 'create', ...draft });
    expect(created.ok).toBe(true);
    const byUser = await tasks.createTask(uid, draft as never);
    expect(byUser.ok).toBe(true);
    const unscoped = createTool({ userId: uid });
    const globalCreate = await run(unscoped, { action: 'create', ...draft });
    expect(globalCreate.ok).toBe(true);
    const refused = await run(unscoped, { action: 'create', ...draft, project_id: 'p_missing' });
    expect(refused.isError).toBe(true);
    // Reading and editing are not creations; neither is a rejected input.
    await run(scoped, { action: 'update', task_id: created.taskId, title: 'Renamed' });
    await run(scoped, { action: 'delete', task_id: created.taskId });
    await run(unscoped, { action: 'delete', task_id: (byUser as { task: { id: string } }).task.id });
    // A well-formed id with no record behind it reaches the delete; a malformed
    // one is rejected by validation before it, like `missing` above.
    await run(unscoped, { action: 'delete', task_id: tasks.allocateDraftTaskId() });
    await run(scoped, { action: 'create', content: draft.content });

    expect((await run(scoped, { action: 'get', task_id: created.taskId })).isError).toBe(true);
    expect((await run(unscoped, { action: 'get', task_id: globalCreate.taskId })).task).toMatchObject({ content: draft.content, schedule: draft.schedule });
  });

  it('pages filtered summaries and retrieves complete long content without changing saved schedules', async () => {
    const tool = createTool({ userId: uid, projectId: pid });
    expect(await run(tool, { action: 'list' })).toMatchObject({ tasks: [], total: 0, next_offset: null });
    const content = '自动化详细说明'.repeat(1000);
    const saved = [];
    for (let i = 0; i < 75; i++) {
      const created = await tasks.createTask(uid, { ...draft, content, title: `${i}-${'长'.repeat(180)}`, schedule: draft.schedule as any, end_condition: { type: 'count', max_runs: 4 }, project_id: pid, enabled: i % 2 === 0 });
      if (!created.ok) throw new Error('fixture failed');
      saved.push(created.task);
    }
    const directoryReads = vi.spyOn(nativeFs, 'readdirSync');
    syncBuiltinESMExports();
    let first: Awaited<ReturnType<typeof run>>;
    try {
      first = await run(tool, { action: 'list' });
      const scans = new Map<string, number>();
      for (const [directory] of directoryReads.mock.calls) {
        const key = String(directory);
        if (path.basename(key) === 'auto_tasks') scans.set(key, (scans.get(key) || 0) + 1);
      }
      // Reading a saved collection must not rediscover every task directory
      // for each record. Keep real storage, content and scope checks below.
      expect(scans.size).toBeGreaterThan(0);
      expect([...scans.values()].every(count => count === 1)).toBe(true);
    } finally { directoryReads.mockRestore(); syncBuiltinESMExports(); }
    expect(first.tasks).toHaveLength(20);
    expect(first).toMatchObject({ total: 75, next_offset: 20 });
    const received: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    do {
      const page = await run(tool, { action: 'list', offset, limit: 50, enabled: true });
      expect(page.isError).toBe(false);
      expect(page.total).toBe(38);
      expect(page.tasks.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(33_000);
      for (const item of page.tasks) {
        expect(item.enabled).toBe(true);
        expect(item).toMatchObject({ end_condition: { type: 'count', max_runs: 4 }, scheduled_run_count: 0 });
        expect(item).not.toHaveProperty('content');
        expect(item).not.toHaveProperty('message_parts');
        expect(item.content_preview).toBe(content.slice(0, 200));
      }
      received.push(...page.tasks.map((task: any) => task.id));
      if (page.next_offset !== null) expect(page.next_offset).toBe(offset + page.tasks.length);
      offset = page.next_offset;
      expect(++pages).toBeLessThan(5);
    } while (offset !== null);
    expect(pages).toBeGreaterThan(1); // Byte ceiling, even though the count is below 50.
    expect(new Set(received).size).toBe(38);
    expect(new Set(received)).toEqual(new Set(saved.filter(task => task.enabled).map(task => task.id)));
    expect(await run(tool, { action: 'list', enabled: false, offset: 37 })).toMatchObject({ tasks: [], total: 37, next_offset: null });
    expect(await run(tool, { action: 'list', offset: 999 })).toMatchObject({ tasks: [], total: 75, next_offset: null });
    const defaultPage = await run(tool, { action: 'list', offset: 2, enabled: false });
    for (const limit of [-1, 0, 51, 1000]) {
      expect(await run(tool, { action: 'list', offset: 2, enabled: false, limit })).toEqual(defaultPage);
    }
    const detail = await run(tool, { action: 'get', task_id: saved[0].id });
    expect(detail.task.content).toBe(content);
    expect(detail.task).not.toHaveProperty('device_id');
    expect(await tasks.getTask(uid, saved[0].id)).toEqual(saved[0]);
    await tasks.deleteTask(uid, saved[0].id);
    expect(await run(tool, { action: 'get', task_id: saved[0].id })).toMatchObject({ isError: true, error: 'task_not_found' });
  });

  it('creates, partially edits, pauses, resumes, and deletes a project schedule without claiming execution', async () => {
    const tool = createTool({ userId: uid, projectId: pid, cid: 'current-chat' });
    expect((tool.inputSchema as any).properties).not.toHaveProperty('project_id');
    const created = await run(tool, { action: 'create', ...draft });
    expect(created).toMatchObject({ ok: true, kind: 'created', task: { project_id: pid, enabled: false } });
    const id = created.taskId;
    expect(await tasks.getTask(uid, id)).not.toHaveProperty('last_run_at');
    const edited = await run(tool, { action: 'update', task_id: id, title: 'Morning report' });
    expect(edited).toMatchObject({ ok: true });
    expect(edited.task).not.toHaveProperty('catch_up_since');
    expect((await run(tool, { action: 'get', task_id: id })).task).not.toHaveProperty('catch_up_since');
    expect(await tasks.getTask(uid, id)).toMatchObject({ title: 'Morning report', content: draft.content, schedule: draft.schedule });
    expect(await run(tool, { action: 'enable', task_id: id })).toMatchObject({ ok: true, task: { enabled: true } });
    expect(await run(tool, { action: 'disable', task_id: id })).toMatchObject({ ok: true, task: { enabled: false } });
    expect(await run(tool, { action: 'list' })).toMatchObject({ ok: true, tasks: [{ id }], next_offset: null });
    expect(await run(tool, { action: 'delete', task_id: id })).toMatchObject({ ok: true });
    expect(await tasks.getTask(uid, id)).toBeNull();
  });

  it('rejects foreign and global ids, scope overrides, malformed fields, and stale project ownership', async () => {
    const tool = createTool({ userId: uid, projectId: pid });
    const foreign = await tasks.createTask(uid, { ...draft, schedule: draft.schedule as any, project_id: other });
    const global = await tasks.createTask(uid, { ...draft, schedule: draft.schedule as any });
    const otherUser = await tasks.createTask('other-user', { ...draft, schedule: draft.schedule as any });
    if (!foreign.ok || !global.ok || !otherUser.ok) throw new Error('fixture failed');
    for (const [owner, id] of [[uid, foreign.task.id], [uid, global.task.id], ['other-user', otherUser.task.id]]) {
      for (const action of ['get', 'update', 'delete', 'enable', 'disable']) {
        expect((await run(tool, { action, task_id: id, ...(action === 'update' ? { title: 'forbidden' } : {}) })).isError).toBe(true);
      }
      expect(await tasks.getTask(owner, id)).toMatchObject({ content: draft.content, enabled: false });
    }
    for (const args of [
      { action: 'create', ...draft, project_id: other },
      { action: 'create', ...draft, project_id: null },
      { action: 'create', ...draft, userId: 'foreign' },
      { action: 'create', ...draft, schedule: { type: 'daily', hour: 24, minute: 0 } },
      { action: 'create', content: draft.content },
      { action: 'list', limit: 1.5 },
      { action: 'list', limit: '20' },
      { action: 'list', offset: -1 },
      { action: 'list', offset: Number.MAX_SAFE_INTEGER + 1 },
      { action: 'list', enabled: 'false' },
      { action: 'list', task_id: global.task.id },
      { action: 'get', task_id: global.task.id, offset: 0 },
      { action: 'get' },
    ]) expect((await run(tool, args)).isError).toBe(true);
    expect(await tasks.listTasks(uid, { projectId: pid })).toEqual([]);
    const created = await run(tool, { action: 'create', ...draft });
    await tasks.updateTask(uid, created.taskId, { project_id: other });
    expect((await run(tool, { action: 'enable', task_id: created.taskId })).isError).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ project_id: other, enabled: false });
  });

  it('binds the legacy Commander mutation path and enforces write scope inside storage locks', async () => {
    const created = await tasks.applyAutoTaskMutation(uid, { action: 'create', updates: draft as any }, { projectId: pid });
    expect(created.task?.project_id).toBe(pid);
    const id = created.taskId!;
    expect((await tasks.updateTask(uid, id, { title: 'forbidden' }, other)).ok).toBe(false);
    expect((await tasks.setTaskEnabled(uid, id, true, other)).ok).toBe(false);
    expect((await tasks.deleteTask(uid, id, other)).ok).toBe(false);
    expect((await tasks.applyAutoTaskMutation(uid, { action: 'update', taskId: id, updates: { project_id: null } as any }, { projectId: pid })).ok).toBe(false);
    expect(await tasks.getTask(uid, id)).toMatchObject({ project_id: pid, content: draft.content, enabled: false });
  });

  it('binds global automation CRUD and rejects project IDs even at the locked storage boundary', async () => {
    const tool = createTool({ userId: uid, projectId: null });
    const foreign = await tasks.createTask(uid, { ...draft, schedule: draft.schedule as any, project_id: pid });
    if (!foreign.ok) throw new Error('fixture failed');
    const created = await run(tool, { action: 'create', ...draft });
    expect(created.ok).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).not.toHaveProperty('project_id');
    expect((await run(tool, { action: 'list' })).tasks.map((t: any) => t.id)).toEqual([created.taskId]);
    for (const action of ['get', 'update', 'enable', 'disable', 'delete']) {
      expect((await run(tool, { action, task_id: foreign.task.id, ...(action === 'update' ? { title: 'forbidden' } : {}) })).isError).toBe(true);
      expect(await tasks.getTask(uid, foreign.task.id)).toEqual(foreign.task);
    }
    expect((await run(tool, { action: 'create', ...draft, project_id: pid })).isError).toBe(true);
    expect((await tasks.updateTask(uid, foreign.task.id, { title: 'forbidden' }, null)).ok).toBe(false);
    expect((await tasks.setTaskEnabled(uid, foreign.task.id, true, null)).ok).toBe(false);
    expect((await tasks.deleteTask(uid, foreign.task.id, null)).ok).toBe(false);
    expect((await tasks.updateTask(uid, created.taskId, { project_id: pid }, null)).ok).toBe(false);
    expect(await tasks.getTask(uid, foreign.task.id)).toEqual(foreign.task);
    expect((await run(tool, { action: 'update', task_id: created.taskId, title: 'Global report' })).ok).toBe(true);
    expect((await run(tool, { action: 'enable', task_id: created.taskId })).ok).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ title: 'Global report', enabled: true });
    expect((await run(tool, { action: 'disable', task_id: created.taskId })).ok).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toMatchObject({ enabled: false });
    expect((await run(tool, { action: 'delete', task_id: created.taskId })).ok).toBe(true);
    expect(await tasks.getTask(uid, created.taskId)).toBeNull();
  });

  it('reports a storage failure without exposing private error content', async () => {
    const privateText = 'PRIVATE_AUTOMATION_CONTENT_71';
    const list = vi.spyOn(tasks, 'listTasks').mockRejectedValueOnce(new Error(privateText));
    logProbe.warn.mockClear();
    try {
      expect(await run(createTool({ userId: uid }), { action: 'list' }))
        .toMatchObject({ ok: false, isError: true, error: 'automation operation failed' });
      expect(logProbe.warn).toHaveBeenCalledWith('automation tool operation failed', expect.objectContaining({
        error: expect.any(Object),
      }));
      expect(JSON.stringify(logProbe.warn.mock.calls)).not.toContain(privateText);
    } finally { list.mockRestore(); }
  });

  it.each(['update', 'enable', 'disable', 'delete'] as const)(
    'keeps a concurrent move to a project when an older automation %s arrives',
    async action => {
      const enabled = action === 'disable';
      const created = await run(createTool({ userId: uid }), { action: 'create', ...draft, enabled });
      expect(created.ok).toBe(true);
      const id = created.taskId;
      const getTask = tasks.getTask;
      const read = vi.spyOn(tasks, 'getTask').mockImplementationOnce(async (userId, taskId) => {
        const before = await getTask(userId, taskId);
        expect((await tasks.updateTask(uid, id, { project_id: pid })).ok).toBe(true);
        return before;
      });
      try {
        const result = await run(createTool({ userId: uid }), {
          action, task_id: id, ...(action === 'update' ? { title: 'Stale title' } : {}),
        });
        expect(result).toMatchObject({ ok: false, isError: true, error: 'not_found' });
        expect(await getTask(uid, id)).toMatchObject({ project_id: pid, enabled, content: draft.content });
        expect((await getTask(uid, id))?.title).not.toBe('Stale title');
      } finally { read.mockRestore(); }
    });

  it('lets unbound Commander read every project\'s automations but change only global ones and a project it just created', async () => {
    // Plan §6, second phase R3: outside a project, another project's
    // automations are read-only; that project's own conversations change them.
    const chats = await import('../../../src/main/features/chats');
    const filing = await import('../../../src/main/features/conversation_filing');
    const here = (await chats.createConversation(uid, { title: 'Outside' })).conversation_id;
    const tool = createTool({ userId: uid, cid: here });
    const existing = await tasks.applyAutoTaskMutation(uid, { action: 'create', updates: draft as any }, { projectId: pid });
    const id = existing.taskId!;
    const global = await run(tool, { action: 'create', ...draft });
    expect(global.task).not.toHaveProperty('project_id');
    // Reads cover every scope, as before.
    expect((await run(tool, { action: 'list', project_id: pid })).tasks.map((t: any) => t.id)).toEqual([id]);
    expect((await run(tool, { action: 'list', project_id: null })).tasks.map((t: any) => t.id)).toEqual([global.taskId]);
    expect((await run(tool, { action: 'get', task_id: id })).task).toMatchObject({ id, project_id: pid });
    // Every write that would change another project's automations is refused with the confirmed receipt.
    const readOnly = { ok: false, error: 'project_read_only',
      message: "Another project's automations are read-only here; changing them requires a conversation in that project." };
    for (const request of [
      { action: 'create', ...draft, project_id: pid },
      { action: 'update', task_id: id, title: 'Renamed' },
      { action: 'update', task_id: id, project_id: null },
      { action: 'enable', task_id: id },
      { action: 'disable', task_id: id },
      { action: 'delete', task_id: id },
      { action: 'update', task_id: global.taskId, project_id: other },
    ]) {
      const result = await tool.execute(request as any, {} as any);
      expect(result.isError, JSON.stringify(request)).toBe(true);
      expect(JSON.parse(result.content as string), JSON.stringify(request)).toEqual(readOnly);
    }
    expect(await tasks.getTask(uid, id)).toMatchObject({ project_id: pid, content: draft.content, enabled: false });
    expect(await tasks.getTask(uid, global.taskId)).not.toHaveProperty('project_id');
    // Global automations stay editable.
    expect((await run(tool, { action: 'update', task_id: global.taskId, title: 'Global report' })).task.title).toBe('Global report');
    // A project this conversation just created can be scheduled in the same turn, as with its to-dos.
    const createdHere = await filing.fileConversationUnderNewProject(uid, here, 'Launch', { moveNow: false, uniquifyName: true, origin: 'agent' });
    if (!createdHere.ok) throw new Error('filing fixture failed');
    const fresh = createdHere.result.project.project_id;
    expect(filing.pendingCreatedProjectId(uid, here)).toBe(fresh);
    const scheduled = await run(tool, { action: 'create', ...draft, project_id: fresh });
    expect(scheduled.task.project_id).toBe(fresh);
    expect((await run(tool, { action: 'update', task_id: scheduled.taskId, title: 'Launch report' })).task.title).toBe('Launch report');
    expect((await run(tool, { action: 'update', task_id: global.taskId, project_id: fresh })).task.project_id).toBe(fresh);
    const movedBack = await run(tool, { action: 'update', task_id: global.taskId, project_id: null });
    expect(movedBack.ok).toBe(true);
    expect(movedBack.task).not.toHaveProperty('project_id');
  });
});
