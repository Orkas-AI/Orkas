import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const taskLogs = vi.hoisted(() => [] as unknown[][]);
vi.mock('../../../src/main/logger', () => ({
  createLogger: (scope: string) => Object.fromEntries(
    ['info', 'warn', 'error', 'debug'].map((level) => [level, (...args: unknown[]) => {
      if (scope === 'project-tasks') taskLogs.push([level, ...args]);
    }]),
  ),
}));

// Mock the model client so projects.deleteProject cascade (→ chats.deleteConversation)
// never attempts a real LLM call. Same stub as projects.test.ts.
vi.mock('../../../src/main/model/client', () => ({
  async *streamChatWithModel(_opts: any) {
    yield { type: 'final', text: '' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'uPT';
const BOUND_AGENT = 'a1b2c3d4e5f6';

beforeEach(async () => {
  taskLogs.length = 0;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-ptasks-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  try {
    // Yield between Windows cleanup retries so pending IO can close its
    // handles. Synchronous retries block those callbacks and fail with EPERM.
    await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } finally {
    if (prevWs === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
    else process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  }
});

async function setup() {
  const projects = await import('../../../src/main/features/projects');
  const pt = await import('../../../src/main/features/project_tasks');
  const r = await projects.createProject(TEST_UID, 'P');
  if (!r.ok) throw new Error('createProject failed');
  const pid = r.project.project_id;
  await projects.addAgentBinding(TEST_UID, pid, BOUND_AGENT);
  return { projects, pt, pid };
}

async function installBundledOwner() {
  const { userMarketplaceAgentDir } = await import('../../../src/main/paths');
  const owner_agent_id = '79df9cc89f5f';
  const owner_agent = 'VideoStudio';
  const dir = userMarketplaceAgentDir(TEST_UID, owner_agent_id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: owner_agent_id, name: owner_agent }));
  fs.writeFileSync(path.join(dir, '_install.json'), JSON.stringify({ seed_source: 'builtin' }));
  return { owner_agent_id, owner_agent };
}

function taskFile(pid: string, tid: string): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'projects', pid, 'tasks', `${tid}.json`);
}

function globalTaskFile(tid: string): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'tasks', `${tid}.json`);
}

function globalAttachDir(tid: string): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'task_attachments', tid);
}

