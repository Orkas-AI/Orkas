import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The `todo_tasks` runner handler must resolve `owner` (an agent display
 * NAME per the tool contract) against the project's BOUND agents before
 * persisting: `owner_agent_id` gets populated (stable across rename) and an
 * unknown / unbound owner fails closed listing the valid owners. The store
 * itself only validates an already-resolved id (project_tasks.ts contract:
 * "name→id resolution lives with the caller").
 *
 * We capture the REAL handler runner.ts builds by mocking the tool factory it
 * dynamically imports; buildRunner may fail later (no real provider in tests)
 * — the capture happens before that and is all we need.
 */

const captured = vi.hoisted(() => ({ handler: null as any }));

vi.mock('../../../../src/core-agent/src/tools/project-tasks-tool', () => ({
  createProjectTasksTool: (handler: any, _opts: any) => {
    captured.handler = handler;
    return {
      name: 'todo_tasks',
      description: 'stub',
      inputSchema: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ content: '{}' }),
    };
  },
}));

let tmpDir: string;
let prevWs: string | undefined;
let prevKey: string | undefined;
const TEST_UID = 'uTasksOwner';
const BOUND_ID = 'aaa111bbb222';
const BOUND_NAME = 'Backend Dev';
const UNBOUND_ID = 'ccc333ddd444';
const UNBOUND_NAME = 'Reviewer';

function seedAgent(paths: any, id: string, name: string) {
  const dir = paths.agentDir(TEST_UID, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: id, name,
    description: 'agent', workflow: 'work',
    created_at: 't', updated_at: 't',
  }));
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-tasks-owner-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  // Let buildRunner pass its auth gate without a configured entry.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
  captured.handler = null;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = prevKey;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function setupHandler(global = false): Promise<{ pid: string; projectTasks: any }> {
  const paths = await import('../../../../src/main/paths');
  seedAgent(paths, BOUND_ID, BOUND_NAME);
  seedAgent(paths, UNBOUND_ID, UNBOUND_NAME);
  const projects = await import('../../../../src/main/features/projects');
  const created = await projects.createProject(TEST_UID, 'Owner resolution');
  if (!created.ok) throw new Error('project setup failed');
  const pid = created.project.project_id;
  await projects.addAgentBinding(TEST_UID, pid, BOUND_ID);

  const state = await import('../../../../src/main/features/group_chat/state');
  const cid = 'c0ffee000001';
  const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
  // buildRunner may fail after the tool-injection phase (no usable model in
  // the test env) — the handler capture happens before that.
  await buildRunner({
    sessionId: state.buildGconvSessionId(cid),
    userId: TEST_UID,
    cid,
    projectId: global ? undefined : pid,
  }).catch(() => {});
  if (!captured.handler) throw new Error('todo_tasks handler was not captured from buildRunner');
  const projectTasks = await import('../../../../src/main/features/project_tasks');
  return { pid: global ? '' : pid, projectTasks };
}

