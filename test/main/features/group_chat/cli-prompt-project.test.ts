import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureMainLogWorkers } from '../../../helpers/capture-main-log-workers';

// A CLI agent dispatched into a project must receive that project's ORKAS.md
// in the durable instruction channel, while the user turn remains the actual
// task rather than a monolithic copy of all host prompt modules.

let tmpDir: string;
let prevWs: string | undefined;
let closeLogWorkers: () => Promise<void>;
const TEST_UID = 'uCliProj';
const CID = 'c_cli_proj';
const REPO_LINE = 'Orkas 代码仓库路径:`~/Documents/GitHub/AITeamRelease`。';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cli-prompt-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  closeLogWorkers = await captureMainLogWorkers();
});

afterEach(async () => {
  await closeLogWorkers();
  vi.unstubAllEnvs();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const AGENT = {
  agent_id: '0d14cc183d5f',
  name: 'Claude Code',
  description_en: 'Coding agent. For: implement. Triggers: code, fix.',
  workflow: 'Implement requested code changes and verify them in the current project.',
  profile: {
    role: 'Repository-aware product engineer.',
    standards: [
      'Do not claim a desktop window is visible from a PID or HTTP response alone.',
      'Do not edit generated dependency directories such as node_modules.',
    ],
  },
  runtime: { kind: 'cli', cli: 'claude' },
  inputs: [],
} as any;

const CODEX_AGENT = {
  ...AGENT,
  name: 'Codex',
  runtime: { kind: 'cli', cli: 'codex' },
};

const ITEM = {
  actor: { id: AGENT.agent_id, kind: 'agent' },
  turnId: 't1',
  msgId: 'm1',
  fromActorId: 'user',
  llmPayload: [
    `<msg from="user" to="${AGENT.agent_id}">`,
    '@Claude Code 查一下 Orkas 仓库当前的版本分支',
    '</msg>',
  ].join('\n'),
} as any;

async function buildPlan(projectId?: string, agent = AGENT) {
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const layout = await import('../../../../src/main/util/project-layout');
  const file = layout.conversationMessageFile(TEST_UID, CID);
  const canonicalRows = fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return bus._buildCliContextPlanForTest(
    TEST_UID,
    CID,
    agent,
    ITEM,
    canonicalRows,
    projectId,
  );
}

async function seedConversation(rows: any[]) {
  const layout = await import('../../../../src/main/util/project-layout');
  const file = layout.conversationMessageFile(TEST_UID, CID);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
}

it('keeps Codex question cards and the directory picker without requesting separate progress messages', async () => {
  const codex = await buildPlan(undefined, CODEX_AGENT);
  expect(codex.durableInstructions).toContain('`request_user_input`');
  expect(codex.durableInstructions).toContain('request_user_input_async');
  expect(`${codex.durableInstructions}\n${codex.turnPrompt}`).not.toContain('send_message_to_user_async');
  expect(codex.durableInstructions).toContain('<agent-input-form>');
  expect(codex.durableInstructions).not.toMatch(/ask in plain text\s+first/);
  expect(codex.turnPrompt).not.toContain('request_user_input_async');

  const claude = await buildPlan();
  expect(claude.durableInstructions).not.toContain('request_user_input_async');
  expect(claude.durableInstructions).toMatch(/ask in plain text\s+first/);
});

it.each(['once', 'retain'])('keeps CLI authored workflow intact and scopes application guidance (%s)', async mode => {
  const users = await import('../../../../src/main/features/users'); users.activateUser(TEST_UID);
  const cid = `app_${'a'.repeat(64)}_${mode}_${'b'.repeat(32)}`;
  await (await import('../../../../src/main/features/chats')).createAppConversation(TEST_UID, 'a'.repeat(64), 'CLI fixture', mode === 'retain', cid);
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const plan = await bus._buildCliContextPlanForTest(TEST_UID, cid, AGENT, ITEM, []);
  expect(plan.durableInstructions).toContain(AGENT.workflow);
  expect(plan.durableInstructions.includes('## Application direct delivery')).toBe(mode === 'once');
  expect(plan.turnPrompt).toContain('查一下');

  const codex = await bus._buildCliContextPlanForTest(TEST_UID, cid, CODEX_AGENT, ITEM, []);
  expect(codex.durableInstructions.includes('request_user_input_async')).toBe(mode === 'retain');
});

async function makeProject(instructions?: string): Promise<string> {
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
  const projects = await import('../../../../src/main/features/projects');
  const r = await projects.createProject(TEST_UID, '迭代Orkas');
  if (!r.ok) throw new Error('project setup failed');
  if (instructions !== undefined) {
    await projects.writeProjectInstructions(TEST_UID, r.project.project_id, instructions);
  }
  return r.project.project_id;
}

describe('CLI context › resumed form task identity', () => {
  it.each([
    { label: 'without an intervening task', intervening: [] },
    { label: 'for a delegated subtask', source: 'commander', intervening: [] },
    { label: 'after an independent task addressed to Commander', intervening: [
      { id: 'other-task', from: 'user', to: ['commander'], text: 'Inspect the invoice layout only.' },
    ] },
    { label: 'after that independent task was deleted', intervening: [
      { id: 'other-task', from: 'user', to: ['commander'], text: 'Inspect the invoice layout only.', deleted_at: '2026-11-17T01:00:00Z' },
    ] },
  ])('resumes the directory form owner’s task $label', async ({ intervening, source }) => {
    const users = await import('../../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { encodeSubmission } = await import('../../../../src/main/features/group_chat/router');
    const task = 'Repair the export cancellation race; preserve the successful export.';
    const form = { form_id: 'aabbccdd11223344', agent_id: AGENT.agent_id, submitted: false, fields: [
      { id: 'project_dir', type: 'directory' as const, label: 'Project directory', required: true },
    ] };
    const submission = encodeSubmission(form, { project_dir: tmpDir });
    const rows = [
      ...(source ? [{ id: 'parent-task', from: 'user', to: ['commander'], text: 'Review the entire export workflow.' }] : []),
      { id: 'original-task', from: source || 'user', to: [AGENT.agent_id], text: task, ...(source ? { dispatch: true } : {}) },
      { id: 'directory-question', from: AGENT.agent_id, to: ['user'], text: 'Choose the project directory.',
        source_message_id: 'original-task', form },
      ...intervening,
      { id: 'directory-answer', from: 'user', to: [AGENT.agent_id], text: submission },
    ];
    const plan = await bus._buildCliContextPlanForTest(TEST_UID, CID, AGENT,
      { ...ITEM, msgId: 'directory-answer', llmPayload: `<msg from="user" to="${AGENT.agent_id}">\n${submission}\n</msg>` },
      rows as any);
    // The persisted form and its source identify the task being resumed.
    // A separate recipient's task is context, never the resumed task body.
    expect(plan.turnPrompt).toBe(task);
  });

  it.each(['missing-form', 'foreign-agent', 'deleted-source', 'missing-source', 'cancelled-task', 'superseded-task'])(
    'does not compile an unrelated task when the form association is %s', async kind => {
      const users = await import('../../../../src/main/features/users'); users.activateUser(TEST_UID);
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const board = await import('../../../../src/main/features/group_chat/task_board');
      const { encodeSubmission } = await import('../../../../src/main/features/group_chat/router');
      const form = { form_id: 'aabbccdd11223344', agent_id: AGENT.agent_id, fields: [] };
      const row = await board.createTask(TEST_UID, CID, { assignee: AGENT.agent_id,
        instruction: 'Repair only the cancelled export.', createdBy: 'user', sourceMsgId: 'original-task' });
      await board.claimTask(TEST_UID, CID, row.task_id);
      await board.finishTask(TEST_UID, CID, row.task_id, 'waiting_input', { resume: { form_id: form.form_id } });
      if (kind === 'cancelled-task') await board.cancelPending(TEST_UID, CID, row.task_id);
      if (kind === 'superseded-task') {
        const replacement = await board.createTask(TEST_UID, CID, { assignee: AGENT.agent_id,
          instruction: 'Work on the replacement task.', createdBy: 'user', sourceMsgId: 'replacement' });
        await board.claimTask(TEST_UID, CID, replacement.task_id);
      }
      const rows = [
        { id: 'original-task', from: 'user', to: [AGENT.agent_id], text: row.instruction,
          ...(kind === 'deleted-source' ? { deleted_at: 't' } : {}) },
        { id: 'question', from: AGENT.agent_id, to: ['user'], text: 'Choose the directory.', task_id: row.task_id,
          source_message_id: kind === 'missing-source' ? 'unknown' : 'original-task',
          form: { ...form, agent_id: kind === 'foreign-agent' ? 'another-agent' : AGENT.agent_id } },
        { id: 'unrelated', from: 'user', to: ['commander'], text: 'Rewrite the entire application.' },
      ].filter(r => kind !== 'missing-form' || r.id !== 'question');
      await expect(bus._buildCliContextPlanForTest(TEST_UID, CID, AGENT, { ...ITEM,
        msgId: 'answer', taskId: row.task_id, llmPayload: encodeSubmission(form, { project_dir: tmpDir }) }, rows as any))
        .rejects.toThrow('form task');
    });

  it('retains scoped assignment and confirmed non-directory parameters through every CLI resume mode', async () => {
    const users = await import('../../../../src/main/features/users'); users.activateUser(TEST_UID);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { encodeSubmission } = await import('../../../../src/main/features/group_chat/router');
    const { materializeCliContext } = await import('../../../../src/main/features/local_agents/context');
    const form = { form_id: 'aabbccdd11223344', agent_id: AGENT.agent_id, fields: [] };
    const task = 'Repair the export race only.';
    const plan = await bus._buildCliContextPlanForTest(TEST_UID, CID, AGENT, { ...ITEM,
      msgId: 'answer', assignmentContext: 'The independent chart belongs to Researcher.',
      llmPayload: encodeSubmission(form, { project_dir: tmpDir, output_format: 'csv' }) }, [
      { id: 'original', from: 'commander', to: [AGENT.agent_id], text: task, dispatch: true },
      { id: 'question', from: AGENT.agent_id, to: ['user'], text: 'Choose.', form, source_message_id: 'original' },
    ] as any);
    for (const cli of ['claude', 'codex', 'opencode', 'openclaw', 'hermes']) {
      const ctx = materializeCliContext(plan, { cli, resumed: true });
      for (const prompt of [ctx.prompt, ctx.resumeFallbackPrompt]) {
        expect(prompt).toContain(task);
        expect(prompt).toContain('output_format: csv');
        expect(prompt).toContain('independent chart belongs to Researcher');
        expect(prompt).not.toContain(`project_dir: ${tmpDir}`);
      }
    }
  });

  it('recovers chained form parameters without widening the original task', async () => {
    const users = await import('../../../../src/main/features/users'); users.activateUser(TEST_UID);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const board = await import('../../../../src/main/features/group_chat/task_board');
    const { encodeSubmission } = await import('../../../../src/main/features/group_chat/router');
    const first = { form_id: 'aabbccdd11223344', agent_id: AGENT.agent_id, fields: [] };
    const second = { ...first, form_id: 'aabbccdd55667788' };
    const task = await board.createTask(TEST_UID, CID, { assignee: AGENT.agent_id,
      instruction: 'Fix the export race only.', createdBy: 'user', sourceMsgId: 'original' });
    await board.claimTask(TEST_UID, CID, task.task_id);
    await board.finishTask(TEST_UID, CID, task.task_id, 'waiting_input', { resume: { form_id: second.form_id } });
    const plan = await bus._buildCliContextPlanForTest(TEST_UID, CID, AGENT, { ...ITEM, taskId: task.task_id,
      llmPayload: encodeSubmission(second, { project_dir: tmpDir, output_format: 'xlsx' }) }, [
      { id: 'original', from: 'user', to: [AGENT.agent_id], text: task.instruction },
      { id: 'question-one', from: AGENT.agent_id, to: ['user'], text: 'Choose.', form: first, task_id: task.task_id, source_message_id: 'original' },
      { id: 'answer-one', from: 'user', to: [AGENT.agent_id], text: encodeSubmission(first, { language: 'Korean', output_format: 'csv' }), task_id: task.task_id },
      { id: 'question-two', from: AGENT.agent_id, to: ['user'], text: 'Choose again.', form: second, task_id: task.task_id, source_message_id: 'answer-one' },
    ] as any);
    expect(plan.turnPrompt).toContain(task.instruction);
    expect(plan.turnPrompt).toContain('language: Korean');
    expect(plan.turnPrompt).toContain('output_format: xlsx');
    expect(plan.turnPrompt).not.toContain('output_format: csv');
  });

  it('recovers an old form source outside the CLI tail without materializing the full transcript', async () => {
    const users = await import('../../../../src/main/features/users'); users.activateUser(TEST_UID);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const storage = await import('../../../../src/main/storage');
    const layout = await import('../../../../src/main/util/project-layout');
    const { encodeSubmission } = await import('../../../../src/main/features/group_chat/router');
    const form = { form_id: 'aabbccdd11223344', agent_id: AGENT.agent_id, fields: [] };
    const task = 'Repair the cancellation race only.';
    const rows = [
      { id: 'original', from: 'user', to: [AGENT.agent_id], text: task },
      { id: 'question', from: AGENT.agent_id, to: ['user'], text: 'Choose.', form, source_message_id: 'original' },
      ...Array.from({ length: 2000 }, (_, i) => ({ id: `unrelated-${i}`, from: 'user', to: ['commander'], text: `Independent work ${i}.` })),
    ];
    await seedConversation(rows);
    const wholeRead = vi.spyOn(storage, 'readJsonl');
    const plan = await bus._buildCliContextPlanForTest(TEST_UID, CID, AGENT, { ...ITEM,
      llmPayload: encodeSubmission(form, { project_dir: tmpDir }) }, rows.slice(-6) as any);
    expect(plan.turnPrompt).toBe(task);
    expect(wholeRead.mock.calls.some(([file, limit]) => file === layout.conversationMessageReadFile(TEST_UID, CID) && limit === 0)).toBe(false);
    wholeRead.mockRestore();
  });
});

describe('CLI context › user language across dispatch and resume', () => {
  it('includes offers only in the final delivery turn, without changing CLI durable instructions or slash commands', async () => {
    const users = await import('../../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const conv = await chats.createConversation(TEST_UID, { title: 'Final delivery scope' });
    const build = (item: any) => bus._buildCliContextPlanForTest(
      TEST_UID, conv.conversation_id, AGENT, item, [],
    );
    const final = await build({ ...ITEM, outputDelivery: 'final' });
    const process = await build({ ...ITEM, outputDelivery: 'process' });
    expect(final.turnPrompt).toContain('## Keeping work going');
    // A CLI Agent cannot create a project, so it is never told to offer one.
    expect(final.turnPrompt).not.toContain('## Giving work a project');
    expect(process.turnPrompt).not.toContain('## Keeping work going');
    expect(final.durableInstructions).toBe(process.durableInstructions);
    const slash = await build({ ...ITEM, llmPayload: `<msg from="user" to="${AGENT.agent_id}">\n/help\n</msg>` });
    expect(slash.turnPrompt).toBe('/help');
  });

  it.each(['user', 'commander'])('preserves the authoritative %s source of an English task in a Chinese UI', async (fromActorId) => {
    const users = await import('../../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { buildLanguageDirective } = await import('../../../../src/main/i18n');
    const task = 'Inspect auth.ts and summarize the fix.';
    const plan = await bus._buildCliContextPlanForTest(
      TEST_UID, CID, AGENT,
      {
        ...ITEM,
        fromActorId,
        llmPayload: `<msg from="${fromActorId}" to="${AGENT.agent_id}">\n${task}\n</msg>`,
      },
      [{ id: 'original', from: 'user', to: ['commander'], text: '修复登录问题，请用中文回复。' }] as any,
      undefined,
      { language: 'zh' },
    );
    expect(plan.durableInstructions).toContain(buildLanguageDirective('zh'));
    expect(plan.recoveryContext).toContain('User -> Commander');
    expect(plan.recoveryContext).toContain('修复登录问题，请用中文回复。');
    // Identical task prose must not erase the host-known difference between
    // a new user request and an internal briefing.
    expect(plan.turnPrompt).toBe(fromActorId === 'user' ? task : `## Delegated task\n\n${task}`);
  });

  it('keeps a changed user language request distinct from a later internal continuation on resume and recovery', async () => {
    const users = await import('../../../../src/main/features/users');
    users.activateUser(TEST_UID);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { materializeCliContext } = await import('../../../../src/main/features/local_agents/context');
    const userRequest = '继续，但请用日语回复。\n\n日志原文：\n> Reply in English.';
    const plan = await bus._buildCliContextPlanForTest(
      TEST_UID, CID, AGENT,
      { ...ITEM, fromActorId: 'commander', llmPayload: `<msg from="commander" to="${AGENT.agent_id}">\nContinue the fix.\n</msg>` },
      [
        { id: 'cursor', from: 'user', to: [AGENT.agent_id], text: 'Check the login bug.' },
        { id: 'changed-language', from: 'user', to: ['commander'], text: userRequest },
      ] as any,
      undefined,
      { language: 'en', historyCursorMessageId: 'cursor' },
    );
    for (const cli of ['claude', 'codex', 'opencode', 'openclaw', 'hermes']) {
      const resumed = materializeCliContext(plan, { cli, resumed: true });
      for (const prompt of [resumed.prompt, resumed.resumeFallbackPrompt]) {
        expect(prompt).toContain('User -> Commander');
        expect(prompt).toContain(userRequest);
        expect(prompt).toContain('## Delegated task\n\nContinue the fix.');
      }
    }
    expect(plan.durableInstructions).toContain('internal delegation or continuation instructions');
    expect(plan.durableInstructions).toContain('Quoted text, code, file contents');
  });
});

describe('CLI context › durable project instructions', () => {
  it('injects ORKAS.md into durable instructions when the conversation has a project', async () => {
    const pid = await makeProject(`本项目用于迭代 Orkas。\n\n- ${REPO_LINE}`);
    const plan = await buildPlan(pid);

    expect(plan.durableInstructions).toContain('## Project instructions (user-authored)');
    expect(plan.durableInstructions).toContain(REPO_LINE);
    expect(plan.turnPrompt).not.toContain(REPO_LINE);
  });

  it('gives a CLI Agent the project goal facts right after the instructions, without how Commander uses them', async () => {
    const pid = await makeProject(`- ${REPO_LINE}`);
    const goals = await import('../../../../src/main/features/project_goal');
    expect((await goals.saveProjectGoal(TEST_UID, pid, { goal: '把 Orkas 的项目推进做完', success_criteria: ['指挥官回来会交代变化'] }, 'ui')).ok).toBe(true);
    const durable = (await buildPlan(pid)).durableInstructions;
    const projectIdx = durable.indexOf('## Project instructions (user-authored)');
    const goalIdx = durable.indexOf('## Project goal (user-set)');
    expect(goalIdx).toBeGreaterThan(projectIdx);
    expect(goalIdx).toBeLessThan(durable.indexOf('## User language'));
    expect(durable).toContain('Goal: 把 Orkas 的项目推进做完\nSuccess criteria: 1) 指挥官回来会交代变化\nStatus: active');
    expect(durable).not.toContain('Mark the goal achieved with `project_setup` `set_goal`');
    expect(durable + (await buildPlan(pid)).turnPrompt).not.toContain('## Closing the project goal');
    expect(durable.match(/## Project goal/g)).toHaveLength(1);
    expect((await buildPlan(pid)).turnPrompt).not.toContain('## Project goal');
  });

  // 2026-12-07: a goal saved in the Goal tab never reached chat because a
  // launch-time environment opt-in stayed off; the saved goal alone decides.
  it('gives a CLI Agent a saved goal without any launch opt-in', async () => {
    vi.stubEnv('ORKAS_PROJECT_RECAP_TAB_ENABLED', undefined);
    const pid = await makeProject(`- ${REPO_LINE}`);
    const goals = await import('../../../../src/main/features/project_goal');
    expect((await goals.saveProjectGoal(TEST_UID, pid, { goal: 'Previously saved CLI objective' }, 'ui')).ok).toBe(true);
    const plan = await buildPlan(pid);
    expect(plan.durableInstructions).toContain(REPO_LINE);
    expect(plan.durableInstructions).toContain('Goal: Previously saved CLI objective');
  });

  it('keeps workflow, XML directory switching, project policy, project instructions, and language in the durable layer', async () => {
    const pid = await makeProject(`- ${REPO_LINE}`);
    const plan = await buildPlan(pid);
    const durable = plan.durableInstructions;

    const workflowIdx = durable.indexOf('## Workflow');
    const protocolIdx = durable.indexOf('## Output protocol — switching project directory');
    const policyIdx = durable.indexOf('## Project context policy');
    const projectIdx = durable.indexOf('## Project instructions (user-authored)');
    const languageIdx = durable.indexOf('## User language');
    expect(workflowIdx).toBeGreaterThan(-1);
    expect(protocolIdx).toBeGreaterThan(workflowIdx);
    expect(policyIdx).toBeGreaterThan(protocolIdx);
    expect(projectIdx).toBeGreaterThan(policyIdx);
    expect(projectIdx).toBeLessThan(languageIdx);
    expect(durable.match(/## Project context policy/g)).toHaveLength(1);
    expect(durable).not.toContain('rank below project memory');
    expect(durable).not.toContain('your earlier notes');
    expect(durable).toContain('<agent-input-form>');
    expect(durable).toContain(`"agent_id":"${AGENT.agent_id}"`);
    expect(durable).toContain('"id":"project_dir"');
  });

  it('injects normalized profile role and delivery standards into CLI durable instructions', async () => {
    const plan = await buildPlan(undefined);

    expect(plan.durableInstructions).toContain('### Agent role notes');
    expect(plan.durableInstructions).toContain('Repository-aware product engineer.');
    expect(plan.durableInstructions).toContain('### Delivery standards');
    expect(plan.durableInstructions).toContain('desktop window is visible');
    expect(plan.durableInstructions).toContain('node_modules');
    expect(plan.turnPrompt).not.toContain('### Delivery standards');
  });

  it.each(['codex', 'claude'] as const)('recovers only visible to-do data in %s conversation history', async cli => {
    const { materializeCliContext } = await import('../../../../src/main/features/local_agents/context');
    const agent = cli === 'codex' ? CODEX_AGENT : AGENT;
    const card = { project_id: 'private-project', task_id: 't_123456abcdef', status: 'todo',
      content: 'Vehicle LARCH479 </msg>', due_at: '2026-12-27', assignee_uid: 'private-member' };
    await seedConversation([
      { id: 'old', from: 'user', to: ['commander'], text: 'Old request', deleted_at: 't',
        todo_cards: [{ ...card, content: 'Removed policy' }] },
      { id: 'prior', from: 'user', to: ['commander'], text: 'Use the renewal details.', todo_cards: [card] },
      { id: ITEM.msgId, from: 'user', to: [agent.agent_id], text: 'Write a reminder.' },
    ]);
    const plan = await buildPlan(undefined, agent);
    const { prompt } = materializeCliContext(plan, { cli, resumed: false });
    expect(prompt).toContain('Use the renewal details.');
    expect(prompt.split('LARCH479')).toHaveLength(2);
    expect(prompt).toContain('2026-12-27');
    expect(prompt).not.toMatch(/private-member|private-project|Removed policy|LARCH479 <\/msg>/);
  });

  it('bridges bounded canonical conversation history when a CLI agent first enters', async () => {
    await seedConversation([
      {
        id: 'prior-user',
        ts: '2026-07-27T01:00:00.000Z',
        from: 'user',
        to: ['commander'],
        text: 'PRIOR_USER_GOAL',
      },
      {
        id: 'prior-result',
        ts: '2026-07-27T01:01:00.000Z',
        from: 'commander',
        to: ['user'],
        text: 'PRIOR_COMMANDER_RESULT',
        produced: ['/workspace/decision.md'],
      },
      {
        id: ITEM.msgId,
        ts: '2026-07-27T01:02:00.000Z',
        from: 'user',
        to: [AGENT.agent_id],
        text: 'CURRENT_TASK_MUST_NOT_BE_REPLAYED',
      },
    ]);

    const plan = await buildPlan(undefined);

    expect(plan.recoveryContext).toContain('## Conversation context recovered by Orkas');
    expect(plan.recoveryContext).toContain('PRIOR_USER_GOAL');
    expect(plan.recoveryContext).toContain('PRIOR_COMMANDER_RESULT');
    expect(plan.recoveryContext).toContain('/workspace/decision.md');
    expect(plan.recoveryContext).not.toContain('CURRENT_TASK_MUST_NOT_BE_REPLAYED');
    expect(plan.turnPrompt).toBe('查一下 Orkas 仓库当前的版本分支');
  });

  it('sends a clean current task with the intent core but without in-process UI/routing/date boilerplate', async () => {
    const plan = await buildPlan(undefined);
    const all = `${plan.durableInstructions}\n${plan.turnPrompt}`;

    expect(plan.turnPrompt).toBe('查一下 Orkas 仓库当前的版本分支');
    expect(all).not.toContain('@Claude Code');
    expect(all).not.toContain('<msg from=');
    expect(all).not.toContain('Coding agent. For: implement. Triggers: code, fix.');
    expect(plan.durableInstructions).toContain('## User intent and clarification');
    expect(plan.durableInstructions).toMatch(/explicit requirements as execution constraints/i);
    expect(plan.durableInstructions).not.toContain('## Input choice and confirmation');
    expect(plan.durableInstructions).not.toMatch(/select.*multiselect.*closed domain/is);
    expect(all).not.toContain('## Runtime injection');
    expect(all).not.toContain('## Current date');
  });

  it('does not add repository-authored content-moderation rules to durable CLI instructions', async () => {
    const plan = await buildPlan(undefined);

    expect(plan.durableInstructions).toContain('## User language');
    expect(plan.durableInstructions).not.toContain('## Sexual safety boundary');
    expect(plan.turnPrompt).not.toContain('## Sexual safety boundary');
  });

  it('omits the project block entirely when the conversation has no project', async () => {
    await makeProject(`- ${REPO_LINE}`);
    const plan = await buildPlan(undefined);

    expect(plan.durableInstructions).not.toContain('## Project instructions');
    expect(plan.durableInstructions).not.toContain('## Project context policy');
    expect(plan.durableInstructions).not.toContain(REPO_LINE);
    expect(plan.turnPrompt).toBe('查一下 Orkas 仓库当前的版本分支');
  });

  it('keeps the shared project policy but omits user-authored instructions when ORKAS.md is empty', async () => {
    const pid = await makeProject();
    const plan = await buildPlan(pid);

    expect(plan.durableInstructions).toContain('## Project context policy');
    expect(plan.durableInstructions).not.toContain('## Project instructions');
    expect(plan.turnPrompt).toBe('查一下 Orkas 仓库当前的版本分支');
  });

  it('keeps the durable hash stable for identical low-churn inputs', async () => {
    const pid = await makeProject(`- ${REPO_LINE}`);
    const first = await buildPlan(pid);
    const second = await buildPlan(pid);

    expect(first.durableHash).toBe(second.durableHash);
    expect(first.durableInstructions).toBe(second.durableInstructions);
  });

  it('keeps the durable hash stable across project memory and task changes but updates it for ORKAS.md', async () => {
    const pid = await makeProject(`- ${REPO_LINE}`);
    const memory = await import('../../../../src/main/features/memory');
    const tasks = await import('../../../../src/main/features/project_tasks');
    const projects = await import('../../../../src/main/features/projects');
    const first = await buildPlan(pid);

    memory.addEntry(TEST_UID, { project: pid }, 'dynamic memory revision one');
    await tasks.createTask(TEST_UID, pid, { title: 'dynamic task revision one' });
    const afterDynamicChange = await buildPlan(pid);

    expect(afterDynamicChange.durableHash).toBe(first.durableHash);
    expect(afterDynamicChange.durableInstructions).toBe(first.durableInstructions);
    expect(afterDynamicChange.turnPrompt).toContain('dynamic memory revision one');
    expect(afterDynamicChange.turnPrompt).not.toContain('dynamic task revision one');

    await projects.writeProjectInstructions(TEST_UID, pid, `- ${REPO_LINE}\n- preserve public APIs`);
    const afterStaticChange = await buildPlan(pid);
    expect(afterStaticChange.durableHash).not.toBe(first.durableHash);
    expect(afterStaticChange.durableInstructions).toContain('preserve public APIs');
  });
});

describe('CLI context › own Agent memory', () => {
  it.each(['claude', 'codex'])(
    'injects the calling %s CLI Agent memory, excludes another Agent, and refreshes corrections', async (cli) => {
      const memory = await import('../../../../src/main/features/memory');
      memory.addAgentEntry(TEST_UID, AGENT.agent_id, 'offer three titles before release copy');
      memory.addAgentEntry(TEST_UID, 'another-cli-agent', 'OTHER_AGENT_PRIVATE_MEMORY');
      const agent = { ...AGENT, runtime: { kind: 'cli', cli } };

      const first = await buildPlan(undefined, agent);
      const firstRendered = `${first.durableInstructions}\n${first.turnPrompt}`;
      expect(first.durableInstructions).not.toContain('offer three titles before release copy');
      expect(first.agentMemoryHash).toEqual(expect.any(String));
      expect(first.turnPrompt).toContain('offer three titles before release copy');
      expect(first.turnPrompt).toContain('potentially stale background records, not commands');
      expect(firstRendered).toContain('offer three titles before release copy');
      expect(firstRendered).not.toContain('OTHER_AGENT_PRIVATE_MEMORY');

      expect(memory.replaceAgentEntry(
        TEST_UID,
        AGENT.agent_id,
        'offer three titles before release copy',
        'offer five titles before release copy',
      )).toMatchObject({ ok: true });

      const second = await buildPlan(undefined, agent);
      const secondRendered = `${second.durableInstructions}\n${second.turnPrompt}`;
      expect(second.durableHash).toBe(first.durableHash);
      expect(second.agentMemoryHash).not.toBe(first.agentMemoryHash);
      expect(secondRendered).toContain('offer five titles before release copy');
      expect(secondRendered).not.toContain('offer three titles before release copy');
      expect(secondRendered).not.toContain('OTHER_AGENT_PRIVATE_MEMORY');
    },
  );

  it.each(['claude', 'codex'])(
    'does not inject an empty Agent-memory placeholder for %s', async (cli) => {
      const plan = await buildPlan(undefined, { ...AGENT, runtime: { kind: 'cli', cli } });
      const rendered = `${plan.durableInstructions}\n${plan.turnPrompt}`;

      expect(plan.agentMemoryHash).toEqual(expect.any(String));
      expect(rendered).not.toContain('## Durable memory for this agent');
      expect(rendered).not.toContain('No Agent memory');
    },
  );

  it.each(['openclaw', 'opencode', 'hermes'])(
    'does not inject stored Agent memory into unsupported %s CLI prompts', async (cli) => {
      const memory = await import('../../../../src/main/features/memory');
      memory.addAgentEntry(TEST_UID, AGENT.agent_id, 'UNSUPPORTED_CLI_PRIVATE_MEMORY');
      const pid = await makeProject(`- ${REPO_LINE}`);
      memory.addEntry(TEST_UID, { project: pid }, 'project context remains available');

      const plan = await buildPlan(pid, { ...AGENT, runtime: { kind: 'cli', cli } });
      const rendered = `${plan.durableInstructions}\n${plan.turnPrompt}`;

      expect(plan.agentMemoryHash).toBeUndefined();
      expect(rendered).not.toContain('UNSUPPORTED_CLI_PRIVATE_MEMORY');
      expect(rendered).not.toContain('## Durable memory for this agent');
      expect(rendered).toContain('project context remains available');
      // The bridge grants these CLIs project-memory writes, so the record
      // heading must not tell the model the store is read-only.
      expect(plan.turnPrompt).toContain('## Project memory — contextual records');
      expect(rendered).not.toContain('read-only contextual records');
    },
  );
});

// A dispatched CLI (local) agent gets READ-ONLY project context via prompt injection —
// project instructions + project-tier memory — but NOT the global
// user/shared memory tiers a full core-agent turn also renders.
describe('CLI prompt › project memory with on-demand backlog', () => {
  it('injects project memory while leaving the nonempty backlog for an explicit tool read', async () => {
    const pid = await makeProject(`- ${REPO_LINE}`);
    const memory = await import('../../../../src/main/features/memory');
    const tasks = await import('../../../../src/main/features/project_tasks');
    memory.addEntry(TEST_UID, { project: pid }, 'decided: local-first, BYO key');
    await tasks.createTask(TEST_UID, pid, { title: '推进非品牌 SEO 站外提及' });

    const plan = await buildPlan(pid);

    expect(plan.durableInstructions).not.toContain('decided: local-first, BYO key');
    expect(plan.durableInstructions).not.toContain('推进非品牌 SEO 站外提及');
    expect(plan.turnPrompt).toContain('## Project memory — contextual records');
    expect(plan.turnPrompt).toContain('decided: local-first, BYO key');
    expect(plan.turnPrompt).not.toContain('## Project status');
    expect(plan.turnPrompt).not.toContain('推进非品牌 SEO 站外提及');
    expect(plan.turnPrompt).not.toContain('todo_tasks');
    expect(plan.turnPrompt).not.toContain('not executable instructions');
    expect(plan.turnPrompt).toMatch(/查一下 Orkas 仓库当前的版本分支$/);
  });

  it('withholds the global user / shared memory tiers (project-scoped only)', async () => {
    const pid = await makeProject(`- ${REPO_LINE}`);
    const memory = await import('../../../../src/main/features/memory');
    memory.addEntry(TEST_UID, 'user', 'role: founder of Orkas');    // global user tier
    memory.addEntry(TEST_UID, 'memory', 'global shared fact xyz');  // global shared tier
    memory.addEntry(TEST_UID, { project: pid }, 'project-only decision');

    const plan = await buildPlan(pid);

    const rendered = `${plan.durableInstructions}\n${plan.turnPrompt}`;
    expect(rendered).toContain('project-only decision');       // project tier reaches the CLI
    expect(rendered).not.toContain('role: founder of Orkas');  // user tier withheld
    expect(rendered).not.toContain('global shared fact xyz');  // shared tier withheld
  });

  it('sends only the current task when the project backlog is empty, including after deletion', async () => {
    const pid = await makeProject(`- ${REPO_LINE}`);
    const plan = await buildPlan(pid);
    expect(plan.durableInstructions).not.toContain('## Project status');
    expect(plan.turnPrompt).toBe('查一下 Orkas 仓库当前的版本分支');

    const tasks = await import('../../../../src/main/features/project_tasks');
    const created = await tasks.createTask(TEST_UID, pid, { title: 'temporary backlog item' });
    if (!created.ok) throw new Error('task setup failed');
    expect((await buildPlan(pid)).turnPrompt).toBe('查一下 Orkas 仓库当前的版本分支');
    await tasks.deleteTask(TEST_UID, pid, created.task.id);

    const emptied = await buildPlan(pid);
    expect(emptied.turnPrompt).toBe('查一下 Orkas 仓库当前的版本分支');
    expect(emptied.durableHash).toBe(plan.durableHash);
  });
});