describe('project_tasks › createTask', () => {
  it('rejects a disabled built-in owner on new project to-dos and accepts creation once re-enabled', async () => {
    const { pt, pid } = await setup();
    const owner = await installBundledOwner();
    const agents = await import('../../../src/main/features/agents');
    const input = { id: 't_abcdef123456', content: 'Cut the pauses', ...owner };
    const editor = { editorCreate: true };
    agents.setAgentEnabledForActiveUser(owner.owner_agent_id, false);
    expect(await pt.createTask(TEST_UID, pid, input, editor)).toEqual({ ok: false, error: 'agent_disabled' });
    expect(await pt.getTask(TEST_UID, pid, input.id)).toBeNull();

    agents.setAgentEnabledForActiveUser(owner.owner_agent_id, true);
    const created = await pt.createTask(TEST_UID, pid, input, editor);
    expect(created).toMatchObject({ ok: true, alreadyExists: false, task: owner });
    agents.setAgentEnabledForActiveUser(owner.owner_agent_id, false);
    expect(await pt.createTask(TEST_UID, pid, input, editor))
      .toMatchObject({ ok: true, alreadyExists: true, task: owner });
  });
  it('rejects reassignment to a disabled built-in Agent while allowing edits to its existing project to-do', async () => {
    const { pt, pid } = await setup();
    const owner = await installBundledOwner();
    const agents = await import('../../../src/main/features/agents');
    const existing = await pt.createTask(TEST_UID, pid, { content: 'Existing assignment', ...owner });
    const unassigned = await pt.createTask(TEST_UID, pid, { content: 'Unassigned work' });
    if (!existing.ok || !unassigned.ok) throw new Error('To-do fixtures failed');

    agents.setAgentEnabledForActiveUser(owner.owner_agent_id, false);
    expect(await pt.updateTask(TEST_UID, pid, unassigned.task.id, { content: 'Reassigned', ...owner }))
      .toEqual({ ok: false, error: 'agent_disabled' });
    expect(await pt.getTask(TEST_UID, pid, unassigned.task.id)).toEqual(unassigned.task);
    expect(await pt.updateTask(TEST_UID, pid, existing.task.id, { content: 'Revised brief', ...owner }))
      .toMatchObject({ ok: true, task: { content: 'Revised brief', ...owner } });
    expect(await pt.updateTask(TEST_UID, pid, existing.task.id, { owner_agent: '', owner_agent_id: '' }))
      .toMatchObject({ ok: true });
    expect((await pt.getTask(TEST_UID, pid, existing.task.id))?.owner_agent_id).toBeUndefined();
  });
  it('persists a per-task file with a t_ id, default status todo', async () => {
    const { pt, pid } = await setup();
    const r = await pt.createTask(TEST_UID, pid, { content: '  do the thing  ' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.task.id).toMatch(/^t_[a-f0-9]{12}$/);
    expect(r.task.content).toBe('do the thing');
    expect(r.task.status).toBe('todo');
    expect(r.task.created_by).toBe('user');
    const onDisk = JSON.parse(fs.readFileSync(taskFile(pid, r.task.id), 'utf-8'));
    expect(onDisk.id).toBe(r.task.id);
    expect(onDisk.content).toBe('do the thing');
  });

  it('reuses an open task with the same normalized content without changing it', async () => {
    const { pt, pid } = await setup();
    const first = await pt.createTask(TEST_UID, pid, {
      content: 'Ship   Payment Webhook\noriginal detail',
      created_by: 'user',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const before = fs.readFileSync(taskFile(pid, first.task.id), 'utf-8');

    const duplicate = await pt.createTask(TEST_UID, pid, {
      content: '  ship payment webhook  \noriginal detail',
      created_by: 'agent',
    });

    expect(duplicate).toEqual({ ok: true, task: first.task, alreadyExists: true });
    expect(fs.readFileSync(taskFile(pid, first.task.id), 'utf-8')).toBe(before);
    expect((await pt.listTasks(TEST_UID, pid)).map((task) => task.id)).toEqual([first.task.id]);
  });

  it('treats balanced presentation quotes as the same open task content', async () => {
    const { pt, pid } = await setup();
    const first = await pt.createTask(TEST_UID, pid, { content: '本周完成支付 webhook 重试机制' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    for (const quoted of [
      '“本周完成支付 webhook 重试机制”',
      '「本周完成支付 webhook 重试机制」',
      '"本周完成支付 webhook 重试机制"',
    ]) {
      const duplicate = await pt.createTask(TEST_UID, pid, { content: quoted, created_by: 'agent' });
      expect(duplicate).toEqual({ ok: true, task: first.task, alreadyExists: true });
    }
    expect(await pt.listTasks(TEST_UID, pid)).toHaveLength(1);
  });

  it('serializes concurrent same-content creates and allows reuse after completion', async () => {
    const { pt, pid } = await setup();
    const [left, right] = await Promise.all([
      pt.createTask(TEST_UID, pid, { content: 'Concurrent task' }),
      pt.createTask(TEST_UID, pid, { content: 'concurrent   task' }),
    ]);
    expect(left.ok && right.ok).toBe(true);
    if (!left.ok || !right.ok) return;
    expect(left.task.id).toBe(right.task.id);
    expect([left.alreadyExists, right.alreadyExists].sort()).toEqual([false, true]);
    expect((await pt.listTasks(TEST_UID, pid))).toHaveLength(1);

    await pt.completeTask(TEST_UID, pid, left.task.id);
    const reopened = await pt.createTask(TEST_UID, pid, { content: 'CONCURRENT TASK' });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.alreadyExists).toBe(false);
    expect(reopened.task.id).not.toBe(left.task.id);
  });

  it('rejects empty / too-long content, bad status, unknown project', async () => {
    const { pt, pid } = await setup();
    expect((await pt.createTask(TEST_UID, pid, { content: '   ' })).ok).toBe(false);
    const long = await pt.createTask(TEST_UID, pid, { content: 'x'.repeat(pt.TASK_CONTENT_MAX + 5) });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error).toBe('content_too_long');
    const bad = await pt.createTask(TEST_UID, pid, { content: 'ok', status: 'nope' as any });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('bad_status');
    const noproj = await pt.createTask(TEST_UID, 'p_deadbeef0000', { content: 'ok' });
    expect(noproj.ok).toBe(false);
    if (!noproj.ok) expect(noproj.error).toBe('project_not_found');
  });

  it('accepts an owner id that is bound, rejects an unbound one', async () => {
    const { pt, pid } = await setup();
    const ok = await pt.createTask(TEST_UID, pid, { content: 't', owner_agent: 'Researcher', owner_agent_id: BOUND_AGENT });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.task.owner_agent).toBe('Researcher');
      expect(ok.task.owner_agent_id).toBe(BOUND_AGENT);
    }
    const bad = await pt.createTask(TEST_UID, pid, { content: 't2', owner_agent: 'X', owner_agent_id: 'not-bound' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('owner_not_bound');
    // A name-only owner (no id) is tolerated (stored, not bindings-validated).
    const nameOnly = await pt.createTask(TEST_UID, pid, { content: 't3', owner_agent: 'Freeform' });
    expect(nameOnly.ok).toBe(true);
    if (nameOnly.ok) expect(nameOnly.task.owner_agent_id).toBeUndefined();
  });

  it('assigns a project to-do to a built-in Agent the project never added, but still rejects an unadded custom Agent', async () => {
    const { pt, projects, pid } = await setup();
    const paths = await import('../../../src/main/paths');
    const builtinDir = path.join(paths.userMarketplaceAgentsDir(TEST_UID), 'c0ffee000002');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(path.join(builtinDir, 'agent.json'), JSON.stringify({
      agent_id: 'c0ffee000002', name: 'BuiltinStudio', description: 'd', created_at: 't', updated_at: 't',
    }));
    fs.writeFileSync(path.join(builtinDir, '_install.json'), JSON.stringify({ seed_source: 'builtin' }));
    const agents = await import('../../../src/main/features/agents');
    const outsider = await agents.createCustomAgent({ name: 'Outsider' });
    if (!outsider) throw new Error('agent fixture failed');
    const created = await pt.createTask(TEST_UID, pid, { content: 'Cut the pauses', owner_agent_id: 'c0ffee000002', owner_agent: 'BuiltinStudio' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(await pt.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ owner_agent_id: 'c0ffee000002' });
    expect(await pt.updateTask(TEST_UID, pid, created.task.id, { owner_agent_id: outsider.agent_id }))
      .toEqual({ ok: false, error: 'owner_not_bound' });
    expect((await projects.getBindings(TEST_UID, pid)).agents).toEqual([BOUND_AGENT]);
  });

  it('keeps a due day as a local calendar date, clears it on request, drops a malformed one on read, and lists dated work first', async () => {
    const { pt, pid } = await setup();
    const dated = await pt.createTask(TEST_UID, pid, { content: 'Send the launch email', due_at: '2026-10-25' });
    expect(dated.ok).toBe(true);
    if (!dated.ok) return;
    expect(dated.task.due_at).toBe('2026-10-25');
    expect(pt.taskView(dated.task).due_at).toBe('2026-10-25');
    // A day that does not exist, a time, or a non-date is refused up front.
    for (const bad of ['2026-02-30', '2026-10-25T09:00', 'next Friday', '25/10/2026']) {
      expect(await pt.createTask(TEST_UID, pid, { content: `Bad ${bad}`, due_at: bad })).toEqual({ ok: false, error: 'due_invalid' });
    }
    expect((await pt.createTask(TEST_UID, pid, { content: 'No date', due_at: '' })).ok).toBe(true);
    expect((await pt.getTask(TEST_UID, pid, (await pt.listTasks(TEST_UID, pid)).find((task) => task.content === 'No date')!.id))).not.toHaveProperty('due_at');

    // Update moves the day, an empty string or null clears it, a bad one is refused without changing the task.
    expect((await pt.updateTask(TEST_UID, pid, dated.task.id, { due_at: '2026-11-01' }) as { task: { due_at?: string } }).task.due_at).toBe('2026-11-01');
    expect(await pt.updateTask(TEST_UID, pid, dated.task.id, { due_at: 'soon' })).toEqual({ ok: false, error: 'due_invalid' });
    expect((await pt.getTask(TEST_UID, pid, dated.task.id))?.due_at).toBe('2026-11-01');
    expect((await pt.updateTask(TEST_UID, pid, dated.task.id, { due_at: '' }) as { task: object }).task).not.toHaveProperty('due_at');
    expect((await pt.updateTask(TEST_UID, pid, dated.task.id, { due_at: '2026-11-03' })).ok).toBe(true);
    expect((await pt.updateTask(TEST_UID, pid, dated.task.id, { due_at: null }) as { task: object }).task).not.toHaveProperty('due_at');

    // A hand-edited file with a malformed day still reads as a task without one.
    const raw = JSON.parse(fs.readFileSync(taskFile(pid, dated.task.id), 'utf8'));
    fs.writeFileSync(taskFile(pid, dated.task.id), JSON.stringify({ ...raw, due_at: '2026-13-40' }));
    expect(await pt.getTask(TEST_UID, pid, dated.task.id)).not.toHaveProperty('due_at');

    // The account-wide open list puts dated work first, soonest first, and
    // keeps the most recently touched order for the rest.
    const later = await pt.createTask(TEST_UID, '', { content: 'Later', due_at: '2026-12-01' });
    const soon = await pt.createTask(TEST_UID, '', { content: 'Soon', due_at: '2026-10-22' });
    const fresh = await pt.createTask(TEST_UID, '', { content: 'Fresh and undated' });
    if (!later.ok || !soon.ok || !fresh.ok) throw new Error('fixture failed');
    const open = (await pt.listOpenTasks(TEST_UID)).tasks.map((task) => task.content);
    expect(open.slice(0, 2)).toEqual(['Soon', 'Later']);
    expect(open.slice(2)).toEqual(expect.arrayContaining(['Fresh and undated', 'No date', 'Send the launch email']));
    expect(open.slice(2)).not.toContain('Soon');
  });

  it('validates content length and sanitizes dependency ids deterministically', async () => {
    const { pt, pid } = await setup();
    const tooLong = await pt.createTask(TEST_UID, pid, {
      content: 'x'.repeat(pt.TASK_CONTENT_MAX + 1),
    });
    expect(tooLong).toEqual({ ok: false, error: 'content_too_long' });

    const dependency = await pt.createTask(TEST_UID, pid, { content: 'dependency' });
    if (!dependency.ok) throw new Error('dependency create failed');
    const created = await pt.createTask(TEST_UID, pid, {
      content: 'dependent',
      depends_on: ['bad-id', dependency.task.id, dependency.task.id],
    });
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.task.depends_on).toEqual([dependency.task.id]);

    const noValidDependency = await pt.createTask(TEST_UID, pid, {
      content: 'independent',
      depends_on: ['bad-id'],
    });
    expect(noValidDependency.ok).toBe(true);
    if (noValidDependency.ok) expect(noValidDependency.task).not.toHaveProperty('depends_on');
  });
});

describe('project_tasks › list + progress', () => {
  it('lists all created tasks; empty for unknown project', async () => {
    const { pt, pid } = await setup();
    await pt.createTask(TEST_UID, pid, { content: 'first' });
    await pt.createTask(TEST_UID, pid, { content: 'second' });
    // Order-independent: same-ms creates have no defined creation order (the
    // list is deterministically sorted, but not necessarily by insertion).
    const titles = (await pt.listTasks(TEST_UID, pid)).map((task) => task.content).sort();
    expect(titles).toEqual(['first', 'second']);
    expect(await pt.listTasks(TEST_UID, 'p_unknown00000')).toEqual([]);
  });

  it('computeProgress counts by status + open + done', async () => {
    const { pt, pid } = await setup();
    const a = await pt.createTask(TEST_UID, pid, { content: 'a' });
    const b = await pt.createTask(TEST_UID, pid, { content: 'b' });
    await pt.createTask(TEST_UID, pid, { content: 'c', status: 'todo' });
    if (a.ok) await pt.completeTask(TEST_UID, pid, a.task.id);
    if (b.ok) await pt.updateTask(TEST_UID, pid, b.task.id, { status: 'progress' });
    const prog = pt.computeProgress(await pt.listTasks(TEST_UID, pid));
    expect(prog.total).toBe(3);
    expect(prog.done).toBe(1);
    expect(prog.open).toBe(2); // progress + todo
    expect(prog.by_status.done).toBe(1);
    expect(prog.by_status.todo).toBe(1);
    expect(prog.by_status.progress).toBe(1);
  });

  it('skips a malformed task file instead of throwing', async () => {
    const { pt, pid } = await setup();
    const ok = await pt.createTask(TEST_UID, pid, { content: 'good' });
    expect(ok.ok).toBe(true);
    // A hand-edited / corrupt file with a valid-looking name but bad content.
    fs.writeFileSync(taskFile(pid, 't_ffffffffffff'), '{ not json', 'utf-8');
    fs.writeFileSync(taskFile(pid, 't_000000000000'), JSON.stringify({ id: 't_000000000000' }), 'utf-8'); // no content
    const tasks = await pt.listTasks(TEST_UID, pid);
    expect(tasks.map((t) => t.content)).toEqual(['good']);
  });

  it('normalizes hand-edited records and uses id as the stable same-time tiebreaker', async () => {
    const { pt, pid } = await setup();
    const first = await pt.createTask(TEST_UID, pid, { content: 'first' });
    const second = await pt.createTask(TEST_UID, pid, { content: 'second' });
    if (!first.ok || !second.ok) throw new Error('create failed');
    const timestamp = '2026-07-16T00:00:00.000Z';
    for (const task of [first.task, second.task]) {
      fs.writeFileSync(taskFile(pid, task.id), JSON.stringify({
        ...task,
        created_at: timestamp,
        status: 'hand-edited-invalid-status',
        depends_on: ['bad-id', first.task.id, first.task.id],
      }), 'utf-8');
    }

    const listed = await pt.listTasks(TEST_UID, pid);
    expect(listed.map((task) => task.id)).toEqual([first.task.id, second.task.id].sort());
    expect(listed.every((task) => task.status === 'todo')).toBe(true);
    expect(listed.every((task) => task.depends_on?.length === 1)).toBe(true);
  });
});

describe('project_tasks › review + decideReview', () => {
  it.each(['project', 'global'] as const)('accepts only one concurrent review decision in %s scope and retains it after reload', async (scope) => {
    const { pt, pid } = await setup();
    const reviewPid = scope === 'project' ? pid : '';
    const created = await pt.createTask(TEST_UID, reviewPid, { content: 'Review concurrent decisions', status: 'review' });
    if (!created.ok) throw new Error('review task fixture failed');
    const decisions = await Promise.all([
      pt.decideReview(TEST_UID, reviewPid, created.task.id, 'approved'),
      pt.decideReview(TEST_UID, reviewPid, created.task.id, 'changes_requested'),
    ]);
    expect(decisions.filter(result => result.ok)).toHaveLength(1);
    expect(decisions.filter(result => !result.ok)).toEqual([{ ok: false, error: 'not_in_review' }]);
    const accepted = decisions.find(result => result.ok);
    if (!accepted?.ok) throw new Error('no review decision accepted');
    vi.resetModules();
    const reloaded = await import('../../../src/main/features/project_tasks');
    expect(await reloaded.getTask(TEST_UID, reviewPid, created.task.id)).toEqual(accepted.task);
    expect(await reloaded.decideReview(TEST_UID, reviewPid, created.task.id, 'approved'))
      .toEqual({ ok: false, error: 'not_in_review' });
  });

  it('review counts as open in progress + by_status', async () => {
    const { pt, pid } = await setup();
    const a = await pt.createTask(TEST_UID, pid, { content: 'a' });
    if (a.ok) await pt.updateTask(TEST_UID, pid, a.task.id, { status: 'review' });
    const prog = pt.computeProgress(await pt.listTasks(TEST_UID, pid));
    expect(prog.total).toBe(1);
    expect(prog.done).toBe(0);
    expect(prog.open).toBe(1);
    expect(prog.by_status.review).toBe(1);
  });

  it('approved → done (+done_at); changes_requested → progress (clears done_at)', async () => {
    const { pt, pid } = await setup();
    const a = await pt.createTask(TEST_UID, pid, { content: 'a' });
    if (!a.ok) return;
    await pt.updateTask(TEST_UID, pid, a.task.id, { status: 'review' });
    const approved = await pt.decideReview(TEST_UID, pid, a.task.id, 'approved');
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.task.status).toBe('done');
      expect(approved.task.done_at).toBeTruthy();
    }

    const b = await pt.createTask(TEST_UID, pid, { content: 'b' });
    if (!b.ok) return;
    await pt.updateTask(TEST_UID, pid, b.task.id, { status: 'review' });
    const changes = await pt.decideReview(TEST_UID, pid, b.task.id, 'changes_requested');
    expect(changes.ok).toBe(true);
    if (changes.ok) {
      expect(changes.task.status).toBe('progress');
      expect(changes.task.done_at).toBeUndefined();
    }
  });

  it('rejects a decision unless the task is review, and on missing task/project', async () => {
    const { pt, pid } = await setup();
    const a = await pt.createTask(TEST_UID, pid, { content: 'a' }); // status todo, not review
    if (!a.ok) return;
    const notReview = await pt.decideReview(TEST_UID, pid, a.task.id, 'approved');
    expect(notReview.ok).toBe(false);
    if (!notReview.ok) expect(notReview.error).toBe('not_in_review');
    expect((await pt.decideReview(TEST_UID, pid, 't_ffffffffffff', 'approved')).ok).toBe(false);
    expect((await pt.decideReview(TEST_UID, 'p_ffffffffffff', a.task.id, 'approved')).ok).toBe(false);
  });

});

describe('project_tasks › cascade', () => {
  it('deleteProject drops the tasks directory with the project', async () => {
    const { projects, pt, pid } = await setup();
    await pt.createTask(TEST_UID, pid, { content: 't' });
    const tasksDir = path.join(tmpDir, TEST_UID, 'cloud', 'projects', pid, 'tasks');
    expect(fs.existsSync(tasksDir)).toBe(true);
    const del = await projects.deleteProject(TEST_UID, pid);
    expect(del.ok).toBe(true);
    expect(fs.existsSync(tasksDir)).toBe(false);
    expect(await pt.listTasks(TEST_UID, pid)).toEqual([]);
  });
});

describe('project_tasks › model task view', () => {

  it('exposes conversation context references without reading history', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, {
      content: 'continue prior implementation',
      origin_cid: 'chat-origin',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const updated = await pt.updateTask(TEST_UID, pid, created.task.id, {
    });
    expect(updated.ok).toBe(true);

    expect(pt.taskView(updated.ok ? updated.task : created.task)).toMatchObject({
      origin_cid: 'chat-origin',
    });
  });

  it('exposes complete task content and dependencies to the model', async () => {
    const { pt, pid } = await setup();
    const first = await pt.createTask(TEST_UID, pid, { content: 'first' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await pt.createTask(TEST_UID, pid, {
      content: 'second\nOnly start after first is complete.',
      depends_on: [first.task.id],
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(pt.taskView(second.task)).toMatchObject({
      content: 'second\nOnly start after first is complete.',
      depends_on: [first.task.id],
    });
  });

});

describe('project_tasks › onTasksChanged', () => {
  it('notifies listeners on create, update, and delete so the UI can refresh live', async () => {
    const { pt, pid } = await setup();
    const events: Array<{ uid: string; pid: string }> = [];
    pt.onTasksChanged((e) => events.push(e));

    const created = await pt.createTask(TEST_UID, pid, { content: 'x' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await pt.updateTask(TEST_UID, pid, created.task.id, { status: 'progress' });
    await pt.deleteTask(TEST_UID, pid, created.task.id);

    expect(events).toHaveLength(3);
    expect(events.every((e) => e.uid === TEST_UID && e.pid === pid)).toBe(true);
  });
});

function attachDir(pid: string, tid: string): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'projects', pid, 'task_attachments', tid);
}

describe('project_tasks › attachments', () => {
  it('opens draft attachments only at their exact local account path', async () => {
    const { pt, pid } = await setup();
    const tid = 't_0123456789ab';
    expect(await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'draft.txt', Buffer.from('Draft bytes'))).toEqual({ ok: true, name: 'draft.txt' });
    const expected = path.join(attachDir(pid, tid), 'draft.txt');
    expect(await pt.resolveTaskAttachmentPath(TEST_UID, pid, tid, 'draft.txt')).toBe(expected);
    for (const name of ['../draft.txt', 'sub/draft.txt', '.hidden', 'missing.txt']) {
      expect(await pt.resolveTaskAttachmentPath(TEST_UID, pid, tid, name)).toBeNull();
    }
    expect(await pt.resolveTaskAttachmentPath('other-account', pid, tid, 'draft.txt')).toBeNull();
    const foreign = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(foreign, 'Outside bytes');
    fs.unlinkSync(expected);
    fs.symlinkSync(foreign, expected);
    expect(await pt.resolveTaskAttachmentPath(TEST_UID, pid, tid, 'draft.txt')).toBeNull();
    expect(fs.readFileSync(foreign, 'utf8')).toBe('Outside bytes');
  });

  it.each(['global', 'project'])('preserves composer order through %s save, reopen, later uploads and removal', async (scope) => {
    const { pt, pid: projectId } = await setup();
    const pid = scope === 'global' ? '' : projectId;
    const tid = 't_eeeeeeeeeeee';
    const names = ['z-first.png', 'a-second.png', 'm-third.txt'];
    for (const name of [...names].reverse()) {
      expect(await pt.uploadTaskAttachment(TEST_UID, pid, tid, name, Buffer.from(name))).toMatchObject({ ok: true });
    }
    const created = await pt.createTask(TEST_UID, pid, { id: tid, content: 'Compare image 1 and image 2', attachment_order: names } as any);
    expect(created).toMatchObject({ ok: true, task: { attachments: names } });
    expect((await pt.getTask(TEST_UID, pid, tid))?.attachments).toEqual(names);
    expect(await pt.listTaskAttachments(TEST_UID, pid, tid)).toEqual(names);
    await pt.uploadTaskAttachment(TEST_UID, pid, tid, '0-later.txt', Buffer.from('later'));
    expect((await pt.getTask(TEST_UID, pid, tid))?.attachments).toEqual([...names, '0-later.txt']);
    await pt.updateTask(TEST_UID, pid, tid, { content: 'Edited', attachment_order: ['0-later.txt', ...names] } as any);
    await pt.deleteTaskAttachment(TEST_UID, pid, tid, 'a-second.png');
    expect((await pt.getTask(TEST_UID, pid, tid))?.attachments).toEqual(['0-later.txt', 'z-first.png', 'm-third.txt']);
  });

  it('uploads a file, caches the name on the task, and lists it', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'with files' });
    if (!created.ok) throw new Error('seed');
    const tid = created.task.id;

    const up = await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'notes.txt', Buffer.from('hello'));
    expect(up).toMatchObject({ ok: true, name: 'notes.txt' });
    // File on disk + cached on the task JSON + listed.
    expect(fs.readFileSync(path.join(attachDir(pid, tid), 'notes.txt'), 'utf-8')).toBe('hello');
    const task = await pt.getTask(TEST_UID, pid, tid);
    expect(task?.attachments).toEqual(['notes.txt']);
    expect(await pt.listTaskAttachments(TEST_UID, pid, tid)).toEqual(['notes.txt']);
  });

  it('rejects an unsupported type and a path-traversal name', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 't' });
    if (!created.ok) throw new Error('seed');
    const tid = created.task.id;
    expect(await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'malware.exe', Buffer.from('x'))).toMatchObject({ ok: false, error: 'unsupported_type' });
    expect(await pt.uploadTaskAttachment(TEST_UID, pid, tid, '../escape.txt', Buffer.from('x'))).toMatchObject({ ok: true, name: 'escape.txt' });
    // The traversal was stripped to a basename inside the task's dir.
    expect(fs.existsSync(path.join(attachDir(pid, tid), 'escape.txt'))).toBe(true);
  });

  it('deletes a file and drops it from the cached list', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 't' });
    if (!created.ok) throw new Error('seed');
    const tid = created.task.id;
    await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'a.txt', Buffer.from('1'));
    await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'b.txt', Buffer.from('2'));
    expect(await pt.deleteTaskAttachment(TEST_UID, pid, tid, 'a.txt')).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(attachDir(pid, tid), 'a.txt'))).toBe(false);
    const task = await pt.getTask(TEST_UID, pid, tid);
    expect(task?.attachments).toEqual(['b.txt']);
  });

  it('create adopts a pre-uploaded draft dir (attachments staged before the task existed)', async () => {
    const { pt, pid } = await setup();
    // Editor pre-allocates a tid and uploads before saving (no task JSON yet).
    const draftTid = 't_aaaaaaaaaaaa';
    const up = await pt.uploadTaskAttachment(TEST_UID, pid, draftTid, 'draft.md', Buffer.from('# hi'));
    expect(up.ok).toBe(true);
    // Draft has no task JSON, so nothing is cached yet.
    expect(await pt.getTask(TEST_UID, pid, draftTid)).toBeNull();
    const created = await pt.createTask(TEST_UID, pid, { content: 'adopt', id: draftTid });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.id).toBe(draftTid);
    expect(created.task.attachments).toEqual(['draft.md']);
  });

  it('rejects create with an id that is already taken', async () => {
    const { pt, pid } = await setup();
    const first = await pt.createTask(TEST_UID, pid, { content: 'one' });
    if (!first.ok) throw new Error('seed');
    const dup = await pt.createTask(TEST_UID, pid, { content: 'two', id: first.task.id });
    expect(dup).toMatchObject({ ok: false, error: 'id_taken' });
  });

  it('deletes the attachments dir with the task', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 't' });
    if (!created.ok) throw new Error('seed');
    const tid = created.task.id;
    await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'a.txt', Buffer.from('1'));
    expect(fs.existsSync(attachDir(pid, tid))).toBe(true);
    await pt.deleteTask(TEST_UID, pid, tid);
    expect(fs.existsSync(attachDir(pid, tid))).toBe(false);
  });

  it('discardTaskAttachmentDraft drops a draft dir but refuses a live task', async () => {
    const { pt, pid } = await setup();
    const draftTid = 't_bbbbbbbbbbbb';
    await pt.uploadTaskAttachment(TEST_UID, pid, draftTid, 'x.txt', Buffer.from('1'));
    expect(await pt.discardTaskAttachmentDraft(TEST_UID, pid, draftTid)).toMatchObject({ ok: true });
    expect(fs.existsSync(attachDir(pid, draftTid))).toBe(false);
    // A saved task's files must not be discardable through this path.
    const created = await pt.createTask(TEST_UID, pid, { content: 't' });
    if (!created.ok) throw new Error('seed');
    await pt.uploadTaskAttachment(TEST_UID, pid, created.task.id, 'y.txt', Buffer.from('1'));
    expect(await pt.discardTaskAttachmentDraft(TEST_UID, pid, created.task.id)).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(attachDir(pid, created.task.id), 'y.txt'))).toBe(true);
  });
});

