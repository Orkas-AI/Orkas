import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createCrossSessionMemoryTool, type MemoryTier } from '../../../../src/core-agent/src/tools/memory-tool';
import { createProjectInstructionsTool } from '../../../../src/core-agent/src/tools/project-instructions-tool';
import { createProjectTasksTool } from '../../../../src/core-agent/src/tools/project-tasks-tool';

vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() {
    yield { type: 'final', text: '' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
}));

let tmpDir: string;
let prevWs: string | undefined;
const UID = 'u-project-state-tools';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-project-state-tools-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (prevWs === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function setupProjectStateTools() {
  const [projects, memory, projectTasks] = await Promise.all([
    import('../../../../src/main/features/projects'),
    import('../../../../src/main/features/memory'),
    import('../../../../src/main/features/project_tasks'),
  ]);
  const created = await projects.createProject(UID, 'Tool integration');
  if (!created.ok) throw new Error(`create failed: ${created.error}`);
  const pid = created.project.project_id;
  const memoryScope = (tier: MemoryTier) => tier === 'project' ? { project: pid } as const : 'memory' as const;

  const instructionsTool = createProjectInstructionsTool({
    edit: (oldText, newText) => projects.editProjectInstructions(UID, pid, oldText, newText),
  });
  const memoryHandler = {
    batch: (tier: MemoryTier, revision: unknown, operations: unknown) => memory.applyMemoryBatch(UID, memoryScope(tier), revision, operations),
    add: (tier: MemoryTier, content: string) => memory.addEntry(UID, memoryScope(tier), content),
    replace: (tier: MemoryTier, oldText: string, content: string) => memory.replaceEntry(UID, memoryScope(tier), oldText, content),
    remove: (tier: MemoryTier, oldText: string) => memory.removeEntry(UID, memoryScope(tier), oldText),
    list: (tier: MemoryTier) => memory.listEntries(UID, memoryScope(tier)),
  };
  const memoryTool = createCrossSessionMemoryTool(memoryHandler, { includeProjectTier: true });
  const tasksTool = createProjectTasksTool({
    async list() {
      const tasks = await projectTasks.listTasks(UID, pid);
      return { ok: true, tasks: tasks.map(projectTasks.taskView), progress: projectTasks.computeProgress(tasks) };
    },
    async create(input) {
      const result = await projectTasks.createTask(UID, pid, {
        content: input.content,
        status: input.status,
        owner_agent: input.owner,
        created_by: 'Commander',
      });
      return result.ok
        ? { ok: true, task: projectTasks.taskView(result.task) }
        : { ok: false, error: result.error };
    },
    async update(taskId, patch) {
      const result = await projectTasks.updateTask(UID, pid, taskId, {
        content: patch.content,
        status: patch.status,
        owner_agent: patch.owner,
      });
      return result.ok
        ? { ok: true, task: projectTasks.taskView(result.task) }
        : { ok: false, error: result.error };
    },
    async complete(taskId) {
      const result = await projectTasks.completeTask(UID, pid, taskId);
      return result.ok
        ? { ok: true, task: projectTasks.taskView(result.task) }
        : { ok: false, error: result.error };
    },
  });
  return { projects, memory, projectTasks, pid, instructionsTool, memoryHandler, memoryTool, tasksTool };
}

describe('project state tools → durable feature stores', () => {
  it.each(['private', 'global'])('replays the pause-time same-status tool call without mutating %s tasks', async scope => {
    const { projectTasks, pid: projectId } = await setupProjectStateTools();
    const pid = scope === 'private' ? projectId : '';
    const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
    const storage = await import('../../../../src/main/storage');
    const clock = vi.spyOn(storage, 'nowIso').mockReturnValue('2026-10-23T16:21:17');
    try {
      const created = await projectTasks.createTask(UID, pid, { content: 'Held dependent task' });
      if (!created.ok) throw new Error('task fixture failed');
      const { projectTaskFile, userTaskFile } = await import('../../../../src/main/paths');
      const file = pid ? projectTaskFile(UID, pid, created.task.id) : userTaskFile(UID, created.task.id);
      const bytes = fs.readFileSync(file, 'utf8');
      const events: unknown[] = [];
      projectTasks.onTasksChanged(event => events.push(event));
      clock.mockReturnValue('2026-10-23T16:21:58');
      const tool = createProjectTasksTool(createProjectTasksHandler(UID, pid, 'pause-chat', new Map()), { globalScope: !pid });
      const result = await tool.execute({ action: 'update', task_id: created.task.id, status: 'todo' }, { state: {} });
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.content)).toMatchObject({ ok: true, task: { id: created.task.id, status: 'todo' } });
      expect(await projectTasks.getTask(UID, pid, created.task.id)).toEqual(created.task);
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
      expect(events).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('shows a status the user set in the app through the real list and get, and not the model\'s own', async () => {
    const { projectTasks, pid } = await setupProjectStateTools();
    const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
    const tool = createProjectTasksTool(createProjectTasksHandler(UID, pid, 'approval-chat', new Map()));
    const run = async (input: Record<string, unknown>) => JSON.parse((await tool.execute(input, { state: {} })).content);
    const created = await run({ action: 'create', content: 'Check renewal risk', status: 'review' });
    const id = created.task.id as string;
    expect(created.task).not.toHaveProperty('status_changed_by');

    expect((await projectTasks.decideReview(UID, pid, id, 'approved')).ok).toBe(true);
    expect((await run({ action: 'list' })).tasks).toEqual([
      expect.objectContaining({ id, status: 'done', status_changed_by: 'user' }),
    ]);
    expect((await run({ action: 'get', task_id: id })).task).toMatchObject({ status: 'done', status_changed_by: 'user' });

    const reopened = await run({ action: 'update', task_id: id, status: 'review' });
    expect(reopened.task).toMatchObject({ id, status: 'review' });
    expect(reopened.task).not.toHaveProperty('status_changed_by');
  });



  it('resolves global task owners only from the enabled account registry and rejects scope overrides', async () => {
    const agents = await import('../../../../src/main/features/agents');
    const users = await import('../../../../src/main/features/users');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
    const registry = vi.spyOn(agents, 'listAgentSummaries').mockResolvedValue([
      { agent_id: 'enabled-owner', name: 'Researcher', enabled: true },
      { agent_id: 'disabled-owner', name: 'Disabled', enabled: false },
    ] as any);
    try {
      const tool = createProjectTasksTool(createProjectTasksHandler(UID, '', 'global-chat', new Map()), { globalScope: true });
      const call = async (args: Record<string, unknown>) => tool.execute(args, { state: {} });
      const created = await call({ action: 'create', content: 'Global research', owner: 'Researcher' });
      expect(created.isError).toBeFalsy();
      const id = JSON.parse(created.content).task.id;
      const saved = await tasks.getTask(UID, '', id);
      expect(saved).toMatchObject({ owner_agent_id: 'enabled-owner', owner_agent: 'Researcher' });
      for (const args of [
        { action: 'update', task_id: id, owner: 'Disabled' },
        { action: 'complete', task_id: id, project: 'another-project' },
        { action: 'create', content: 'Forbidden', userId: 'foreign-account' },
      ]) {
        expect((await call(args)).isError).toBe(true);
        expect(await tasks.listTasks(UID, '')).toEqual([saved]);
      }
      users.activateUser('another-account');
      expect((await call({ action: 'update', task_id: id, owner: 'Researcher' })).isError).toBe(true);
      expect(await tasks.getTask(UID, '', id)).toEqual(saved);
    } finally { registry.mockRestore(); }
  });

  it('lets a project to-do name a built-in Agent the project never added as its owner', async () => {
    const agents = await import('../../../../src/main/features/agents');
    const projects = await import('../../../../src/main/features/projects');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
    const created = await projects.createProject(UID, 'Video work');
    if (!created.ok) throw new Error('project fixture failed');
    const pid = created.project.project_id;
    const registry = vi.spyOn(agents, 'listAgentSummaries').mockResolvedValue([
      { agent_id: 'builtin-video', name: 'VideoStudio', source: 'marketplace', seed_source: 'builtin', enabled: true },
      { agent_id: 'custom-outsider', name: 'Outsider', source: 'custom', enabled: true },
    ] as any);
    try {
      const names = new Map([['builtin-video', 'VideoStudio'], ['custom-outsider', 'Outsider']]);
      const tool = createProjectTasksTool(createProjectTasksHandler(UID, pid, 'project-chat', names));
      const call = async (args: Record<string, unknown>) => tool.execute(args, { state: {} });
      const made = await call({ action: 'create', content: 'Cut the pauses', owner: 'VideoStudio' });
      expect(made.isError).toBeFalsy();
      const saved = await tasks.getTask(UID, pid, JSON.parse(made.content).task.id);
      expect(saved).toMatchObject({ owner_agent_id: 'builtin-video', owner_agent: 'VideoStudio' });
      expect((await call({ action: 'update', task_id: saved!.id, owner: 'Outsider' })).isError).toBe(true);
      expect(await tasks.getTask(UID, pid, saved!.id)).toMatchObject({ owner_agent_id: 'builtin-video' });
      expect((await projects.getBindings(UID, pid)).agents).toEqual([]);
    } finally { registry.mockRestore(); }
  });

  it('round-trips instructions, durable memory, and task progress through real handlers', async () => {
    const state = await setupProjectStateTools();
    const ctx = {} as any;

    const instructions = await state.instructionsTool.execute({
      new_text: 'Rule: ship checkout first.\nRule: customer copy is English.',
    }, ctx);
    expect(instructions.isError).toBe(false);
    const reworded = await state.instructionsTool.execute({ old_text: 'is English.', new_text: 'is English or French.' }, ctx);
    expect(reworded.isError).toBe(false);
    expect(state.projects.formatProjectInstructionsForSystemPrompt(UID, state.pid))
      .toContain('Rule: ship checkout first.\nRule: customer copy is English or French.');

    const remembered = await state.memoryTool.execute({
      action: 'add',
      target: 'project',
      content: 'The payment provider is Stripe.',
    }, ctx);
    expect(remembered.isError).toBe(false);
    expect(state.memory.formatForSystemPrompt(UID, undefined, state.pid)).toContain('The payment provider is Stripe.');

    const created = await state.tasksTool.execute({
      action: 'create',
      content: 'Implement webhook retries\nRetry transient failures three times.',
      owner: 'Backend',
    }, ctx);
    expect(created.isError).toBe(false);
    const taskId = JSON.parse(created.content).task.id as string;
    const listed = await state.tasksTool.execute({ action: 'list' }, ctx);
    expect(JSON.parse(listed.content).tasks).toEqual([
      expect.objectContaining({ id: taskId, content: 'Implement webhook retries\nRetry transient failures three times.', status: 'todo' }),
    ]);

    const completed = await state.tasksTool.execute({
      action: 'complete',
      task_id: taskId,
    }, ctx);
    expect(completed.isError).toBe(false);
    const finalStatus = JSON.parse((await state.tasksTool.execute({ action: 'list' }, ctx)).content);
    expect(finalStatus.progress).toMatchObject({ total: 1, done: 1, open: 0 });
    expect(finalStatus.tasks[0]).toMatchObject({ id: taskId, status: 'done' });
  });

  it('enforces sub-agent project-memory read-only mode against the same real store', async () => {
    const state = await setupProjectStateTools();
    state.memory.addEntry(UID, { project: state.pid }, 'Existing durable decision.');
    const tool = createCrossSessionMemoryTool(state.memoryHandler, {
      includeProjectTier: true,
      projectTierReadOnly: true,
    });
    const ctx = {} as any;

    const listed = await tool.execute({ action: 'list', target: 'project' }, ctx);
    expect(listed.isError).toBe(false);
    expect(JSON.parse(listed.content).entries).toEqual(['Existing durable decision.']);

    const rejected = await tool.execute({ action: 'add', target: 'project', content: 'Unauthorized write.' }, ctx);
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain('read-only');
    expect(state.memory.listEntries(UID, { project: state.pid }).entries)
      .toEqual(['Existing durable decision.']);
  });
});

describe('public task member admission', () => {
  it.each(['private', 'global'])('keeps unavailable member operations and fields from mutating %s work', async scope => {
    const { projects, projectTasks } = await setupProjectStateTools();
    const created = await projects.createProject(UID, 'Local assignment boundary');
    if (!created.ok) throw new Error('project fixture failed');
    const pid = scope === 'global' ? '' : created.project.project_id;
    const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
    const scoped = createProjectTasksTool(createProjectTasksHandler(UID, pid, 'scope', new Map()), { globalScope: !pid });
    expect((scoped.inputSchema as any).properties.action.enum).not.toContain('list_members');
    expect((scoped.inputSchema as any).properties).not.toHaveProperty('assignee_uid');
    const before = await projectTasks.listTasks(UID, pid);
    expect((await scoped.execute({ action: 'list_members' }, { state: {} })).isError).toBe(true);
    const result = await scoped.execute({ action: 'create', content: 'Local work', assignee_uid: 'unavailable-member' }, { state: {} });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toContain('unknown task fields: assignee_uid');
    expect(await projectTasks.listTasks(UID, pid)).toEqual(before);
  });
});
