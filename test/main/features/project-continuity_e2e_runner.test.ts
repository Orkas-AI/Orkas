/**
 * Commander project continuity through the real runner assembly
 * (Common/docs/plans/commander-project-continuity.md §3.4, appendix A.1-A.2).
 *
 * The goal block sits in the stable prefix right after the project
 * instructions; Commander also gets how to use it and a named Agent the facts
 * only. The current updates block rides the turn tail of the project
 * Commander replying to the user and never on a turn
 * the host started to run a to-do. Real buildRunner wiring and stores; no
 * model or network call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

const uid = 'project-continuity-user';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-project-continuity-e2e-'));
  previous = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(uid);
  const auth = await import('../../../src/main/features/auth');
  const profile = await auth.addApiKey('anthropic', 'synthetic-no-network-key', 'Fixture');
  await auth.addEntry({ provider: 'anthropic', model: 'claude-opus-4-8', profileId: profile.profileId });
});

afterEach(async () => {
  await (await import('../../../src/main/features/search/indexer')).flushAll();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const projects = await import('../../../src/main/features/projects');
  const chats = await import('../../../src/main/features/chats');
  const goals = await import('../../../src/main/features/project_goal');
  const tasks = await import('../../../src/main/features/project_tasks');
  const { buildRunner } = await import('../../../src/main/model/core-agent/runner');
  const created = await projects.createProject(uid, '店铺运营');
  if (!created.ok) throw new Error('project fixture failed');
  const pid = created.project.project_id;
  const here = (await chats.createConversation(uid, { title: '今天', projectId: pid })).conversation_id;
  const elsewhere = (await chats.createConversation(uid, { title: '昨天', projectId: pid })).conversation_id;
  const build = (cid: string, extra: Record<string, unknown> = {}) => buildRunner({
    sessionId: extra.agentId ? `gmember-${cid}-${extra.agentId}` : `gconv-${cid}`,
    userId: uid, cid, projectId: pid, ...extra,
  });
  return { projects, chats, goals, tasks, pid, here, elsewhere, build };
}

describe('project continuity › real runner assembly', () => {
  // Requester-confirmed 2026-11-27: a named Agent in a project may look
  // through this project's other conversations; it defaults to the current
  // one and gets neither all projects nor the list action.
  it('scopes chat_history per actor: named Agent current+project, Commander unchanged, outside a project current only', async () => {
    const { here, build } = await fixture();
    const historyOf = async (built: any) => (built.runner as any).tools.get('chat_history');
    const named = await historyOf(await build(here, { agentId: 'a_writer' }));
    expect(named.inputSchema.properties.scope.enum).toEqual(['current', 'project']);
    expect(named.inputSchema.properties.scope.description).toBe("Default current. Use project for this project's earlier conversations.");
    expect(named.inputSchema.properties.action.enum).not.toContain('list');

    const commander = await historyOf(await build(here));
    expect(commander.inputSchema.properties.scope.enum).toEqual(['current', 'project', 'all']);
    expect(commander.inputSchema.properties.action.enum).toContain('list');

    const chats = await import('../../../src/main/features/chats');
    const { buildRunner } = await import('../../../src/main/model/core-agent/runner');
    const loose = (await chats.createConversation(uid, { title: '项目外' })).conversation_id;
    const outside = await historyOf(await buildRunner({ sessionId: `gmember-${loose}-a_writer`, userId: uid, cid: loose, agentId: 'a_writer' }));
    expect(outside.inputSchema.properties.scope.enum).toEqual(['current']);
  });

  // 2026-12-07: a goal saved in the Goal tab was withheld from Commander
  // because a launch-time environment opt-in stayed off, so Commander invented
  // a goal when asked to break the project's goal down. Saving it is enough.
  it('gives a goal saved in the Goal tab to new Commander and named Agent turns without a launch opt-in', async () => {
    vi.stubEnv('ORKAS_PROJECT_RECAP_TAB_ENABLED', undefined);
    const { projects, goals, pid, here, build } = await fixture();
    expect((await projects.writeProjectInstructions(uid, pid, 'Keep applying this project rule.')).ok).toBe(true);
    expect((await goals.saveProjectGoal(uid, pid, { goal: 'Previously saved project objective' }, 'ui')).ok).toBe(true);
    for (const options of [{}, { agentId: 'a_writer' }]) {
      const built = await build(here, options);
      expect(built.resolvedSystemPrompt).toContain('Keep applying this project rule.');
      expect(built.resolvedSystemPrompt).toContain('Goal: Previously saved project objective');
    }
    expect((await build(here)).turnEphemeral).toContain('## Closing the project goal');
    expect((await build(here, { agentId: 'a_writer' })).turnEphemeral).not.toContain('## Closing the project goal');
  });

  it('puts the goal right after the project instructions: Commander with how to use it, a named Agent the facts only', async () => {
    const { projects, goals, pid, here, build } = await fixture();
    expect((await projects.writeProjectInstructions(uid, pid, '报表金额一律用人民币元。')).ok).toBe(true);
    expect((await goals.saveProjectGoal(uid, pid, {
      goal: '三个月内把店铺月销\n做到 10 万', success_criteria: ['月销连续两个月不低于 10 万', '退货率不高于 5%'],
    }, 'ui')).ok).toBe(true);

    const commander = (await build(here)).resolvedSystemPrompt;
    const rules = commander.indexOf('## Project instructions (user-authored)');
    const goal = commander.indexOf('## Project goal (user-set)');
    expect(rules).toBeGreaterThanOrEqual(0);
    expect(goal).toBeGreaterThan(rules);
    const goalSection = commander.slice(goal).split(/\n#{1,2} /, 1)[0];
    expect(goalSection).toMatch(/^## Project goal \(user-set\)\n\nGoal: 三个月内把店铺月销 做到 10 万\n/);
    expect(goalSection).toContain('Success criteria: 1) 月销连续两个月不低于 10 万; 2) 退货率不高于 5%\nStatus: active\n\n'
      + "- Plan, prioritize and report the project's work against this goal.\n");
    expect(goalSection).toContain('- Mark the goal achieved with `project_setup` `set_goal` when the user has confirmed every success criterion, including by approving all results they require, or explicitly agrees to mark it achieved. With no criteria, confirmation of the whole goal is sufficient. Your own assessment alone is not enough. The goal is not part of the project rules.');
    // The goal is stable configuration, never this turn's volatile tail; the
    // offer to close it rides the tail of the turn Commander delivers.
    const commanderTurn = (await build(here)).turnEphemeral;
    expect(commanderTurn).not.toContain('## Project goal');
    expect(commanderTurn).toContain('## Closing the project goal');
    expect(commanderTurn).toContain('asking whether to mark it achieved');
    expect(commander).not.toContain('## Closing the project goal');

    const agentBuilt = await build(here, { agentId: 'a_writer' });
    const agent = agentBuilt.resolvedSystemPrompt;
    expect(agent).toContain('Goal: 三个月内把店铺月销 做到 10 万');
    expect(agent).toContain('Status: active');
    expect(agent).not.toContain('Mark the goal achieved with `project_setup` `set_goal`');
    expect(agent).not.toContain("against this goal");
    expect(agentBuilt.turnEphemeral).not.toContain('## Closing the project goal');

    expect((await goals.saveProjectGoal(uid, pid, { success_criteria: [], status: 'achieved' }, 'ui')).ok).toBe(true);
    const achieved = await build(here);
    expect(achieved.resolvedSystemPrompt).toContain('Success criteria: none set\nStatus: achieved');
    expect(achieved.turnEphemeral).not.toContain('## Closing the project goal');
    expect((await goals.saveProjectGoal(uid, pid, { goal: '' }, 'ui')).ok).toBe(true);
    expect((await build(here)).resolvedSystemPrompt).not.toContain('## Project goal');
  });

  it('provides current updates on each user-facing Commander turn without saving view state', async () => {
    const { tasks, pid, here, elsewhere, build } = await fixture();
    const heading = '## Current project updates';
    const { projectLocalDir } = await import('../../../src/main/paths');
    const created = await tasks.createTask(uid, pid, { content: 'Q4 新品清单' });
    if (!created.ok) throw new Error(created.error);
    await tasks.recordTaskExecution(uid, pid, created.task.id, elsewhere);
    expect((await tasks.updateTask(uid, pid, created.task.id, { status: 'review', note: '清单在资料库 q4-list.xlsx', note_kind: 'result' })).ok).toBe(true);
    const legal = await tasks.createTask(uid, pid, { content: '续约条款由法务审核' });
    if (!legal.ok) throw new Error(legal.error);
    await tasks.recordTaskExecution(uid, pid, legal.task.id, elsewhere);
    const blocker = '法务需要你提供最新签字版合同';
    expect((await tasks.updateTask(uid, pid, legal.task.id, { status: 'progress', note: blocker, note_kind: 'blocker' })).ok).toBe(true);
    // A digest covers the whole seconds before it; the user comes back in the next one.
    await new Promise((resolve) => setTimeout(resolve, 1020 - (Date.now() % 1000)));

    const hostRun = await build(here, { hostTodoRun: true });
    expect(hostRun.turnEphemeral).not.toContain(heading);
    expect((await build(here, { agentId: 'a_writer', outputDelivery: 'final' })).turnEphemeral).not.toContain(heading);

    const commander = await build(here);
    expect(commander.turnEphemeral).toContain(heading);
    expect(commander.turnEphemeral).toContain(`- Awaiting the user's review (1): ${created.task.id} "Q4 新品清单"`);
    expect(commander.turnEphemeral).toContain('note: "清单在资料库 q4-list.xlsx"');
    expect(commander.turnEphemeral).toContain(`- Stuck (1): ${legal.task.id} "续约条款由法务审核", note: "${blocker}"`);
    expect(commander.turnEphemeral).toContain('overall project progress or to resume the whole project');
    expect(commander.turnEphemeral).toContain('including on to-dos owned by others');
    expect(commander.turnEphemeral).toContain('tell the user directly what they need to do next');
    expect(commander.resolvedSystemPrompt).not.toContain(heading);
    expect((await build(here)).turnEphemeral).toContain(heading);
    expect(fs.existsSync(path.join(projectLocalDir(uid, pid), 'recap-state.json'))).toBe(false);
  });
});

describe('project continuity › model memory writes', () => {
  it('records personal memory provenance and keeps user memory read-only to named Agents', async () => {
    const { pid, here, build } = await fixture();
    const memoryTool = (built: Awaited<ReturnType<typeof build>>) => {
      const tools = (built.runner as any).tools as Map<string, any>;
      return tools.get('cross_session_memory');
    };
    const write = async (built: Awaited<ReturnType<typeof build>>, input: Record<string, unknown>) =>
      JSON.parse((await memoryTool(built).execute(input, { workingDir: root, state: {} })).content);
      const commander = await build(here);
      expect(memoryTool(commander).description).not.toContain('<handback');
      expect((await write(commander, { action: 'add', target: 'user', content: '汇报一律先给结论。' })).ok).toBe(true);
      expect((await write(commander, { action: 'add', target: 'project', content: '店铺后台每周一导出订单。' })).ok).toBe(true);
      const agent = await build(here, { agentId: 'a_writer' });
      expect(memoryTool(agent).description).toContain('User memory is read-only: what the user tells you about themselves or how you should work is saved from this conversation later; do not hand it back or copy it into project memory.');
      // Inside a project a named Agent's default scope is the project.
      expect((await write(agent, { action: 'add', content: '表格先核对行数。' })).ok).toBe(true);
      // A named Agent may not write user memory: refused before the store.
      expect((await write(agent, { action: 'add', target: 'user', content: '不该写入。' })).ok).toBe(false);
      const { readStore } = await import('../../../src/main/features/memory-store');
      const user = readStore(uid, { kind: 'user' });
      const project = readStore(uid, { kind: 'project', projectId: pid });
      expect(user.map(row => [row.author, row.text])).toEqual([['commander', '汇报一律先给结论。']]);
      expect(project.map(row => row.text)).toEqual(expect.arrayContaining(['表格先核对行数。', '店铺后台每周一导出订单。']));
      expect(project).toHaveLength(2);
      expect(project.every(row => row.author === undefined)).toBe(true);

  });
});