describe('project_tasks › concurrent persistence paths', () => {
  it.each(['project', 'global'] as const)('does not retain an attachment when its %s task is deleted during source validation', async (scope) => {
    const { pt, pid } = await setup();
    const taskPid = scope === 'project' ? pid : '';
    const created = await pt.createTask(TEST_UID, taskPid, { content: 'Remove work and its supporting document' });
    if (!created.ok) throw new Error('task fixture failed');
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const source = path.join(tmpDir, 'supporting.txt');
    fs.writeFileSync(source, 'Original supporting document');
    const handler = createProjectTasksHandler(TEST_UID, taskPid, 'c-overlap', new Map(), {}, { workingDir: tmpDir });
    const target = taskPid ? taskFile(taskPid, created.task.id) : globalTaskFile(created.task.id);
    const storage = await import('../../../src/main/storage');
    const originalRead = storage.readJson;
    let captured!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { captured = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    // Preserve the actual successful second task read while a concurrent delete
    // settles. No invented task or failed I/O is supplied to the product.
    const spy = vi.spyOn(storage, 'readJson').mockImplementation(async file => {
      const value = await originalRead(file);
      if (file === target && ++reads === 2) { captured(); await proceed; }
      return value;
    });
    let copying: ReturnType<NonNullable<typeof handler.addAttachment>> | undefined;
    try {
      copying = handler.addAttachment!(created.task.id, source);
      await waiting;
      expect(await pt.deleteTask(TEST_UID, taskPid, created.task.id)).toEqual({ ok: true });
      release();
      expect(await copying).toEqual({ ok: false, error: 'task_not_found' });
      vi.resetModules();
      const reopened = await import('../../../src/main/features/project_tasks');
      expect(await reopened.getTask(TEST_UID, taskPid, created.task.id)).toBeNull();
      expect(await reopened.listTaskAttachments(TEST_UID, taskPid, created.task.id)).toEqual([]);
      expect(await reopened.resolveTaskAttachmentPath(TEST_UID, taskPid, created.task.id, 'supporting.txt')).toBeNull();
      const dir = taskPid ? path.join(path.dirname(target), '..', 'task_attachments', created.task.id) : globalAttachDir(created.task.id);
      expect(fs.existsSync(dir)).toBe(false);
      expect(fs.readFileSync(source, 'utf8')).toBe('Original supporting document');
    } finally {
      release();
      await copying;
      spy.mockRestore();
    }
  });

  it('keeps saved supporting bytes when draft cancellation overlaps the first task publication', async () => {
    const { pt, pid } = await setup();
    const tid = 't_aabbccdd1122';
    expect(await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'draft.txt', Buffer.from('Retain the saved supporting document')))
      .toEqual({ ok: true, name: 'draft.txt' });
    const storage = await import('../../../src/main/storage');
    const original = storage.writeJson;
    let captured!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { captured = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value) => {
      if (file === taskFile(pid, tid)) { captured(); await proceed; }
      return original(file, value);
    });
    let saving: ReturnType<typeof pt.createTask> | undefined;
    let discarding: ReturnType<typeof pt.discardTaskAttachmentDraft> | undefined;
    try {
      saving = pt.createTask(TEST_UID, pid, { id: tid, content: 'Saved work with its draft document' });
      await waiting;
      discarding = pt.discardTaskAttachmentDraft(TEST_UID, pid, tid);
      await new Promise<void>(resolve => setImmediate(resolve));
      release();
      expect(await saving).toMatchObject({ ok: true, task: { attachments: ['draft.txt'] } });
      expect(await discarding).toEqual({ ok: false });
      vi.resetModules();
      const reopened = await import('../../../src/main/features/project_tasks');
      expect(await reopened.getTask(TEST_UID, pid, tid)).toMatchObject({ attachments: ['draft.txt'] });
      const resolved = await reopened.resolveTaskAttachmentPath(TEST_UID, pid, tid, 'draft.txt');
      expect(resolved).not.toBeNull();
      expect(fs.readFileSync(resolved!, 'utf8')).toBe('Retain the saved supporting document');
    } finally { release(); await saving; await discarding; spy.mockRestore(); }
  });

  it.each(['project', 'global'] as const)('preserves both task edits and attachment metadata during overlapping writes in %s scope', async (scope) => {
    const { pt, pid } = await setup();
    const taskPid = scope === 'project' ? pid : '';
    const created = await pt.createTask(TEST_UID, taskPid, { content: 'Deliver with attachment' });
    if (!created.ok) throw new Error('task fixture failed');
    const results = await Promise.all([
      pt.uploadTaskAttachment(TEST_UID, taskPid, created.task.id, 'brief.txt', Buffer.from('source brief')),
      pt.updateTask(TEST_UID, taskPid, created.task.id, { status: 'done' }),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    vi.resetModules();
    const reloaded = await import('../../../src/main/features/project_tasks');
    expect(await reloaded.getTask(TEST_UID, taskPid, created.task.id)).toMatchObject({
      status: 'done', attachments: ['brief.txt'],
    });
    expect(await reloaded.listTaskAttachments(TEST_UID, taskPid, created.task.id)).toEqual(['brief.txt']);
  });

  it('does not resurrect a deleted task when an earlier update finishes', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Delete while updating' });
    if (!created.ok) throw new Error('task fixture failed');
    const storage = await import('../../../src/main/storage');
    const { syncBuiltinESMExports } = await import('node:module');
    const originalRead = storage.readJson;
    let readCaptured!: () => void;
    let releaseRead!: () => void;
    const captured = new Promise<void>(resolve => { readCaptured = resolve; });
    const release = new Promise<void>(resolve => { releaseRead = resolve; });
    const readSpy = vi.spyOn(storage, 'readJson').mockImplementation(async (file) => {
      const value = await originalRead(file);
      if (file === taskFile(pid, created.task.id)) {
        readCaptured();
        await release;
      }
      return value;
    });
    // Exercise a completed real unlink before the suspended read resumes.
    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => { fs.unlinkSync(file); });
    syncBuiltinESMExports();
    try {
      const updating = pt.updateTask(TEST_UID, pid, created.task.id, { status: 'done' });
      await captured;
      const deleting = pt.deleteTask(TEST_UID, pid, created.task.id);
      releaseRead();
      const [updated, deleted] = await Promise.all([updating, deleting]);
      expect(updated.ok).toBe(true);
      expect(deleted).toEqual({ ok: true });
      expect(fs.existsSync(taskFile(pid, created.task.id))).toBe(false);
      expect(await pt.getTask(TEST_UID, pid, created.task.id)).toBeNull();
    } finally {
      releaseRead();
      readSpy.mockRestore();
      unlinkSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

describe('project_tasks › persistence failure recovery', () => {
  it('keeps the last link on a failed association write and can record the next execution after recovery', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Keep execution reachable', origin_cid: 'prior-execution' });
    if (!created.ok) throw new Error('task fixture failed');
    const file = taskFile(pid, created.task.id);
    const before = fs.readFileSync(file, 'utf8');
    const changes: unknown[] = [];
    pt.onTasksChanged(event => changes.push(event));
    const rename = nativeFs.promises.rename.bind(nativeFs.promises);
    const spy = vi.spyOn(nativeFs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === file) throw Object.assign(new Error('injected disk full'), { code: 'ENOSPC' });
      await rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      // Dispatch has already succeeded: backlink failure must not report a
      // failed start or discard the previous durable association.
      await expect(pt.recordTaskExecution(TEST_UID, pid, created.task.id, 'unsaved-execution')).resolves.toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(changes).toEqual([]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    await pt.recordTaskExecution(TEST_UID, pid, created.task.id, 'next-execution');
    expect(await pt.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ origin_cid: 'next-execution', status: 'todo' });
    expect(changes).toHaveLength(1);
  });
});

// Requester decision 2026-11-30: dependencies become settable by Commander,
// Agents and CLIs so "test, then approved review, then the next stage" holds;
// auto-advance and Process now wait for them.
describe('project_tasks › dependencies', () => {
  async function tool(pid: string) {
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const { createProjectTasksTool } = await import('../../../src/core-agent/src/tools/project-tasks-tool');
    const t = createProjectTasksTool(createProjectTasksHandler(TEST_UID, pid, 'c-deps', new Map()));
    return async (input: Record<string, unknown>) => {
      const result = await t.execute(input, { state: {} });
      return { ...JSON.parse(result.content), isError: !!result.isError };
    };
  }

  it('creates and replaces dependencies through the tool, and an empty list clears them', async () => {
    const { pt, pid } = await setup();
    const call = await tool(pid);
    const test = await call({ action: 'create', content: 'Run the stage tests' });
    const review = await call({ action: 'create', content: 'Approve the stage', depends_on: [test.task.id] });
    expect(review.ok).toBe(true);
    expect(review.task.depends_on).toEqual([test.task.id]);
    const next = await call({ action: 'create', content: 'Start the next stage' });
    expect((await call({ action: 'update', task_id: next.task.id, depends_on: [review.task.id, test.task.id] })).ok).toBe(true);
    expect((await pt.getTask(TEST_UID, pid, next.task.id))?.depends_on).toEqual([review.task.id, test.task.id]);
    expect((await call({ action: 'update', task_id: next.task.id, depends_on: [] })).ok).toBe(true);
    expect((await pt.getTask(TEST_UID, pid, next.task.id))?.depends_on).toBeUndefined();
  });

  it('keeps concurrent tool edits from making two tasks wait on each other', async () => {
    const { pt, pid } = await setup();
    const first = await tool(pid);
    const second = await tool(pid);
    const a = (await first({ action: 'create', content: 'Prepare the result' })).task.id;
    const b = (await second({ action: 'create', content: 'Check the result' })).task.id;
    const edits = await Promise.all([
      first({ action: 'update', task_id: a, depends_on: [b] }),
      second({ action: 'update', task_id: b, depends_on: [a] }),
    ]);
    expect(edits.filter(edit => edit.ok)).toHaveLength(1);
    expect(edits.find(edit => !edit.ok)?.error).toBe('dependency_cycle');
    const tasks = await pt.listTasks(TEST_UID, pid);
    expect(tasks.filter(task => pt.openDependencies(task, tasks).length === 0)).toHaveLength(1);
  });

  it('rejects unknown ids, the to-do itself and a cycle at the tool boundary', async () => {
    const { pt, pid } = await setup();
    const a = await pt.createTask(TEST_UID, pid, { content: 'A' });
    const b = await pt.createTask(TEST_UID, pid, { content: 'B', depends_on: [(a as any).task.id] });
    const aId = (a as any).task.id; const bId = (b as any).task.id;
    const call = await tool(pid);
    expect(await call({ action: 'create', content: 'C', depends_on: ['t_000000000000'] }))
      .toMatchObject({ ok: false, error: 'dependency_not_found' });
    expect(await call({ action: 'update', task_id: aId, depends_on: [aId] })).toMatchObject({ ok: false, error: 'dependency_self' });
    expect(await call({ action: 'update', task_id: aId, depends_on: [bId] })).toMatchObject({ ok: false, error: 'dependency_cycle' });
    expect((await pt.getTask(TEST_UID, pid, aId))?.depends_on).toBeUndefined();
    // The store keeps its legacy sanitizing for direct callers.
    expect((await pt.createTask(TEST_UID, pid, { content: 'D', depends_on: ['t_000000000000'] })).ok).toBe(true);
    expect((await call({ action: 'update', task_id: aId, depends_on: 'B' })).error).toMatch(/depends_on must be a list/);
  });

  it('lists only open dependencies; a missing one counts as resolved', async () => {
    const { pt, pid } = await setup();
    const a = (await pt.createTask(TEST_UID, pid, { content: 'A' }) as any).task;
    const b = (await pt.createTask(TEST_UID, pid, { content: 'B' }) as any).task;
    const c = (await pt.createTask(TEST_UID, pid, { content: 'C', depends_on: [a.id, b.id] }) as any).task;
    await pt.updateTask(TEST_UID, pid, a.id, { status: 'done' });
    expect(pt.openDependencies(c, await pt.listTasks(TEST_UID, pid)).map((t) => t.id)).toEqual([b.id]);
    await pt.deleteTask(TEST_UID, pid, b.id);
    expect(pt.openDependencies(await pt.getTask(TEST_UID, pid, c.id) as any, await pt.listTasks(TEST_UID, pid))).toEqual([]);
  });

  it('describes the field where dependencies are written', async () => {
    const { pid } = await setup();
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const { createProjectTasksTool } = await import('../../../src/core-agent/src/tools/project-tasks-tool');
    const t = createProjectTasksTool(createProjectTasksHandler(TEST_UID, pid, 'c-deps', new Map()));
    const field = (t.inputSchema as any).properties.depends_on;
    expect(field).toMatchObject({ type: 'array', maxItems: 20 });
    expect(field.description).toBe('Create/update: ids of to-dos in this scope that must be done first; '
      + 'auto-advance and Process now wait for them. Update replaces the list; [] clears it.');
  });
});

describe('project_tasks › model task view', () => {

  it('rejects a failed review write without notification, then releases the lock for independent edits and retry', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, {
      content: 'Release review\nOriginal brief', status: 'progress', origin_cid: 'original-chat',
    });
    if (!created.ok) throw new Error('task fixture failed');
    const tid = created.task.id;
    const file = taskFile(pid, tid);
    const before = fs.readFileSync(file, 'utf8');
    const changes: unknown[] = [];
    pt.onTasksChanged(event => changes.push(event));
    const rename = nativeFs.promises.rename.bind(nativeFs.promises);
    const fault = Object.assign(new Error('injected disk full'), { code: 'ENOSPC' });
    const spy = vi.spyOn(nativeFs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === file) throw fault;
      await rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await expect(pt.updateTask(TEST_UID, pid, tid, { status: 'review' }))
        .rejects.toThrow(fault);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(changes).toEqual([]);
      expect(fs.readdirSync(path.dirname(file))).toEqual([`${tid}.json`]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    const results = await Promise.all([
      pt.updateTask(TEST_UID, pid, tid, { content: 'Release review\nClarified brief' }),
      pt.updateTask(TEST_UID, pid, tid, { status: 'review' }),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    vi.resetModules();
    const reloaded = await import('../../../src/main/features/project_tasks');
    expect(await reloaded.listTasks(TEST_UID, pid)).toEqual([expect.objectContaining({
      id: tid, content: 'Release review\nClarified brief', status: 'review', origin_cid: 'original-chat',
    })]);
  });
});

describe('project_tasks › retired status compatibility', () => {
  it.each(['global', 'project'])('rejects retired status writes in %s and retains the current task on failure', async (scope) => {
    const setupResult = await setup();
    const { pt } = setupResult;
    const pid = scope === 'global' ? '' : setupResult.pid;
    const created = await pt.createTask(TEST_UID, pid, { content: 'Active delivery', status: 'progress', origin_cid: 'source-chat' });
    if (!created.ok) throw new Error('task fixture failed');
    const changes: unknown[] = [];
    pt.onTasksChanged(event => changes.push(event));
    for (const status of ['blocked', 'cancelled', 'in_progress', 'in_review']) {
      expect(await pt.createTask(TEST_UID, pid, { content: 'Invalid task', status: status as any }))
        .toEqual({ ok: false, error: 'bad_status' });
      expect(await pt.updateTask(TEST_UID, pid, created.task.id, { content: 'Must not replace', status: status as any }))
        .toEqual({ ok: false, error: 'bad_status' });
    }
    expect(changes).toEqual([]);
    expect(await pt.listTasks(TEST_UID, pid)).toEqual([created.task]);
  });

  // A user who approves in the app changes only the status; the note written
  // for review stays. The view says whose decision the current status is.
  it('says when the user set the current status in the app, until a model changes it', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'risk table', created_by: 'agent' });
    if (!created.ok) throw new Error(created.error);
    const id = created.task.id;
    expect(pt.taskView(created.task)).not.toHaveProperty('status_changed_by');
    const review = await pt.updateTask(TEST_UID, pid, id, { status: 'review', note: 'risk.json is ready, awaiting review' });
    if (!review.ok) throw new Error(review.error);
    expect(pt.taskView(review.task)).not.toHaveProperty('status_changed_by');

    const approved = await pt.decideReview(TEST_UID, pid, id, 'approved');
    if (!approved.ok) throw new Error(approved.error);
    expect(pt.taskView(approved.task)).toMatchObject({
      status: 'done', status_changed_by: 'user', note: 'risk.json is ready, awaiting review',
    });
    // A note-only edit by a model leaves the user's status decision in place.
    const noted = await pt.updateTask(TEST_UID, pid, id, { note: 'risk.json approved' });
    if (!noted.ok) throw new Error(noted.error);
    expect(pt.taskView(noted.task)).toMatchObject({ status: 'done', status_changed_by: 'user' });
    // A later status change by a model is no longer the user's.
    const reopened = await pt.updateTask(TEST_UID, pid, id, { status: 'review' });
    if (!reopened.ok) throw new Error(reopened.error);
    expect(pt.taskView(reopened.task)).not.toHaveProperty('status_changed_by');

    const own = await pt.createTask(TEST_UID, pid, { content: 'made in the editor' });
    if (!own.ok) throw new Error(own.error);
    expect(pt.taskView(own.task)).toMatchObject({ status: 'todo', status_changed_by: 'user' });
  });

  it.each(['global', 'project'])('preserves legacy stages and context in %s across reads, edits, and restart', async (scope) => {
    const setupResult = await setup();
    const { pt } = setupResult;
    const pid = scope === 'global' ? '' : setupResult.pid;
    for (const [oldStatus, status] of [
      ['blocked', 'todo'], ['cancelled', 'todo'], ['in_progress', 'progress'], ['in_review', 'review'],
    ]) {
      const created = await pt.createTask(TEST_UID, pid, {
        content: `Legacy delivery ${oldStatus}\nWaiting for input`, origin_cid: 'original-chat',
        depends_on: ['t_aaaaaaaaaaaa'],
      });
      if (!created.ok) throw new Error('task fixture failed');
      const file = pid ? taskFile(pid, created.task.id) : globalTaskFile(created.task.id);
      const { definition_updated_at: _newClock, ...legacyTask } = created.task;
      const legacy = { ...legacyTask, status: oldStatus, result_ref: 'progress.md', attachments: ['brief.txt'],
        done_at: '2026-01-01T00:00:00.000Z' };
      const originalBytes = JSON.stringify(legacy);
      fs.writeFileSync(file, originalBytes);
      vi.resetModules();
      const reloaded = await import('../../../src/main/features/project_tasks');
      const { done_at: _staleTimestamp, result_ref: _retiredReference, ...context } = legacy;
      const expected = { ...context, status };
      expect(await reloaded.getTask(TEST_UID, pid, created.task.id)).toEqual(expected);
      expect(await reloaded.listTasks(TEST_UID, pid)).toContainEqual(expected);
      expect(reloaded.taskView(expected as any)).toMatchObject({ status, origin_cid: 'original-chat' });
      expect(reloaded.computeProgress([expected as any]))
        .toEqual({ total: 1, open: 1, done: 0, by_status: { todo: 0, progress: 0, review: 0, done: 0, [status]: 1 } });
      expect(fs.readFileSync(file, 'utf8')).toBe(originalBytes);
      expect((await reloaded.updateTask(TEST_UID, pid, created.task.id, { content: 'Input received' })).ok).toBe(true);
      const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Editing advances updated_at; legacy content and its other timestamps survive.
      const { updated_at: previousUpdatedAt, content: _previousContent, ...preservedContext } = expected;
      expect(persisted).toMatchObject({ ...preservedContext, content: 'Input received' });
      expect(Date.parse(persisted.updated_at)).toBeGreaterThan(Date.parse(previousUpdatedAt));
      expect(persisted.definition_updated_at).toBe(persisted.updated_at);
      expect(persisted).not.toHaveProperty('done_at');
      expect(persisted).not.toHaveProperty('result_ref');
      vi.resetModules();
      expect(await (await import('../../../src/main/features/project_tasks')).getTask(TEST_UID, pid, created.task.id)).toEqual(persisted);
    }
  });

  it('reopens a cancelled dependency and defers dependent work until it is completed', async () => {
    const { pt, pid } = await setup();
    const dependency = await pt.createTask(TEST_UID, pid, { content: 'Migration', origin_cid: 'original-chat' });
    if (!dependency.ok) throw new Error('dependency fixture failed');
    const dependent = await pt.createTask(TEST_UID, pid, { content: 'Release', depends_on: [dependency.task.id] });
    if (!dependent.ok) throw new Error('dependent fixture failed');
    fs.writeFileSync(taskFile(pid, dependency.task.id), JSON.stringify({ ...dependency.task, status: 'cancelled' }));
    const driver = await import('../../../src/main/features/project_driver');
    const tasks = await pt.listTasks(TEST_UID, pid);
    const reopened = tasks.find(task => task.id === dependency.task.id)!;
    expect(reopened).toMatchObject({ status: 'todo', origin_cid: 'original-chat' });
    expect(pt.computeProgress(tasks)).toEqual({ total: 2, done: 0, open: 2, by_status: { todo: 2, progress: 0, review: 0, done: 0 } });
    expect(driver.nextActionableTask([dependent.task, reopened])?.id).toBe(dependency.task.id);
    expect((await pt.completeTask(TEST_UID, pid, dependency.task.id)).ok).toBe(true);
    expect(driver.nextActionableTask(await pt.listTasks(TEST_UID, pid))?.id).toBe(dependent.task.id);
  });
});

// The single editor must expose every legacy requirement, without writing on
// read or resurrecting discarded fields after an edit/restart.
describe('project_tasks › single content compatibility', () => {
  it.each(['global', 'project'])('migrates a legacy brief losslessly in %s when saved', async (scope) => {
    const { pt, pid: projectId } = await setup();
    const pid = scope === 'global' ? '' : projectId;
    const tid = 't_123456abcdef';
    const file = pid ? taskFile(pid, tid) : globalTaskFile(tid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacy = { id: tid, title: '核对发布', detail: '保留链接与验收条件。\n确认后再处理。', status: 'review',
      owner_agent: 'Researcher', owner_agent_id: BOUND_AGENT, origin_cid: 'source-chat',
      attachments: ['brief.txt'], depends_on: ['t_aaaaaaaaaaaa'], result_ref: 'result.md',
      created_by: 'user', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' };
    const bytes = JSON.stringify(legacy);
    fs.writeFileSync(file, bytes);
    const content = '核对发布\n保留链接与验收条件。\n确认后再处理。';
    const { title: _title, detail: _detail, result_ref: _retiredReference, ...metadata } = legacy;
    const responsibility = {};
    expect(await pt.getTask(TEST_UID, pid, tid)).toEqual({ ...metadata, ...responsibility, content });
    expect(await pt.listTasks(TEST_UID, pid)).toEqual([{ ...metadata, ...responsibility, content }]);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect((await pt.updateTask(TEST_UID, pid, tid, { content: content + '\n补充检查。' })).ok).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(persisted).toEqual({ ...metadata, ...responsibility, content: content + '\n补充检查。',
      updated_at: expect.any(String), definition_updated_at: expect.any(String) });
    expect(persisted.definition_updated_at).toBe(persisted.updated_at);
    vi.resetModules();
    const reloaded = await import('../../../src/main/features/project_tasks');
    expect(await reloaded.getTask(TEST_UID, pid, tid)).toEqual(persisted);
    expect((await reloaded.updateTask(TEST_UID, pid, tid, { status: 'done' })).ok).toBe(true);
    expect(await reloaded.getTask(TEST_UID, pid, tid)).toMatchObject({
      content: content + '\n补充检查。', status: 'done', definition_updated_at: persisted.definition_updated_at,
    });
  });

  it('prefers canonical content and rejects invalid replacements without changing storage', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'New brief\n' + '文'.repeat(300), title: 'Obsolete', detail: 'Obsolete detail' });
    if (!created.ok) throw new Error('fixture failed');
    const file = taskFile(pid, created.task.id);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(persisted).not.toHaveProperty('title');
    expect(persisted).not.toHaveProperty('detail');
    fs.writeFileSync(file, JSON.stringify({ ...persisted, title: 'Stale title', detail: 'Stale detail' }));
    expect(await pt.getTask(TEST_UID, pid, created.task.id)).toEqual(persisted);
    const before = fs.readFileSync(file, 'utf8');
    for (const content of ['', '  ', null, 12, 'x'.repeat(4001)]) {
      expect((await pt.updateTask(TEST_UID, pid, created.task.id, { content } as any)).ok).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    }
    expect(await pt.updateTask(TEST_UID, pid, created.task.id, { detail: 'Partial old edit' }))
      .toEqual({ ok: false, error: 'content_required_for_update' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect((await pt.updateTask(TEST_UID, pid, created.task.id, { content: 'x'.repeat(4000) })).ok).toBe(true);
    expect((await pt.getTask(TEST_UID, pid, created.task.id))?.content).toHaveLength(4000);
  });

  it('accepts old creates and preserves the untouched field of an old partial update', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { title: 'Old heading', detail: 'Old requirement' });
    if (!created.ok) throw new Error('fixture failed');
    expect(created.task.content).toBe('Old heading\nOld requirement');
    expect(created.task).not.toHaveProperty('title');
    const file = taskFile(pid, created.task.id);
    const { content: _content, ...metadata } = created.task;
    fs.writeFileSync(file, JSON.stringify({ ...metadata, title: 'Old heading', detail: 'Old requirement' }));
    const updated = await pt.updateTask(TEST_UID, pid, created.task.id, { title: undefined, detail: 'Changed requirement' });
    expect(updated.ok && updated.task.content).toBe('Old heading\nChanged requirement');
    const replacement = await pt.updateTask(TEST_UID, pid, created.task.id, { title: 'Replacement', detail: 'Full legacy replacement' });
    expect(replacement.ok && replacement.task.content).toBe('Replacement\nFull legacy replacement');
  });

  it('retains different requirements even when their first line matches', async () => {
    const { pt, pid } = await setup();
    const first = await pt.createTask(TEST_UID, pid, { content: 'Release\nCheck Linux' });
    const second = await pt.createTask(TEST_UID, pid, { content: 'Release\nCheck Windows' });
    expect(first.ok && second.ok && first.task.id !== second.task.id).toBe(true);
    expect(await pt.listTasks(TEST_UID, pid)).toHaveLength(2);
  });
});