describe('runner › todo_tasks owner resolution', () => {
  it.each([false, true])('does not write after the caller stopped waiting (global=%s)', async global => {
    const { pid, projectTasks } = await setupHandler(global);
    const task = await projectTasks.createTask(TEST_UID, pid, { content: 'Keep the original work' });
    if (!task.ok) throw new Error('task fixture failed');
    const controller = new AbortController(); controller.abort();
    const { createProjectTasksHandler } = await import('../../../../src/main/features/project_tasks_tool_handler');
    const handler = createProjectTasksHandler(TEST_UID, pid, 'cancelled-call', new Map(), {}, {}, undefined, undefined, controller.signal);
    for (const operation of [
      () => handler.create({ content: 'Late work' }),
      () => handler.update(task.task.id, { content: 'Late replacement' }),
      () => handler.complete(task.task.id),
    ]) await expect(operation()).rejects.toThrow('E_BRIDGE_CALL_CANCELLED');
    expect(await projectTasks.listTasks(TEST_UID, pid)).toEqual([task.task]);
  }, 30_000);

  it.each([false, true])('keeps reserved Commander ownership available without a roster entry (global=%s)', async global => {
    const { pid, projectTasks } = await setupHandler(global);
    const created = await captured.handler.create({ content: 'Continue the authorized task', owner: 'Commander' });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const expectedOwner = { owner_agent: 'Commander', owner_agent_id: 'commander' };
    expect(await projectTasks.getTask(TEST_UID, pid, created.task.id)).toMatchObject(expectedOwner);

    expect((await captured.handler.update(created.task.id, { owner: BOUND_NAME })).ok).toBe(true);
    expect((await captured.handler.update(created.task.id, { owner: 'commander', status: 'progress' })).ok).toBe(true);
    expect(await projectTasks.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ ...expectedOwner, status: 'progress' });

    // A reserved actor must not let a stale handler write after an account switch.
    (await import('../../../../src/main/features/users')).activateUser('another-owner-account');
    expect(await captured.handler.update(created.task.id, { owner: 'Commander', status: 'done' }))
      .toEqual({ ok: false, error: 'account_changed' });
    expect(await projectTasks.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ ...expectedOwner, status: 'progress' });
  }, 30_000);

  it('assigns and reassigns global tasks to enabled account agents by name or id', async () => {
    const { pid, projectTasks } = await setupHandler(true);
    const created = await captured.handler.create({ title: 'Global work', owner: 're viewer' });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect((await projectTasks.listTasks(TEST_UID, pid))[0]).toMatchObject({
      owner_agent_id: UNBOUND_ID, owner_agent: UNBOUND_NAME,
    });
    const updated = await captured.handler.update(created.task.id, { owner: BOUND_ID });
    expect(updated.ok, JSON.stringify(updated)).toBe(true);
    expect((await projectTasks.listTasks(TEST_UID, pid))[0]).toMatchObject({
      owner_agent_id: BOUND_ID, owner_agent: BOUND_NAME,
    });
  }, 30_000);

  it('rejects unknown, disabled and other-account global owners without a write', async () => {
    const { pid, projectTasks } = await setupHandler(true);
    const agents = await import('../../../../src/main/features/agents');
    agents.setAgentEnabledForActiveUser(UNBOUND_ID, false);
    for (const owner of ['Nonexistent', UNBOUND_NAME, UNBOUND_ID]) {
      expect((await captured.handler.create({ title: 'Rejected work', owner })).ok).toBe(false);
    }
    const users = await import('../../../../src/main/features/users');
    users.activateUser('another-owner-account');
    expect((await captured.handler.create({ title: 'Wrong account', owner: BOUND_NAME })).ok).toBe(false);
    expect(await projectTasks.listTasks(TEST_UID, pid)).toHaveLength(0);
  }, 30_000);

  it('create with an owner display name resolves and persists owner_agent_id', async () => {
    const { pid, projectTasks } = await setupHandler();

    const r = await captured.handler.create({ title: 'Implement retries', owner: BOUND_NAME });
    expect(r.ok, JSON.stringify(r)).toBe(true);

    const tasks = await projectTasks.listTasks(TEST_UID, pid);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].owner_agent).toBe(BOUND_NAME);
    expect(tasks[0].owner_agent_id).toBe(BOUND_ID);
  }, 30_000);

  it('owner name matching is space/case-insensitive (dispatch-target normalization)', async () => {
    const { pid, projectTasks } = await setupHandler();

    const r = await captured.handler.create({ title: 'Ship it', owner: 'backenddev' });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const tasks = await projectTasks.listTasks(TEST_UID, pid);
    expect(tasks[0].owner_agent_id).toBe(BOUND_ID);
  }, 30_000);

  it('an unknown owner is rejected with the valid-owner list (fail closed)', async () => {
    const { pid, projectTasks } = await setupHandler();
    const r = await captured.handler.create({ title: 'Orphan work', owner: 'Nonexistent' });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('Nonexistent');
    expect(String(r.error)).toContain(BOUND_NAME); // lists the valid owners
    // A name that is no Agent in this account gets no "add it" path.
    expect(r.hint).toBeUndefined();
    expect(String(r.error)).toMatch(/^unknown owner "Nonexistent"/);
    expect(await projectTasks.listTasks(TEST_UID, pid)).toHaveLength(0);
  }, 30_000);

  it('an existing but UNBOUND agent is rejected as owner', async () => {
    const { pid, projectTasks } = await setupHandler();
    const r = await captured.handler.create({ title: 'Cross-project work', owner: UNBOUND_NAME });
    expect(r.ok).toBe(false);
    // 2026-11-10 trace: a bare refusal led Commander to ask the user to add the
    // Agents as project participants (an invitation). Name the real add path.
    expect(r.hint).toMatch(/^This Agent is not added to this Project\./);
    // The refusal leads with the fact (a live rerun read "unknown owner" as "no such Agent").
    expect(String(r.error)).toMatch(/^owner "Reviewer" is an existing Agent that is not added to this Project yet/);
    expect(String(r.error)).not.toContain('unknown owner');
    expect(String(r.error)).toContain(BOUND_NAME);
    expect(r.hint).toContain('project_setup action add_agents');
    // Live reruns added Agents only after loading the deferred tool; the group comes from the catalog.
    const { getToolCatalogEntry } = await import('../../../../src/main/model/core-agent/tool-catalog');
    const group = getToolCatalogEntry('project_setup')?.loadGroups?.[0];
    expect(group).toBeTruthy();
    expect(r.hint).toContain(`call tool_load with group "${group}" first`);
    expect(await projectTasks.listTasks(TEST_UID, pid)).toHaveLength(0);

    const byId = await captured.handler.create({ title: 'Cross-project work', owner: UNBOUND_ID });
    expect(byId).toMatchObject({ ok: false, hint: r.hint });
  }, 30_000);

  it('update with an owner name also resolves to the bound id; unknown update owner is rejected', async () => {
    const { pid, projectTasks } = await setupHandler();

    const created = await captured.handler.create({ title: 'Unowned task' });
    expect(created.ok).toBe(true);
    const tid = created.task.id;

    const updated = await captured.handler.update(tid, { owner: BOUND_NAME });
    expect(updated.ok, JSON.stringify(updated)).toBe(true);
    const tasks = await projectTasks.listTasks(TEST_UID, pid);
    expect(tasks[0].owner_agent_id).toBe(BOUND_ID);

    const rejected = await captured.handler.update(tid, { owner: 'Nobody' });
    expect(rejected.ok).toBe(false);
    expect(rejected.hint).toBeUndefined();
    const unbound = await captured.handler.update(tid, { owner: UNBOUND_NAME });
    expect(unbound.ok).toBe(false);
    expect(unbound.hint).toContain('project_setup action add_agents');
    // Owner unchanged after the rejected update.
    const after = await projectTasks.listTasks(TEST_UID, pid);
    expect(after[0].owner_agent_id).toBe(BOUND_ID);
  }, 30_000);
});
