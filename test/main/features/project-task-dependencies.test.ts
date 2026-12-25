import { expect, it } from 'vitest';
import { writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createProjectTasksTool } from '../../../src/core-agent/src/tools/project-tasks-tool';
import { createProjectTasksHandler } from '../../../src/main/features/project_tasks_tool_handler';
import { activateUser } from '../../../src/main/features/users';
import { createProject } from '../../../src/main/features/projects';
import { completeTask, getTask } from '../../../src/main/features/project_tasks';

const uid = 'dependency-reader';
const satisfied = expect.stringMatching(/^Satisfied\..*including any required reviews\..*own requirements still apply/);
const blocked = expect.stringMatching(/^Blocked\..*unfinished or unavailable/);
async function setup(name: string) {
  activateUser(uid);
  const result = await createProject(uid, name);
  if (!result.ok) throw new Error('Could not create test project');
  const pid = result.project.project_id;
  const tool = createProjectTasksTool(createProjectTasksHandler(uid, pid, 'test', new Map(), { actorId: 'commander' }));
  const call = async (input: Record<string, unknown>) => {
    const output = await tool.execute(input, { state: {} });
    const body = JSON.parse(output.content);
    expect(body.ok).toBe(true);
    return body;
  };
  const first = (await call({ action: 'create', content: 'Review the risk table' })).task.id;
  const second = (await call({ action: 'create', content: 'Check the figures' })).task.id;
  const next = (await call({ action: 'create', content: 'Submit the summary for review', depends_on: [first, second] })).task.id;
  return { pid, call, first, second, next };
}

it('uses current status across filters and pages without changing the dependent task or its own review', async () => {
  const { pid, call, first, second, next } = await setup('Review workflow');
  const get = async () => (await call({ action: 'get', task_id: next })).task;
  const page = async () => (await call({ action: 'list', status: 'todo', limit: 1 })).tasks;
  expect((await call({ action: 'get', task_id: first })).task).not.toHaveProperty('dependency_check');
  expect(await get()).toMatchObject({ dependency_check: blocked });
  await call({ action: 'update', task_id: first, status: 'review', note: 'Waiting for review' });
  await call({ action: 'complete', task_id: second, note: 'Waiting for review' });
  expect(await page()).toMatchObject([{ id: next, dependency_check: blocked }]);
  const all = await call({ action: 'list' });
  const offset = all.tasks.findIndex((t: { id: string }) => t.id === next);
  const single = await call({ action: 'list', offset, limit: 1 });
  expect(single.tasks).toMatchObject([{ id: next, dependency_check: blocked }]);
  expect(single.total).toBe(3);
  expect((await completeTask(uid, pid, first, 'user')).ok).toBe(true);
  expect(await page()).toMatchObject([{ id: next, dependency_check: satisfied }]);
  expect(await get()).toMatchObject({ status: 'todo', dependency_check: satisfied });
  expect(await getTask(uid, pid, first)).toMatchObject({ status: 'done', note: 'Waiting for review' });
  expect(await getTask(uid, pid, next)).not.toHaveProperty('dependency_check');
  const agent = createProjectTasksHandler(uid, pid, 'test', new Map(), { actorId: 'another-agent' });
  expect((await agent.get(next)).task).not.toHaveProperty('dependency_check');
  const submitted = await call({ action: 'update', task_id: next, status: 'review' });
  expect(submitted.task).toMatchObject({ status: 'review', dependency_check: satisfied });
  expect(await get()).toMatchObject({ status: 'review', dependency_check: satisfied });
  await call({ action: 'update', task_id: second, status: 'progress' });
  expect(await get()).toMatchObject({ status: 'review', dependency_check: blocked });
});

it('blocks unreadable prerequisites but resolves a confirmed deletion on the next read', async () => {
  const { pid, call, first, second, next } = await setup('Dependency recovery');
  await call({ action: 'complete', task_id: second });
  const file = join(process.env.ORKAS_WORKSPACE_ROOT!, uid, 'cloud', 'projects', pid, 'tasks', first + '.json');
  await writeFile(file, '{');
  const check = async (expected: typeof satisfied) => {
    const list = await call({ action: 'list', status: 'todo' });
    expect(list.tasks).toMatchObject([{ id: next, dependency_check: expected }]);
    expect((await call({ action: 'get', task_id: next })).task.dependency_check).toEqual(expected);
  };
  await check(blocked);
  await unlink(file);
  await check(satisfied);
});