describe('previewed to-do cleanup', () => {
  it.each(['', 'project'])('keeps work reopened in the same clock tick as its preview (%s)', async scope => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const { pt, pid } = await setup();
      const target = scope ? pid : '';
      const created = await pt.createTask(TEST_UID, target, { content: 'Work to resume', status: 'done' });
      if (!created.ok) throw new Error('fixture failed');
      const task = created.task;
      const expectedTask = { content: task.content, status: task.status, created_at: task.created_at,
        updated_at: task.updated_at };
      const reopened = await pt.updateTask(TEST_UID, target, task.id, { status: 'progress' });
      if (!reopened.ok) throw new Error('fixture reopen failed');
      expect(Date.parse(reopened.task.updated_at)).toBe(Date.parse(task.updated_at) + 1);
      expect(reopened.task.status_changed_at).toBe(reopened.task.updated_at);
      expect(reopened.task.definition_updated_at).toBe(task.definition_updated_at);
      expect(reopened.task.content).toBe(task.content);
      expect(await pt.deleteTask(TEST_UID, target, task.id, { expectedTask }))
        .toEqual({ ok: false, error: 'task_changed' });
      expect(await pt.getTask(TEST_UID, target, task.id)).toMatchObject({ content: 'Work to resume', status: 'progress' });
      // Choosing All statuses in a later review may intentionally remove it.
      expect(await pt.deleteTask(TEST_UID, target, task.id, { expectedTask: { ...expectedTask, status: 'progress', updated_at: reopened.task.updated_at } }))
        .toEqual({ ok: true });
      expect(await pt.getTask(TEST_UID, target, task.id)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each(['', 'project'])('deletes only the reviewed version and keeps later edits and attachments (%s)', async scope => {
    const { pt, pid } = await setup();
    const target = scope ? pid : '';
    const created = await pt.createTask(TEST_UID, target, { content: 'Reviewed work' });
    if (!created.ok) throw new Error('fixture failed');
    const attachments = target ? path.join(tmpDir, TEST_UID, 'cloud', 'projects', target, 'task_attachments', created.task.id)
      : globalAttachDir(created.task.id);
    fs.mkdirSync(attachments, { recursive: true });
    fs.writeFileSync(path.join(attachments, 'notes.txt'), 'Retain reviewed supporting bytes');
    const expectation = { content: created.task.content, status: created.task.status,
      created_at: created.task.created_at, updated_at: created.task.updated_at,
       };
    await pt.updateTask(TEST_UID, target, created.task.id, { content: 'Keep this later edit' });
    expect(await pt.deleteTask(TEST_UID, target, created.task.id, { expectedTask: expectation }))
      .toEqual({ ok: false, error: 'task_changed' });
    const latest = await pt.getTask(TEST_UID, target, created.task.id);
    expect(latest?.content).toBe('Keep this later edit');
    expect(fs.readFileSync(path.join(attachments, 'notes.txt'), 'utf8')).toBe('Retain reviewed supporting bytes');
    expect(await pt.deleteTask(TEST_UID, target, created.task.id, { expectedTask: { ...expectation,
      content: latest!.content, updated_at: latest!.updated_at } })).toEqual({ ok: true });
    expect(await pt.getTask(TEST_UID, target, created.task.id)).toBeNull();
    expect(fs.existsSync(attachments)).toBe(false);
  });

  it('rejects a preview belonging to an earlier account without removing its work', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Account-owned work' });
    if (!created.ok) throw new Error('fixture failed');
    (await import('../../../src/main/features/users')).activateUser('other-account');
    const task = created.task;
    expect(await pt.deleteTask(TEST_UID, pid, task.id, { expectedTask: { content: task.content, status: task.status,
      created_at: task.created_at, updated_at: task.updated_at } }))
      .toEqual({ ok: false, error: 'task_changed' });
    expect(fs.existsSync(taskFile(pid, task.id))).toBe(true);
  });
});


it('reads every responsibility with bounded cold I/O before applying a display limit and observes later edits', async () => {
    const { pt, pid } = await setup();
    const ids = Array.from({ length: 64 }, (_, i) => `t_${i.toString(16).padStart(12, '0')}`);
    fs.mkdirSync(path.dirname(taskFile(pid, ids[0])), { recursive: true });
    ids.forEach((id, i) => fs.writeFileSync(taskFile(pid, id), JSON.stringify({ id,
      content: `Work ${i}`, status: 'todo', due_at: i === 63 ? '2026-10-20' : '',
      created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z' })));
    const read = nativeFs.promises.stat;
    let active = 0, peak = 0;
    const spy = vi.spyOn(nativeFs.promises, 'stat').mockImplementation((async (file: any, ...args: any[]) => {
      if (path.dirname(String(file)) !== path.dirname(taskFile(pid, ids[0]))) return (read as any)(file, ...args);
      peak = Math.max(peak, ++active);
      try { await new Promise(resolve => setImmediate(resolve)); return await (read as any)(file, ...args); }
      finally { active--; }
    }) as any);
    syncBuiltinESMExports();
    try {
      const result = await pt.listOpenTasks(TEST_UID, 1);
      expect(result.total).toBe(64);
      expect(result.tasks.map(task => task.id)).toEqual([ids[63]]);
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(8);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    fs.unlinkSync(taskFile(pid, ids[0]));
    const changed = JSON.parse(fs.readFileSync(taskFile(pid, ids[1]), 'utf8'));
    fs.writeFileSync(taskFile(pid, ids[1]), JSON.stringify({ ...changed, status: 'done' }));
    const refreshed = await pt.listOpenTasks(TEST_UID);
    expect(refreshed.total).toBe(62);
    expect(refreshed.tasks.map(task => task.id)).not.toContain(ids[0]);
    expect(refreshed.tasks.map(task => task.id)).not.toContain(ids[1]);
  });

it.each(['project', 'global'])('copies a chat attachment through the todo tool into durable %s storage', async (scope) => {
    const { pt, pid: projectId } = await setup();
    const pid = scope === 'global' ? '' : projectId;
    const { chatAttachmentDirForConversation } = await import('../../../src/main/util/project-layout');
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const { createProjectTasksTool } = await import('../../../src/core-agent/src/tools/project-tasks-tool');
    const sourceDir = chatAttachmentDirForConversation(TEST_UID, 'c-attachment');
    fs.mkdirSync(sourceDir, { recursive: true });
    const source = path.join(sourceDir, 'brief.txt');
    fs.writeFileSync(source, 'The actual document, not just its name.');
    const tool = createProjectTasksTool(createProjectTasksHandler(TEST_UID, pid, 'c-attachment', new Map()));
    const receipt = JSON.parse((await tool.execute({ action: 'create', content: 'Review attached brief' }, { state: {} })).content);
    const added = await tool.execute({ action: 'add_attachment', task_id: receipt.task.id, source_path: source }, { state: {} });
    expect(added.isError).toBe(false);
    expect(JSON.parse(added.content).task.attachments).toEqual(['brief.txt']);
    const dir = pid ? path.join(path.dirname(taskFile(pid, receipt.task.id)), '..', 'task_attachments', receipt.task.id) : globalAttachDir(receipt.task.id);
    expect(fs.readFileSync(path.join(dir, 'brief.txt'), 'utf8')).toBe('The actual document, not just its name.');
    fs.writeFileSync(source, 'Must not replace the saved document');
    const repeat = await tool.execute({ action: 'add_attachment', task_id: receipt.task.id, source_path: source }, { state: {} });
    expect(repeat.isError).toBe(true);
    expect(JSON.parse(repeat.content).error).toBe('attachment_already_exists');
    fs.unlinkSync(source);
    expect(fs.readFileSync(path.join(dir, 'brief.txt'), 'utf8')).toBe('The actual document, not just its name.');
    expect(await pt.getTask(TEST_UID, pid, receipt.task.id)).toMatchObject({ attachments: ['brief.txt'], status: 'todo' });
    expect(JSON.parse((await tool.execute({ action: 'get', task_id: receipt.task.id }, { state: {} })).content).task.attachments).toEqual(['brief.txt']);
    const deleted = await tool.execute({ action: 'delete', task_id: receipt.task.id }, { state: {} });
    expect(JSON.parse(deleted.content)).toEqual({ ok: true, task_id: receipt.task.id, deleted: true });
    expect(await pt.getTask(TEST_UID, pid, receipt.task.id)).toBeNull();
    expect(fs.existsSync(dir)).toBe(false);

  });

it('rejects foreign files, symlink escapes, missing files, unsupported files and oversized inputs without changing a todo', async () => {
    const { pt, pid } = await setup();
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const workspace = path.join(tmpDir, 'allowed');
    fs.mkdirSync(workspace);
    const outside = path.join(tmpDir, 'foreign.txt');
    fs.writeFileSync(outside, 'private');
    fs.symlinkSync(outside, path.join(workspace, 'escape.txt'));
    fs.writeFileSync(path.join(workspace, 'program.exe'), 'exe');
    const oversized = path.join(workspace, 'big.txt');
    fs.writeFileSync(oversized, '');
    fs.truncateSync(oversized, pt.TASK_ATTACHMENT_MAX_BYTES + 1);
    const created = await pt.createTask(TEST_UID, pid, { content: 'No attachment on failure' });
    if (!created.ok) throw new Error('fixture failed');
    const handler = createProjectTasksHandler(TEST_UID, pid, '', new Map(), {}, { workingDir: workspace });
    for (const source of [outside, path.join(workspace, 'escape.txt'), path.join(workspace, 'missing.txt'),
      path.join(workspace, 'program.exe'), oversized, 'relative.txt']) {
      expect((await handler.addAttachment!(created.task.id, source)).ok).toBe(false);
      expect(await pt.getTask(TEST_UID, pid, created.task.id)).toEqual(created.task);
      expect(await pt.listTaskAttachments(TEST_UID, pid, created.task.id)).toEqual([]);
    }
    const valid = path.join(workspace, 'valid.txt'); fs.writeFileSync(valid, 'Valid');
    expect((await handler.addAttachment!('t_000000000000', valid)).error).toBe('task_not_found');
    const users = await import('../../../src/main/features/users');
    users.activateUser('other');
    expect((await handler.addAttachment!(created.task.id, valid)).error).toBe('account_changed');
  });

it('preserves the first attachment when two additions race for the same name', async () => {
    const { pt, pid } = await setup();
    const task = await pt.createTask(TEST_UID, pid, { content: 'Race attachment' });
    if (!task.ok) throw new Error('fixture failed');
    const results = await Promise.all(['First', 'Second'].map(value =>
      pt.uploadTaskAttachment(TEST_UID, pid, task.task.id, 'brief.txt', Buffer.from(value), { overwrite: false })));
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.filter(r => !r.ok)).toEqual([{ ok: false, error: 'attachment_already_exists' }]);
    expect(await pt.listTaskAttachments(TEST_UID, pid, task.task.id)).toEqual(['brief.txt']);
  });

it('removes partial attachment bytes after a disk failure and permits a clean retry', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Recoverable attachment' });
    if (!created.ok) throw new Error('fixture failed');
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const source = path.join(tmpDir, 'brief.txt'); fs.writeFileSync(source, 'Complete bytes');
    const handler = createProjectTasksHandler(TEST_UID, pid, '', new Map(), {}, { workingDir: tmpDir });
    const original = nativeFs.promises.writeFile;
    const spy = vi.spyOn(nativeFs.promises, 'writeFile').mockImplementation(async (target, body, options) => {
      if (String(target).includes('.pending-')) {
        await original(target, 'partial', options);
        throw Object.assign(new Error('injected disk full'), { code: 'ENOSPC' });
      }
      return original(target, body, options);
    });
    syncBuiltinESMExports();
    try {
      expect(await handler.addAttachment!(created.task.id, source)).toEqual({ ok: false, error: 'write_failed' });
      expect(await pt.listTaskAttachments(TEST_UID, pid, created.task.id)).toEqual([]);
      expect(fs.readdirSync(path.join(path.dirname(taskFile(pid, created.task.id)), '..', 'task_attachments', created.task.id))).toEqual([]);
      expect(await pt.getTask(TEST_UID, pid, created.task.id)).toEqual(created.task);
      expect(taskLogs.some(args => args[0] === 'warn' && args[1] === 'attachment upload')).toBe(true);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect((await handler.addAttachment!(created.task.id, source)).ok).toBe(true);
  });

it('does not gain access to the destination project workspace when attaching from a different conversation scope', async () => {
    const { pt, pid } = await setup();
    const { setWorkspacePath } = await import('../../../src/main/features/user_workspace');
    const current = path.join(tmpDir, 'current-workspace'), other = path.join(tmpDir, 'other-workspace');
    fs.mkdirSync(current); fs.mkdirSync(other);
    setWorkspacePath(TEST_UID, current); setWorkspacePath(TEST_UID, other, pid);
    const source = path.join(current, 'brief.txt'), foreign = path.join(other, 'private.txt');
    fs.writeFileSync(source, 'Current conversation document'); fs.writeFileSync(foreign, 'Unrelated document');
    const created = await pt.createTask(TEST_UID, pid, { content: 'Receive the current document' });
    if (!created.ok) throw new Error('fixture failed');
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const handler = createProjectTasksHandler(TEST_UID, pid, '', new Map(), {}, { sourceProjectId: '' });
    expect((await handler.addAttachment!(created.task.id, foreign)).ok).toBe(false);
    expect((await handler.addAttachment!(created.task.id, source)).ok).toBe(true);
    expect(await pt.listTaskAttachments(TEST_UID, pid, created.task.id)).toEqual(['brief.txt']);
  });

it('keeps failed deletes recoverable without logging private paths or attachment names', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Private work' });
    if (!created.ok) throw new Error('task fixture failed');
    const name = 'private-customer-acquisition.txt';
    expect((await pt.uploadTaskAttachment(TEST_UID, pid, created.task.id, name, Buffer.from('data'))).ok).toBe(true);
    const secretPath = taskFile(pid, created.task.id);
    const original = nativeFs.promises.unlink;
    const spy = vi.spyOn(nativeFs.promises, 'unlink').mockImplementation(async target => {
      if (String(target) === secretPath) throw Object.assign(new Error(`Private customer operation denied: ${secretPath}`), { code: 'EACCES' });
      return original(target);
    });
    syncBuiltinESMExports();
    try {
      expect(await pt.deleteTask(TEST_UID, pid, created.task.id)).toEqual({ ok: false, error: 'delete_failed' });
      expect(await pt.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ id: created.task.id });
      const output = JSON.stringify(taskLogs);
      expect(output).toContain('EACCES');
      for (const value of [secretPath, name, TEST_UID, pid, created.task.id, 'Private customer operation denied']) expect(output).not.toContain(value);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(await pt.deleteTask(TEST_UID, pid, created.task.id)).toEqual({ ok: true });
  });

it('persists a registered global owner, rejects unavailable or cross-account owners, and clears assignment', async () => {
    const { pt } = await setup();
    const agents = await import('../../../src/main/features/agents');
    const owner = await agents.createCustomAgent({ name: 'GlobalOwner' });
    if (!owner) throw new Error('agent fixture failed');
    const created = await pt.createTask(TEST_UID, '', { content: 'Assigned globally', owner_agent_id: owner.agent_id, owner_agent: 'Stale name' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(await pt.getTask(TEST_UID, '', created.task.id)).toMatchObject({ owner_agent: 'GlobalOwner', owner_agent_id: owner.agent_id });
    expect(await pt.updateTask(TEST_UID, '', created.task.id, { owner_agent_id: 'missing' }))
      .toEqual({ ok: false, error: 'owner_not_bound' });
    expect(await pt.createTask('other-account', '', { content: 'Wrong account', owner_agent_id: owner.agent_id }))
      .toEqual({ ok: false, error: 'owner_not_bound' });
    expect(await pt.listTasks('other-account', '')).toEqual([]);
    expect((await pt.getTask(TEST_UID, '', created.task.id))?.owner_agent_id).toBe(owner.agent_id);
    agents.setAgentEnabledForActiveUser(owner.agent_id, false);
    expect(await pt.updateTask(TEST_UID, '', created.task.id, { owner_agent_id: owner.agent_id }))
      .toEqual({ ok: false, error: 'owner_not_bound' });
    expect((await pt.updateTask(TEST_UID, '', created.task.id, { owner_agent: '', owner_agent_id: '' })).ok).toBe(true);
    expect(await pt.getTask(TEST_UID, '', created.task.id)).not.toHaveProperty('owner_agent_id');
  });

it('isolates identical task ids and attachment names across accounts and scopes after reload', async () => {
    const { pt, projects, pid } = await setup();
    const other = await projects.createProject(TEST_UID, 'Other project');
    if (!other.ok) throw new Error('project fixture failed');
    const tid = 't_aabbccddeeff';
    const scopes = [
      { uid: TEST_UID, pid: '', content: 'Global reminder' },
      { uid: TEST_UID, pid, content: 'Project reminder' },
      { uid: TEST_UID, pid: other.project.project_id, content: 'Other project reminder' },
      { uid: 'other-account', pid: '', content: 'Private reminder' },
    ];
    for (const scope of scopes) {
      expect((await pt.uploadTaskAttachment(scope.uid, scope.pid, tid, 'brief.txt', Buffer.from(scope.content))).ok).toBe(true);
      expect((await pt.createTask(scope.uid, scope.pid, { id: tid, content: scope.content })).ok).toBe(true);
    }

    vi.resetModules();
    const reloaded = await import('../../../src/main/features/project_tasks');
    const paths = await import('../../../src/main/paths');
    expect((await reloaded.updateTask(TEST_UID, pid, tid, { status: 'done' })).ok).toBe(true);
    expect((await reloaded.deleteTask(TEST_UID, '', tid)).ok).toBe(true);
    expect(await reloaded.listTasks(TEST_UID, '')).toEqual([]);
    expect(await reloaded.listTaskAttachments(TEST_UID, '', tid)).toEqual([]);
    for (const scope of scopes.slice(1)) {
      expect(await reloaded.listTasks(scope.uid, scope.pid)).toEqual([
        expect.objectContaining({ id: tid, content: scope.content,
          status: scope.pid === pid ? 'done' : 'todo', attachments: ['brief.txt'] }),
      ]);
      const dir = scope.pid
        ? paths.projectTaskAttachmentsDir(scope.uid, scope.pid, tid)
        : paths.userTaskAttachmentsDir(scope.uid, tid);
      expect(fs.readFileSync(path.join(dir, 'brief.txt'), 'utf8')).toBe(scope.content);
    }
  });

it('persists, updates, attaches, and deletes a to-do without any project', async () => {
    const pt = await import('../../../src/main/features/project_tasks');
    const events: Array<{ uid: string; pid: string }> = [];
    pt.onTasksChanged((event) => events.push(event));

    // The editor can stage files before the task JSON exists, even for users
    // who have no projects at all.
    const tid = 't_aaaaaaaaaaaa';
    expect(await pt.uploadTaskAttachment(TEST_UID, '', tid, 'brief.txt', Buffer.from('global')))
      .toMatchObject({ ok: true, name: 'brief.txt' });
    const created = await pt.createTask(TEST_UID, '', { id: tid, content: 'Account-wide reminder' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.attachments).toEqual(['brief.txt']);
    expect(fs.existsSync(globalTaskFile(tid))).toBe(true);
    expect(fs.readFileSync(path.join(globalAttachDir(tid), 'brief.txt'), 'utf-8')).toBe('global');
    expect((await pt.listTasks(TEST_UID, '')).map((task) => task.id)).toEqual([tid]);

    const updated = await pt.updateTask(TEST_UID, '', tid, { status: 'progress' });
    expect(updated.ok && updated.task.status).toBe('progress');
    expect(await pt.createTask(TEST_UID, '', { content: 'Cannot assign globally', owner_agent: 'Agent' }))
      .toEqual({ ok: false, error: 'owner_not_bound' });

    expect(await pt.deleteTask(TEST_UID, '', tid)).toEqual({ ok: true });
    expect(fs.existsSync(globalTaskFile(tid))).toBe(false);
    expect(fs.existsSync(globalAttachDir(tid))).toBe(false);
    expect(events).toEqual([
      { uid: TEST_UID, pid: '' },
      { uid: TEST_UID, pid: '' },
      { uid: TEST_UID, pid: '' },
    ]);
  });

it.each(['project', 'global'] as const)('keeps repeated %s updates read-only, then persists a real edit with the same status', async (scope) => {
    const { pt, pid: projectId } = await setup();
    const pid = scope === 'project' ? projectId : '';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T16:21:17Z'));
    try {
      const created = await pt.createTask(TEST_UID, pid, { content: 'Paused prerequisite' });
      if (!created.ok) throw new Error('task fixture failed');
      const id = created.task.id;
      const file = pid ? taskFile(pid, id) : globalTaskFile(id);
      const before = await pt.getTask(TEST_UID, pid, id);
      const bytes = fs.readFileSync(file, 'utf8');
      const modified = fs.statSync(file).mtimeMs;
      const events: unknown[] = [];
      pt.onTasksChanged(event => events.push(event));
      vi.setSystemTime(new Date('2026-10-23T16:21:58Z'));

      // Historical pause trace: todo_tasks.update sent the existing status.
      expect(await pt.updateTask(TEST_UID, pid, id, { status: 'todo' })).toEqual({ ok: true, task: before });
      expect(await pt.updateTask(TEST_UID, pid, id, { content: '  Paused prerequisite  ', due_at: null }))
        .toEqual({ ok: true, task: before });
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
      expect(fs.statSync(file).mtimeMs).toBe(modified);
      expect(events).toEqual([]);

      // Equal status must not conceal a changed requirement or bypass checks.
      expect(await pt.updateTask(TEST_UID, pid, id, { status: 'todo', due_at: '2026-02-30' }))
        .toEqual({ ok: false, error: 'due_invalid' });
      expect(await pt.updateTask(TEST_UID, pid, id, { status: 'todo', owner_agent_id: 'unbound' }))
        .toEqual({ ok: false, error: 'owner_not_bound' });
      expect(await pt.updateTask(TEST_UID, pid, id, { status: 'todo' }, { expectedStatus: 'progress' }))
        .toEqual({ ok: false, error: 'status_conflict' });
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
      expect(events).toEqual([]);
      expect(await pt.updateTask(TEST_UID, pid, id, { status: 'todo', content: 'Authorized revised requirement' }))
        .toMatchObject({ ok: true, task: { content: 'Authorized revised requirement', updated_at: '2026-10-23T16:21:58.000Z', status_changed_at: '2026-10-23T16:21:17.000Z' } });
      expect(events).toHaveLength(1);
      vi.resetModules();
      const reopened = await import('../../../src/main/features/project_tasks');
      expect(await reopened.getTask(TEST_UID, pid, id)).toMatchObject({ content: 'Authorized revised requirement', status: 'todo' });
    } finally { vi.useRealTimers(); }
  });

it.each(['progress', 'review', 'done'] as const)('does not refresh timestamps when reapplying %s', async status => {
    const { pt, pid } = await setup();
    const storage = await import('../../../src/main/storage');
    const clock = vi.spyOn(storage, 'nowIso').mockReturnValue('2026-10-23T16:21:17');
    try {
      const created = await pt.createTask(TEST_UID, pid, { content: 'Existing work' });
      if (!created.ok) throw new Error('task fixture failed');
      const changed = await pt.updateTask(TEST_UID, pid, created.task.id, { status });
      if (!changed.ok) throw new Error('status fixture failed');
      const bytes = fs.readFileSync(taskFile(pid, created.task.id), 'utf8');
      const events: unknown[] = [];
      pt.onTasksChanged(event => events.push(event));
      clock.mockReturnValue('2026-10-23T16:21:58');
      const repeated = status === 'done' ? await pt.completeTask(TEST_UID, pid, created.task.id)
        : await pt.updateTask(TEST_UID, pid, created.task.id, { status });
      expect(repeated).toEqual(changed);
      expect(fs.readFileSync(taskFile(pid, created.task.id), 'utf8')).toBe(bytes);
      expect(events).toEqual([]);
    } finally { clock.mockRestore(); }
  });

it('rejects a stale status transition without changing the newer result or notifying a false update', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Already reviewed' });
    if (!created.ok) throw new Error('task fixture failed');
    const completed = await pt.completeTask(TEST_UID, pid, created.task.id);
    if (!completed.ok) throw new Error('completion fixture failed');
    const events: unknown[] = [];
    pt.onTasksChanged((event) => events.push(event));
    const rejected = await pt.updateTask(TEST_UID, pid, created.task.id,
      { status: 'progress' }, { expectedStatus: 'todo' });
    expect(rejected).toEqual({ ok: false, error: 'status_conflict' });
    expect(await pt.getTask(TEST_UID, pid, created.task.id)).toEqual(completed.task);
    expect(events).toEqual([]);
    // A deliberate manual reopen still works; only the stale conditional
    // operation is rejected, not the user's ordinary status control.
    expect((await pt.updateTask(TEST_UID, pid, created.task.id, { status: 'todo' })).ok).toBe(true);
    expect(await pt.getTask(TEST_UID, pid, created.task.id)).toMatchObject({ status: 'todo' });
    expect(events).toHaveLength(1);
  });

it('status→done stamps done_at; back to todo clears it', async () => {
    const { pt, pid } = await setup();
    const c = await pt.createTask(TEST_UID, pid, { content: 't' });
    if (!c.ok) return;
    const done = await pt.completeTask(TEST_UID, pid, c.task.id);
    expect(done.ok).toBe(true);
    if (done.ok) {
      expect(done.task.status).toBe('done');
      expect(done.task.done_at).toBeTruthy();
      expect(done.task).not.toHaveProperty('result_ref');
    }
    const reopened = await pt.updateTask(TEST_UID, pid, c.task.id, { status: 'todo' });
    if (reopened.ok) expect(reopened.task.done_at).toBeUndefined();
  });

it('update rejects an unbound owner; delete removes the file', async () => {
    const { pt, pid } = await setup();
    const c = await pt.createTask(TEST_UID, pid, { content: 't' });
    if (!c.ok) return;
    const bad = await pt.updateTask(TEST_UID, pid, c.task.id, { owner_agent_id: 'nope' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('owner_not_bound');
    const del = await pt.deleteTask(TEST_UID, pid, c.task.id);
    expect(del.ok).toBe(true);
    expect(fs.existsSync(taskFile(pid, c.task.id))).toBe(false);
    expect((await pt.deleteTask(TEST_UID, pid, c.task.id)).ok).toBe(false); // gone
  });

it('validates update boundaries and can clear optional fields and ownership', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, {
      content: 'original\ndetail',
      owner_agent: 'Researcher',
      owner_agent_id: BOUND_AGENT,
    });
    if (!created.ok) throw new Error('create failed');

    expect(await pt.updateTask(TEST_UID, pid, created.task.id, { content: ' ' }))
      .toEqual({ ok: false, error: 'content_empty' });
    expect(await pt.updateTask(TEST_UID, pid, created.task.id, {
      content: 'x'.repeat(pt.TASK_CONTENT_MAX + 1),
    })).toEqual({ ok: false, error: 'content_too_long' });
    expect(await pt.updateTask(TEST_UID, pid, created.task.id, { status: 'invalid' as any }))
      .toEqual({ ok: false, error: 'bad_status' });

    const cleared = await pt.updateTask(TEST_UID, pid, created.task.id, {
      content: 'Updated work',
      owner_agent: '',
      owner_agent_id: '',
    });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.task.content).toBe('Updated work');
      expect(cleared.task.owner_agent).toBeUndefined();
      expect(cleared.task.owner_agent_id).toBeUndefined();
      expect(cleared.task).not.toHaveProperty('result_ref');
    }
    expect(await pt.updateTask(TEST_UID, 'p_ffffffffffff', created.task.id, {}))
      .toEqual({ ok: false, error: 'project_not_found' });
    expect(await pt.updateTask(TEST_UID, pid, 't_ffffffffffff', {}))
      .toEqual({ ok: false, error: 'task_not_found' });
  });

it('serializes host execution links and persists the latest association', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Conversation-owned task' });
    if (!created.ok) throw new Error('create failed');

    const [first, later] = await Promise.all([
      pt.updateTask(TEST_UID, pid, created.task.id, {
        status: 'progress',
        origin_cid: 'conv_first',
      }),
      pt.updateTask(TEST_UID, pid, created.task.id, {
        status: 'review',
        origin_cid: 'conv_later',
      }),
    ]);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.task.origin_cid).toBe('conv_first');
    expect(later.ok).toBe(true);
    if (later.ok) {
      expect(later.task.status).toBe('review');
      expect(later.task.origin_cid).toBe('conv_later');
    }
    expect(JSON.parse(fs.readFileSync(taskFile(pid, created.task.id), 'utf-8')).origin_cid)
      .toBe('conv_later');
  });


it('keeps read-only task navigation associated with current local scope through cold loads, edits and deletion', async () => {
  const { pt, pid } = await setup();
  const tid = 't_323232323232';
  const project = await pt.createTask(TEST_UID, pid, { id: tid, content: 'Project review', origin_cid: 'project-chat' });
  const global = await pt.createTask(TEST_UID, '', { id: tid, content: 'Global review', origin_cid: 'global-chat' });
  expect(project.ok && global.ok).toBe(true);
  vi.resetModules();
  const cold = await import('../../../src/main/features/project_tasks');
  expect(await cold.listTaskSearchRows(TEST_UID, pid)).toEqual([
    { id: tid, content: 'Project review', status: 'todo', origin_cid: 'project-chat' },
  ]);
  expect(await cold.listTaskSearchRows(TEST_UID, '')).toEqual([
    { id: tid, content: 'Global review', status: 'todo', origin_cid: 'global-chat' },
  ]);
  const before = fs.readFileSync(taskFile(pid, tid));
  await cold.listTaskSearchRows(TEST_UID, pid);
  expect(fs.readFileSync(taskFile(pid, tid))).toEqual(before);
  expect(await cold.listTaskSearchRows('other-local-user', pid)).toEqual([]);
  expect((await cold.updateTask(TEST_UID, pid, tid, { content: 'Reviewed project', origin_cid: 'new-chat', status: 'done' })).ok).toBe(true);
  expect(await cold.listTaskSearchRows(TEST_UID, pid)).toEqual([
    { id: tid, content: 'Reviewed project', status: 'done', origin_cid: 'new-chat' },
  ]);
  expect((await cold.deleteTask(TEST_UID, pid, tid)).ok).toBe(true);
  expect(await cold.listTaskSearchRows(TEST_UID, pid)).toEqual([]);
  expect((await cold.listTaskSearchRows(TEST_UID, ''))[0]).toMatchObject({ origin_cid: 'global-chat' });
});

// Commander project continuity (Common/docs/plans/commander-project-continuity.md
// §3.2(2)): a to-do records when its current status began and keeps one
// bounded result note. The "since the user was last here" digest reads both to
// say what finished, where the result is, and what is stuck.
describe('project_tasks › status time and result note', () => {
  it('opens a to-do with Unix seconds and legacy ISO times without changing its due date', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Draft the launch brief' });
    if (!created.ok) throw new Error(created.error);
    const id = created.task.id;
    fs.writeFileSync(taskFile(pid, id), JSON.stringify({ ...created.task,
      created_at: 1795399200, updated_at: '2026-11-23T11:00:00+08:00',
      status_changed_at: 1795399200, due_at: '2026-11-30' }));

    const read = await pt.getTask(TEST_UID, pid, id);
    expect(read).toMatchObject({ created_at: '2026-11-23T02:00:00.000Z',
      status_changed_at: '2026-11-23T02:00:00.000Z', due_at: '2026-11-30' });
    expect(Date.parse(read!.updated_at)).toBe(1795402800000);
  });
  it('stamps when the current status began, and only a status change moves it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { pt, pid } = await setup();
      const at = (iso: string) => { vi.setSystemTime(new Date(iso)); return Date.parse(iso); };
      const began = at('2026-11-16T08:00:00');
      const created = await pt.createTask(TEST_UID, pid, { content: 'Draft the launch brief' });
      if (!created.ok) throw new Error(created.error);
      const id = created.task.id;
      expect(Date.parse((created.task as any).status_changed_at)).toBe(began);
      // An edit that leaves the status alone is not a status change.
      at('2026-11-16T09:00:00');
      const edited = await pt.updateTask(TEST_UID, pid, id, { content: 'Draft the Lumen launch brief' });
      expect(edited.ok && Date.parse((edited.task as any).status_changed_at)).toBe(began);
      const moved = at('2026-11-16T10:00:00');
      const review = await pt.updateTask(TEST_UID, pid, id, { status: 'review' });
      expect(review.ok && Date.parse((review.task as any).status_changed_at)).toBe(moved);
      // Saving the same status again keeps the time the review began.
      at('2026-11-16T11:00:00');
      expect((await pt.updateTask(TEST_UID, pid, id, { status: 'review' })).ok).toBe(true);
      expect(Date.parse(((await pt.getTask(TEST_UID, pid, id)) as any).status_changed_at)).toBe(moved);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps one bounded result note with its kind, replaces it, clears it, and refuses an invalid one without writing', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Compare competitor prices' });
    if (!created.ok) throw new Error(created.error);
    const id = created.task.id;
    const note = (patch: Record<string, unknown>) => pt.updateTask(TEST_UID, pid, id, patch as never);
    expect((await note({ status: 'review', note: '对比表在资料库 price.xlsx', note_kind: 'result' })).ok).toBe(true);
    expect(await pt.getTask(TEST_UID, pid, id)).toMatchObject({ note: '对比表在资料库 price.xlsx', note_kind: 'result' });
    // Only the latest note is kept: it is what the user needs on return.
    expect((await note({ status: 'progress', note: '需要店铺后台的登录授权', note_kind: 'blocker' })).ok).toBe(true);
    expect(await pt.getTask(TEST_UID, pid, id)).toMatchObject({ note: '需要店铺后台的登录授权', note_kind: 'blocker' });
    // A note past 300 characters or an unknown kind is refused, and the stored note stays.
    const before = fs.readFileSync(taskFile(pid, id), 'utf8');
    expect((await note({ note: 'x'.repeat(301), note_kind: 'result' })).ok).toBe(false);
    expect((await note({ note: 'Sent', note_kind: 'excuse' })).ok).toBe(false);
    expect(fs.readFileSync(taskFile(pid, id), 'utf8')).toBe(before);
    expect((await note({ note: 'x'.repeat(300), note_kind: 'result' })).ok).toBe(true);
    // An empty note clears both fields.
    const cleared = await note({ note: '' });
    expect(cleared.ok).toBe(true);
    const stored = await pt.getTask(TEST_UID, pid, id);
    expect(stored).not.toHaveProperty('note');
    expect(stored).not.toHaveProperty('note_kind');
  });

  // A pause is not a result or a blocker: on "pause, wait for me to come back"
  // Commander wrote "project paused, waiting for the user" notes (2 of 6 runs,
  // commander-benchmark-optimization P4). The CLI bridge mirrors this field.
  it('asks for a concrete user action on a confirmed blocker and preserves guidance for results and pauses', async () => {
    const { pid } = await setup();
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const { createProjectTasksTool } = await import('../../../src/core-agent/src/tools/project-tasks-tool');
    const tool = createProjectTasksTool(createProjectTasksHandler(TEST_UID, pid, 'c-note', new Map()));
    const { note, note_kind: kind } = (tool.inputSchema as any).properties;
    expect(note.description).toContain('what was delivered and where');
    expect(note.description).toContain('ask the user for a specific action');
    expect(note.description).toContain('Explain the obstacle.');
    expect(note.description).toContain('Not for a pause or a plan.');
    expect(kind.description).toMatch(/blocker only for a confirmed obstacle requiring user action/i);
    expect(kind.description).toContain('a specific check if the fix is unknown');
  });

  // Auto-advance selects only `todo` tasks (project_driver.ts nextActionableTask).
  // A user's coordinating Agent created every hand-off as `progress`, so the
  // enabled auto-advance never ran one (U005, 2026-11). The CLI bridge mirrors this field.
  it('marks work not yet started as todo, because auto-advance runs only todo', async () => {
    const { pid } = await setup();
    const { createProjectTasksHandler } = await import('../../../src/main/features/project_tasks_tool_handler');
    const { createProjectTasksTool } = await import('../../../src/core-agent/src/tools/project-tasks-tool');
    const tool = createProjectTasksTool(createProjectTasksHandler(TEST_UID, pid, 'c-status', new Map()));
    const status = (tool.inputSchema as any).properties.status.description as string;
    expect(status).toContain('Create/update: use run target status, else todo if unstarted (only todo auto-advances).');
  });

  it('projects only the saved local note through result, blocker and clear', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Review the draft' });
    if (!created.ok) throw new Error(created.error);
    const id = created.task.id;
    const readView = async () => pt.taskView((await pt.getTask(TEST_UID, pid, id))!);
    expect(await pt.updateTask(TEST_UID, pid, id, { note: 'Original result', note_kind: 'result' })).toMatchObject({ ok: true });
    expect(await readView()).toMatchObject({ note: 'Original result', note_kind: 'result' });
    expect(await pt.updateTask(TEST_UID, pid, id, { note: 'Access needed', note_kind: 'blocker' })).toMatchObject({ ok: true });
    expect(await readView()).toMatchObject({ note: 'Access needed', note_kind: 'blocker' });
    expect(await pt.updateTask(TEST_UID, pid, id, { note: '' })).toMatchObject({ ok: true });
    const cleared = await readView();
    expect(cleared).not.toHaveProperty('note');
    expect(cleared).not.toHaveProperty('note_kind');
  });

  it('round-trips 300 Unicode characters in a private result note', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Collect results' });
    if (!created.ok) throw new Error('task creation failed');
    const id = created.task.id;
    const note = '核'.repeat(100) + '📌'.repeat(200);
    expect(await pt.updateTask(TEST_UID, pid, id, { note })).toMatchObject({ ok: true });
    expect(await pt.getTask(TEST_UID, pid, id)).toMatchObject({ note, note_kind: 'result' });
    expect(await pt.updateTask(TEST_UID, pid, id, { note: note + 'x' })).toMatchObject({
      ok: false, error: 'note_too_long',
    });
    expect(await pt.getTask(TEST_UID, pid, id)).toMatchObject({ note, note_kind: 'result' });
  });

  it('reads a to-do saved before status times and notes existed', async () => {
    const { pt, pid } = await setup();
    const created = await pt.createTask(TEST_UID, pid, { content: 'Legacy item', status: 'review' });
    if (!created.ok) throw new Error(created.error);
    const file = taskFile(pid, created.task.id);
    const { status_changed_at: _time, note: _note, note_kind: _kind, ...legacy } = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(legacy));
    const read = await pt.getTask(TEST_UID, pid, created.task.id);
    expect(read).toMatchObject({ id: created.task.id, content: 'Legacy item', status: 'review' });
    expect(read).not.toHaveProperty('note');
  });
});
