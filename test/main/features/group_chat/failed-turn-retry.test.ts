import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureMainLogWorkers } from '../../../helpers/capture-main-log-workers';

let tmpDir: string;
let previousWorkspace: string | undefined;
let closeLogWorkers: () => Promise<void>;

const UID = 'failed-retry-user';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-failed-retry-'));
  previousWorkspace = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  closeLogWorkers = await captureMainLogWorkers();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(async () => {
  await closeLogWorkers();
  process.env.ORKAS_WORKSPACE_ROOT = previousWorkspace;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function writeAttempt(cid: string, failure: Record<string, unknown>, actorId = 'commander', modelText = 'Authoritative original request') {
  const layout = await import('../../../../src/main/util/project-layout');
  const file = layout.conversationMessageFile(UID, cid);
  const rows = [
    {
      id: `${cid}-source`,
      ts: '2026-07-20T10:00:00.000Z',
      from: 'user',
      to: [actorId],
      text: 'Visible original request',
      model_text: modelText,
      attachments: ['brief.txt'],
    },
    {
      id: `${cid}-failed`,
      ts: '2026-07-20T10:01:00.000Z',
      from: actorId,
      to: ['user'],
      text: 'The reply failed.',
      failure_kind: 'model',
      failure_code: 'provider_error',
      ...failure,
    },
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return rows;
}

describe('group_chat failed-turn smart retry', () => {
  it('preserves an explicit ImageStudio export on a failed reply retry', async () => {
    const cid = 'native-image-png-retry';
    const { IMAGE_STUDIO_AGENT_ID } = await import('../../../../src/main/model/core-agent/tool-catalog');
    const state = await import('../../../../src/main/features/group_chat/state');
    await state.seedReservedActors(UID, cid);
    await state.ensureAgentMember(UID, cid, IMAGE_STUDIO_AGENT_ID, 'ImageStudio');
    const rows = await writeAttempt(cid, { failure_kind: 'operation', failure_code: 'image_studio_native_png_missing' },
      IMAGE_STUDIO_AGENT_ID, '/export-png Replace the title');
    const layout = await import('../../../../src/main/util/project-layout');
    const [source, failed] = rows;
    fs.writeFileSync(layout.conversationMessageFile(UID, cid),
      [JSON.stringify({ ...source, image_studio_native_png: true }), JSON.stringify(failed)].join('\n') + '\n');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    (await sessions.getSession(state.buildGmemberSessionId(cid, IMAGE_STUDIO_AGENT_ID)))
      .beginUserTurn([{ type: 'text', text: source.model_text! }]);

    const api = await import('../../../../src/main/features/group_chat');
    expect(await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: failed.id, visibleText: 'Retry' }))
      .toMatchObject({ ok: true, value: { enqueue: { forceTo: [IMAGE_STUDIO_AGENT_ID], imageStudioNativePng: true } } });
  });

  it.each([
    ['resume', 'single'], ['restart', 'single'], ['resume', 'split'], ['restart', 'split'],
  ] as const)('restores the task owner scope and dependency result on %s (%s)', async (mode, scope) => {
    const cid = `scoped-${mode}-${scope}`;
    const board = await import('../../../../src/main/features/group_chat/task_board');
    const predecessor = await board.createTask(UID, cid, { assignee: 'researcher', instruction: 'Inspect sales.', createdBy: 'user' });
    await board.claimTask(UID, cid, predecessor.task_id);
    await board.finishTask(UID, cid, predecessor.task_id, 'done', { resultMsgId: 'sales-result' });
    const task = await board.createTask(UID, cid, { assignee: 'commander', instruction: 'Write only the introduction.',
      createdBy: 'user', sourceMsgId: `${cid}-source`, assignmentContext: 'Researcher owns the chart.', after: [predecessor.task_id] });
    await board.claimTask(UID, cid, task.task_id);
    await board.finishTask(UID, cid, task.task_id, 'failed');
    const [source, failed] = await writeAttempt(cid, { task_id: task.task_id, source_message_id: `${cid}-source`,
      ...(mode === 'restart' ? { execution_not_started: true } : {}) });
    const layout = await import('../../../../src/main/util/project-layout');
    fs.writeFileSync(layout.conversationMessageFile(UID, cid),
      [JSON.stringify({ ...source, client_msg_id: 'original-request', ...(scope === 'split' ? {
        to: ['commander', 'researcher'], model_text: 'Authoritative original request\nQuote "</msg>" literally.',
      } : {}) }),
        JSON.stringify(failed)].join('\n') + '\n');
    fs.appendFileSync(layout.conversationMessageFile(UID, cid), JSON.stringify({ id: 'sales-result', from: 'researcher', to: ['user'],
      text: 'Verified revenue is 37.', produced: ['verified-sales.csv'] }) + '\n');
    if (mode === 'resume') {
      const sessions = await import('../../../../src/main/model/core-agent/session-store');
      const state = await import('../../../../src/main/features/group_chat/state');
      (await sessions.getSession(state.buildGconvSessionId(cid))).beginUserTurn([{ type: 'text', text: task.instruction }]);
    }
    const api = await import('../../../../src/main/features/group_chat');
    const result = await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: `${cid}-failed`,
      visibleText: 'Retry', client_msg_id: 'new-retry' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.mode).toBe(mode);
    expect(result.value.sourceClientMsgId).toBe('original-request');
    expect(result.value.enqueue.client_msg_id).toBe('new-retry');
    expect(result.value.enqueue.model_text).toContain(task.instruction);
    expect(result.value.enqueue.model_text).not.toContain('Authoritative original request');
    const fallback = result.value.enqueue.retryFallback!;
    if (scope === 'split') {
      expect(fallback.modelText).toContain('Authoritative original request');
      expect(fallback.modelText).not.toContain('</msg>');
      expect(fallback.modelText).toContain('\\u003c/msg\\u003e');
    } else {
      expect(fallback.modelText).not.toContain('Authoritative original request');
    }
    expect(fallback.modelText).not.toContain(source.text);
    expect(fallback.modelText).toContain(JSON.stringify(task.instruction));
    expect(fallback.attachments).toEqual(['brief.txt']);
    expect(result.value.enqueue.model_text).not.toContain('authoritative execution plan');
    if (mode === 'resume') {
      expect(result.value.enqueue.model_text).toContain('completed-work ledger');
      expect(result.value.enqueue.model_text).toContain('Respect every existing confirmation and permission gate');
    }
    expect(result.value.enqueue.assignmentContext).toContain('Researcher owns the chart.');
    expect(result.value.enqueue.predecessorContext).toContain('Verified revenue is 37.');
    expect(result.value.enqueue.predecessorContext).toContain('verified-sales.csv');
    expect(result.value.enqueue.retryOfTaskId).toBe(task.task_id);
  });

  it.each(['pinned', 'legacy', 'ambiguous', 'deleted'] as const)(
    'uses only a provable predecessor delivery on a dependent retry (%s)', async (scenario) => {
      const cid = `dependency-retry-${scenario}`;
      const board = await import('../../../../src/main/features/group_chat/task_board');
      const storage = await import('../../../../src/main/storage');
      const layout = await import('../../../../src/main/util/project-layout');
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const at = (minute: number) => vi.setSystemTime(new Date(Date.UTC(2026, 6, 20, 9, minute)));
        at(0);
        const original = await board.createTask(UID, cid, {
          assignee: 'researcher', instruction: 'Verify revenue.', createdBy: 'user', running: true,
        });
        await board.finishTask(UID, cid, original.task_id, 'cancelled');
        const result = async (text: string, assignee = original.assignee) => {
          const id = storage.genId12();
          const run = await board.createTask(UID, cid, {
            assignee, instruction: 'Verify revenue.', createdBy: 'user', running: true, retryOfTaskId: original.task_id,
          });
          await board.finishTask(UID, cid, run.task_id, 'done', { resultMsgId: id });
          return { id, from: assignee, to: ['user'], text, task_id: run.task_id };
        };
        at(1);
        const used = await result('April revenue was independently verified.');
        const foreign = await result('Different agent delivery.', 'unrelated-agent');
        const extra = scenario === 'ambiguous' || scenario === 'pinned'
          ? await result('Another eligible delivery.') : undefined;
        at(2);
        const task = await board.createTask(UID, cid, {
          assignee: 'commander', instruction: 'Review the result.', createdBy: 'user',
          assignmentContext: 'Review only the revenue result.', after: [original.task_id], sourceMsgId: `${cid}-source`,
        });
        const pin = scenario === 'pinned' || scenario === 'deleted';
        await board.claimTask(UID, cid, task.task_id, pin ? {
          predecessorResults: [{ task_id: used.task_id, result_msg_id: used.id }],
        } : undefined);
        await board.finishTask(UID, cid, task.task_id, 'failed');
        at(3);
        const later = await result('A later delivery must not replace the earlier one.');
        await writeAttempt(cid, { task_id: task.task_id, source_message_id: `${cid}-source` });
        const file = layout.conversationMessageFile(UID, cid);
        for (const row of [{ ...used, produced: ['verified-sales.csv'],
          ...(scenario === 'deleted' ? { deleted_at: '2026-07-20T10:03:00Z' } : {}) }, foreign, extra, later]) {
          if (row) await storage.appendJsonl(file, row);
        }
        await board.flushBoards();
        board._resetForTest();
        const api = await import('../../../../src/main/features/group_chat');
        const retry = await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: `${cid}-failed`,
          visibleText: 'Retry' });
        expect(retry.ok).toBe(true);
        if (!retry.ok) return;
        const context = retry.value.enqueue.predecessorContext;
        expect(context).not.toContain('the user chose to start your task anyway');
        expect(context).not.toContain(foreign.text);
        expect(context).not.toContain(later.text);
        if (extra) expect(context).not.toContain(extra.text);
        if (scenario === 'ambiguous' || scenario === 'deleted') {
          expect(context).toContain('<missing-predecessor-results>');
          expect(context).not.toContain(used.text);
          expect(context).not.toContain('verified-sales.csv');
        } else {
          expect(context).toContain(used.text);
          expect(context).toContain('verified-sales.csv');
          expect(retry.value.enqueue.predecessorResults).toEqual([{ task_id: used.task_id, result_msg_id: used.id }]);
        }
      } finally {
        vi.useRealTimers();
      }
    });

  it.each(['restart', 'recover'])('retains a manual skip across reload and ignores a later delivery on %s', async mode => {
    const cid = 'retry-manual-skip-' + mode;
    const board = await import('../../../../src/main/features/group_chat/task_board');
    const storage = await import('../../../../src/main/storage');
    const layout = await import('../../../../src/main/util/project-layout');
    const research = { assignee: 'researcher', instruction: 'Verify revenue.', createdBy: 'user' as const, running: true };
    const original = await board.createTask(UID, cid, research);
    await board.finishTask(UID, cid, original.task_id, 'cancelled');
    const task = await board.createTask(UID, cid, {
      assignee: 'commander', instruction: 'Review revenue.', createdBy: 'user', sourceMsgId: cid + '-source',
    });
    const skipped = { task_id: original.task_id, result_msg_id: null, skipped: true as const };
    await board.claimTask(UID, cid, task.task_id, { predecessorResults: [skipped] });
    await board.finishTask(UID, cid, task.task_id, 'failed');
    await writeAttempt(cid, { task_id: task.task_id, source_message_id: cid + '-source',
      execution_not_started: mode === 'restart' });
    const late = await board.createTask(UID, cid, { ...research, retryOfTaskId: original.task_id });
    await board.finishTask(UID, cid, late.task_id, 'done', { resultMsgId: 'late-revenue' });
    await storage.appendJsonl(layout.conversationMessageFile(UID, cid), {
      id: 'late-revenue', from: research.assignee, task_id: late.task_id, to: ['user'], text: 'Later figure: 58.',
    });
    await board.flushBoards();
    board._resetForTest();
    const api = await import('../../../../src/main/features/group_chat');
    const retry = await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: cid + '-failed', visibleText: 'Retry' });
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.value.mode).toBe(mode);
    const input = retry.value.enqueue;
    expect(input.predecessorContext).toContain('the user chose to start your task anyway');
    expect(input.predecessorContext).toContain('@researcher (cancelled)');
    expect(input.predecessorContext).not.toContain('could not be verified');
    expect(input.predecessorContext).not.toContain('Later figure: 58.');
    expect(input.predecessorResults).toEqual([skipped]);
    expect(input.completedPredecessorTaskIds).toBeUndefined();
  });

  it.each(['recorded', 'waived first'] as const)(
    'replays only the no-handoff input recorded at run anyway on retry (%s)', async scenario => {
      const cid = 'retry-no-handoff-' + scenario.replace(' ', '-');
      const board = await import('../../../../src/main/features/group_chat/task_board');
      const storage = await import('../../../../src/main/storage');
      const layout = await import('../../../../src/main/util/project-layout');
      const research = { assignee: 'researcher', instruction: 'Verify revenue.', createdBy: 'user' as const };
      const original = await board.createTask(UID, cid, research);
      const task = await board.createTask(UID, cid, { assignee: 'commander', instruction: 'Review revenue.',
        createdBy: 'user', sourceMsgId: cid + '-source', after: [original.task_id] });
      await board.claimTask(UID, cid, original.task_id);
      await board.finishTask(UID, cid, original.task_id, scenario === 'recorded' ? 'done' : 'failed',
        scenario === 'recorded' ? { resultMsgId: 'first-revenue' } : undefined);
      await board.markBlocked(UID, cid, task.task_id);
      await board.requeueBlocked(UID, cid, task.task_id);
      // What admission recorded when the user chose Run anyway.
      const input = scenario === 'recorded'
        ? { task_id: original.task_id, result_msg_id: 'first-revenue', skipped: true as const }
        : { task_id: original.task_id, result_msg_id: null, skipped: true as const };
      await board.claimTask(UID, cid, task.task_id, { predecessorResults: [input] });
      await board.finishTask(UID, cid, task.task_id, 'failed');
      await writeAttempt(cid, { task_id: task.task_id, source_message_id: cid + '-source', execution_not_started: true });
      const late = await board.createTask(UID, cid, { ...research, running: true, retryOfTaskId: original.task_id });
      await board.finishTask(UID, cid, late.task_id, 'done', { resultMsgId: 'late-revenue' });
      const file = layout.conversationMessageFile(UID, cid);
      await storage.appendJsonl(file, { id: 'first-revenue', from: research.assignee, task_id: original.task_id,
        to: ['user'], text: 'First figure: 41.', produced: ['revenue.csv'] });
      await storage.appendJsonl(file, { id: 'late-revenue', from: research.assignee, task_id: late.task_id,
        to: ['user'], text: 'Later figure: 58.' });
      // Re-resolving now would pick up the later retry; only the recorded input may be replayed.
      if (scenario === 'waived first') {
        expect(board.missingHandoffDelivery(original.task_id, await board.listTasks(UID, cid))?.task_id).toBe(late.task_id);
      }
      await board.flushBoards();
      board._resetForTest();
      const api = await import('../../../../src/main/features/group_chat');
      const retry = await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: cid + '-failed', visibleText: 'Retry' });
      expect(retry.ok).toBe(true);
      if (!retry.ok) return;
      const context = retry.value.enqueue.predecessorContext;
      expect(retry.value.enqueue.predecessorResults).toEqual([input]);
      expect(context).toContain('the user chose to start your task anyway');
      expect(context).not.toContain('Later figure: 58.');
      if (scenario === 'recorded') {
        expect(context).toContain('finished without a handoff');
        expect(context).toContain('First figure: 41.');
        expect(context).toContain('revenue.csv');
        expect(context).not.toContain('<missing-predecessor-results>');
      } else {
        expect(context).toContain('@researcher (failed)');
        expect(context).not.toContain('finished without a handoff');
      }
    });

  it('keeps the original delegated assignment when retrying a failed retry', async () => {
    const cid = 'retry-of-delegated-retry';
    const board = await import('../../../../src/main/features/group_chat/task_board');
    const parent = await board.createTask(UID, cid, { assignee: 'commander', instruction: 'Prepare report.', createdBy: 'user' });
    const original = await board.createTask(UID, cid, { assignee: 'commander', instruction: 'Review report.',
      createdBy: 'commander', parentTaskId: parent.task_id });
    await board.finishTask(UID, cid, original.task_id, 'failed');
    const attempt = await board.createTask(UID, cid, { assignee: 'commander', instruction: original.instruction,
      createdBy: 'user', sourceMsgId: `${cid}-source`, retryOfTaskId: original.task_id });
    await board.finishTask(UID, cid, attempt.task_id, 'failed');
    await writeAttempt(cid, { task_id: attempt.task_id, source_message_id: `${cid}-source`, execution_not_started: true });
    const api = await import('../../../../src/main/features/group_chat');
    expect(await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: `${cid}-failed`, visibleText: 'Retry' }))
      .toMatchObject({ ok: true, value: { enqueue: { retryOfTaskId: original.task_id } } });
  });

  it.each(['recover', 'resume', 'repeat', 'reasked', 'split', 'prior-work', 'codex', 'old-binding',
    'wrong-retry', 'deleted', 'wrong-task', 'wrong-owner', 'foreign-question',
    'wrong-recipient', 'stale-form', 'missing-link', 'missing-task', 'region'] as const)(
    'checks the full clarification chain before retrying (%s)', async scenario => {
      const cid = `clarification-${scenario}`;
      const agent = 'a1b2c3d4e5f6';
      const state = await import('../../../../src/main/features/group_chat/state');
      const board = await import('../../../../src/main/features/group_chat/task_board');
      const layout = await import('../../../../src/main/util/project-layout');
      await state.seedReservedActors(UID, cid);
      await state.ensureAgentMember(UID, cid, agent, 'Writer');
      const task = await board.createTask(UID, cid, { assignee: scenario === 'wrong-owner' ? 'other' : agent,
        instruction: 'Visible original request', createdBy: 'user', sourceMsgId: `${cid}-source`,
        ...(scenario === 'split' ? { instruction: 'Write only the introduction.', assignmentContext: 'Researcher owns the chart.' } : {}) });
      const [source, failed] = await writeAttempt(cid, { task_id: scenario === 'missing-task' ? 'missing' : task.task_id,
        ...(scenario === 'prior-work' ? { execution_not_started: true } : {}),
        source_message_id: scenario === 'missing-link' ? undefined : 'answer2' }, agent);
      const question = { from: agent, to: ['user'], turn_end: true, task_id: task.task_id };
      const answer = { from: 'user', to: [agent], task_id: task.task_id };
      const rows: object[] = [
        { ...source, ...(scenario === 'deleted' ? { deleted_at: source.ts } : {}),
          ...(scenario === 'split' ? { to: [agent, 'researcher'] } : {}) },
        { ...question, id: 'q1', text: 'Which month?', source_message_id: source.id, produced: ['draft.csv'],
          ...(scenario === 'foreign-question' ? { from: 'other' } : {}) },
        { ...answer, id: 'answer1', text: 'January', attachments: ['brief.txt', 'sales.csv'],
          ...(scenario === 'wrong-task' ? { task_id: 'other' } : {}) },
        { ...question, id: 'q2', text: 'Which team?', source_message_id: 'answer1',
          ...(scenario === 'stale-form' ? { form: { agent_id: agent, closed_by_reply: 'other' } } : {}) },
        { ...answer, id: 'other', text: 'Unrelated request', task_id: 'other', attachments: ['other.csv'] },
        { ...answer, id: 'answer2', text: 'East', attachments: ['east.csv'],
          ...(scenario === 'wrong-recipient' ? { to: ['other'] } : {}),
          ...(scenario === 'region' ? { region_batch_id: 'batch' } : {}) },
        failed,
      ];
      let failedMessageId = failed.id;
      if (['repeat', 'reasked', 'wrong-retry'].includes(scenario)) {
        const retry = await board.createTask(UID, cid, { assignee: agent, instruction: task.instruction,
          createdBy: 'user', sourceMsgId: 'retry' });
        failedMessageId = 'retry-failed';
        rows.push({ id: 'retry', from: 'user', to: [agent], text: 'Retry', model_text: 'Prior retry wrapper',
          retry_source_message_id: 'answer2', retry_of_message_id: scenario === 'wrong-retry' ? 'q1' : failed.id });
        if (scenario === 'reasked') {
          rows.push({ ...question, task_id: retry.task_id, id: 'q3', text: 'Language?', source_message_id: 'retry' },
            { ...answer, task_id: retry.task_id, id: 'answer3', text: 'French' });
        }
        rows.push({ ...failed, id: failedMessageId, task_id: retry.task_id,
          source_message_id: scenario === 'reasked' ? 'answer3' : 'retry' });
      }
      if (scenario === 'resume') {
        const sessions = await import('../../../../src/main/model/core-agent/session-store');
        (await sessions.getSession(state.buildGmemberSessionId(cid, agent))).beginUserTurn([{ type: 'text', text: 'East' }]);
      } else if (scenario === 'codex' || scenario === 'old-binding') {
        const paths = await import('../../../../src/main/paths');
        const dir = paths.agentDir(UID, agent);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
          agent_id: agent, name: 'Writer', runtime: { kind: 'cli', cli: 'codex' }, created_at: 't', updated_at: 't',
        }));
        const sessions = await import('../../../../src/main/features/local_agents/sessions');
        await sessions.setSessionId(UID, cid, agent, 'codex', 'thread-1', {
          sourceMessageId: scenario === 'codex' ? 'answer2' : source.id,
          turnId: 'turn-1', runId: 'run-1', terminalStatus: 'timeout',
        });
      } else if (scenario !== 'prior-work') {
        rows.push({ ...answer, id: 'later', text: 'Later request' });
      }
      fs.writeFileSync(layout.conversationMessageFile(UID, cid), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      if (scenario === 'reasked') {
        // A second question after a retry must survive losing the in-memory task board.
        vi.resetModules();
        (await import('../../../../src/main/features/users')).activateUser(UID);
      }
      const api = await import('../../../../src/main/features/group_chat');
      const result = await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId, visibleText: 'Retry' });
      if (!['recover', 'resume', 'repeat', 'reasked', 'split', 'prior-work', 'codex', 'old-binding'].includes(scenario)) {
        expect(result).toMatchObject({
          ok: false, retry_unavailable: true,
          rejection_code: scenario === 'region' ? 'retry_unavailable' : 'retry_link_mismatch',
        });
        return;
      }
      if (!result.ok) throw new Error(result.error);
      const resume = scenario === 'resume' || scenario === 'codex';
      expect(result.value.mode).toBe(resume ? 'resume' : 'recover');
      const { enqueue } = result.value;
      expect(enqueue.forceTo).toEqual([agent]);
      expect(enqueue.model_text).toContain(source.model_text);
      expect(enqueue.model_text).toMatch(/Which month.*January.*Which team.*East/s);
      if (scenario === 'reasked') expect(enqueue.model_text).toMatch(/East.*Language.*French/s);
      if (scenario === 'split') {
        expect(enqueue.model_text).toContain('Write only the introduction.');
        expect(enqueue.assignmentContext).toBe('Researcher owns the chart.');
        expect(enqueue.retryOfTaskId).toBe(task.task_id);
      }
      expect(enqueue.retrySourceMessageId).toBe(resume ? 'answer2' : source.id);
      expect(enqueue.model_text).not.toMatch(/Unrelated request|Later request|Prior retry wrapper/);
      expect(enqueue.model_text?.match(/January/g)).toHaveLength(1);
      const recovery = enqueue.retryFallback ?? { modelText: enqueue.model_text, attachments: enqueue.attachments };
      expect(recovery.attachments).toEqual(['brief.txt', 'sales.csv', 'east.csv']);
      expect(recovery.modelText).toContain('draft.csv');
      expect(recovery.modelText).toContain('January');
    });

  it.each(['foreign-owner', 'foreign-source', 'missing-shared-task'])(
    'rejects ambiguous or mismatched recovery provenance: %s', async kind => {
      const cid = `invalid-scope-${kind}`;
      const board = await import('../../../../src/main/features/group_chat/task_board');
      const task = await board.createTask(UID, cid, { assignee: kind === 'foreign-owner' ? 'researcher' : 'commander',
        instruction: 'A separate task.', createdBy: 'user', sourceMsgId: kind === 'foreign-source' ? 'another-source' : `${cid}-source` });
      const rows = await writeAttempt(cid, { task_id: kind === 'missing-shared-task' ? 'unknown-task' : task.task_id,
        source_message_id: `${cid}-source` });
      rows[0].to = ['commander', 'researcher'];
      const layout = await import('../../../../src/main/util/project-layout');
      fs.writeFileSync(layout.conversationMessageFile(UID, cid), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      const api = await import('../../../../src/main/features/group_chat');
      expect(await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: `${cid}-failed`, visibleText: 'Retry' }))
        .toMatchObject({ ok: false });
    });

  it('preserves the original language request on resume rather than selecting the English recovery prose', async () => {
    const cid = 'language-resume-cid';
    const request = 'Inspect the input and reply in Korean.';
    const config = await import('../../../../src/main/features/config');
    config.setLanguage('zh');
    await writeAttempt(cid, {}, 'commander', request);
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const session = await sessions.getSession(state.buildGconvSessionId(cid));
    session.beginUserTurn([{ type: 'text', text: request }]);
    session.ensureExecutionPlanAnchor();
    const groupChat = await import('../../../../src/main/features/group_chat');
    const result = await groupChat.resolveFailedTurnRetry({ userId: UID, cid,
      failedMessageId: `${cid}-failed`, visibleText: '继续' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.mode).toBe('resume');
    expect(result.value.enqueue.text).toBe('继续');
    expect(result.value.enqueue.model_text).toContain(request);
    expect(result.value.enqueue.model_text).toContain('Preserve the response language established by the original user request');
    expect(result.value.enqueue.model_text).toContain('If no response language was established, use Chinese (简体中文)');
  });

  it('continues the same actor when its persistent session has recoverable task state', async () => {
    const cid = 'resume-cid';
    await writeAttempt(cid, {});
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const session = await sessions.getSession(state.buildGconvSessionId(cid));
    session.beginUserTurn([{ type: 'text', text: 'Visible original request' }]);
    session.ensureExecutionPlanAnchor();
    session.addAssistantMessage([{
      type: 'tool_use',
      id: 'inspect-call',
      name: 'inspect_workspace',
      input: { target: 'report' },
    }]);
    session.addToolResult('inspect-call', 'workspace inspection complete', undefined, false);
    session.recordCompletedWork({
      toolCallId: 'inspect-call',
      tool: 'inspect_workspace',
      inputDigest: 'inspect:report',
      inputSummary: '{"target":"report"}',
      status: 'succeeded',
      resultSummary: 'workspace inspection complete',
    });
    // Force the resolver to reload JSONL + context sidecar instead of seeing
    // the in-memory session created above. This models an application restart.
    sessions._evictAll();

    const groupChat = await import('../../../../src/main/features/group_chat');
    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('resume');
    expect(resolved.value.enqueue).toMatchObject({
      uid: UID,
      cid,
      fromActorId: 'user',
      text: 'Continue',
      forceTo: ['commander'],
    });
    expect(resolved.value.enqueue.model_text).toContain('<task-retry mode="resume">');
    expect(resolved.value.enqueue.model_text).toContain('Do not repeat work already verified as successful');
    expect(resolved.value.enqueue.model_text).toContain('Authoritative original request');
    expect(resolved.value.enqueue.model_text).toContain('<recovery-evidence>');
    expect(resolved.value.recovery).toMatchObject({
      active_turn: true,
      completed_work_count: 1,
      succeeded_work_count: 1,
      uncertain_operation_count: 0,
    });
    expect(resolved.value.enqueue.resumeActiveTurn).toBe(true);
    expect(resolved.value.enqueue.failedTurnRetryMode).toBe('resume');
    expect(resolved.value.enqueue.retrySourceMessageId).toBe(`${cid}-source`);
    expect(resolved.value.enqueue.retryUncertainOperationCount).toBe(0);
    expect(resolved.value.enqueue).not.toHaveProperty('attachments');
    const restored = await sessions.getSession(state.buildGconvSessionId(cid));
    expect(restored.getSerializedContextState()?.activeTurn).toBeTruthy();
    expect(restored.getCompletedWorkLedger()).toEqual([
      expect.objectContaining({ tool: 'inspect_workspace', status: 'succeeded' }),
    ]);
  });

  it('continues from a completed turn when its plan and completed-work evidence remain durable', async () => {
    const cid = 'completed-state-cid';
    await writeAttempt(cid, {});
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const session = await sessions.getSession(state.buildGconvSessionId(cid));
    session.beginUserTurn([{ type: 'text', text: 'Visible original request' }]);
    session.updateExecutionPlan({
      steps: [
        { step: 'Inspect inputs', status: 'completed' },
        { step: 'Generate final report', status: 'pending' },
      ],
    });
    session.recordCompletedWork({
      tool: 'inspect_workspace',
      inputDigest: 'inspect:inputs',
      inputSummary: '{"scope":"inputs"}',
      status: 'succeeded',
      resultSummary: 'inputs verified',
    });
    session.addAssistantMessage([{ type: 'text', text: 'Partial result before host failure' }]);
    session.completeActiveTurn('host failed after model output');
    sessions._evictAll();

    const groupChat = await import('../../../../src/main/features/group_chat');
    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('resume');
    expect(resolved.value.enqueue.resumeActiveTurn).toBe(true);
    expect(resolved.value.recovery).toMatchObject({
      active_turn: false,
      plan_pending_steps: 1,
      plan_completed_steps: 1,
      completed_work_count: 1,
      succeeded_work_count: 1,
    });
  });

  it('continues an uncertain started tool from persisted process evidence and requires verification', async () => {
    const cid = 'uncertain-tool-cid';
    await writeAttempt(cid, {
      failure_kind: 'config',
      failure_code: 'worker_lost_after_tool_start',
      process: [{
        event: {
          stream: 'tool',
          data: { phase: 'start', tool: 'publish_external_asset' },
        },
      }],
    });
    const groupChat = await import('../../../../src/main/features/group_chat');

    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('resume');
    expect(resolved.value.enqueue.resumeActiveTurn).toBe(true);
    expect(resolved.value.enqueue.model_text).toContain('verify its current state');
    expect(resolved.value.enqueue.model_text).toContain('non-idempotent operation');
    expect(resolved.value.recovery).toMatchObject({
      uncertain_operation_count: 1,
      uncertain_operations: ['publish_external_asset'],
    });
    expect(resolved.value.enqueue.retryUncertainOperationCount).toBe(1);
    expect(resolved.value.enqueue.model_text).toContain('"uncertain_operations":["publish_external_asset"]');
  });

  it('does not mark a tool call uncertain once a matching terminal event was persisted', async () => {
    const cid = 'settled-tool-cid';
    await writeAttempt(cid, {
      failure_kind: 'runtime',
      failure_code: 'failure_after_completed_tool',
      process: [
        {
          event: {
            stream: 'tool',
            data: { phase: 'start', tool: 'publish_external_asset', call_id: 'publish-1' },
          },
        },
        {
          event: {
            stream: 'tool',
            data: { phase: 'end', tool: 'publish_external_asset', call_id: 'publish-1' },
          },
        },
      ],
    });
    const groupChat = await import('../../../../src/main/features/group_chat');

    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('resume');
    expect(resolved.value.recovery).toMatchObject({
      uncertain_operation_count: 0,
      uncertain_operations: [],
    });
    expect(resolved.value.enqueue.retryUncertainOperationCount).toBe(0);
  });

  it('recognizes CLI tool events as durable retry evidence', async () => {
    const cid = 'uncertain-cli-tool-cid';
    await writeAttempt(cid, {
      failure_kind: 'runtime',
      failure_code: 'cli_failed_after_tool_start',
      process: [{
        event: {
          stream: 'cli',
          data: { type: 'tool-event', phase: 'use', tool: 'exec_command' },
        },
      }],
    });
    const groupChat = await import('../../../../src/main/features/group_chat');

    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('resume');
    expect(resolved.value.enqueue).toMatchObject({
      failedTurnRetryMode: 'resume',
      retrySourceMessageId: `${cid}-source`,
      retryUncertainOperationCount: 1,
      resumeActiveTurn: true,
    });
  });

  it.each(['resume', 'restart', 'startup-timeout'] as const)('keeps the original CLI request and card when recovering from %s', async scenario => {
    const mode = scenario === 'resume' ? 'resume' : 'restart';
    const cid = 'cli-binding-cid';
    const agentId = 'cli-agent';
    const paths = await import('../../../../src/main/paths');
    const dir = paths.agentDir(UID, agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: agentId,
      name: 'CLI Agent',
      runtime: { kind: 'cli', cli: 'codex' },
      created_at: 't',
      updated_at: 't',
    }));
    const state = await import('../../../../src/main/features/group_chat/state');
    await state.seedReservedActors(UID, cid);
    await state.ensureAgentMember(UID, cid, agentId, 'CLI Agent');
    const [source, failed] = await writeAttempt(cid, { failure_kind: 'runtime',
      failure_code: scenario === 'startup-timeout' ? 'cli_session_start_timeout' : 'cli_timeout',
      ...(mode === 'restart' ? { execution_not_started: true } : {}) }, agentId);
    const layout = await import('../../../../src/main/util/project-layout');
    const card = { project_id: '', task_id: 't_123456abcdef', status: 'todo', content: 'Vehicle policy renewal' };
    fs.writeFileSync(layout.conversationMessageFile(UID, cid),
      [JSON.stringify({ ...source, todo_cards: [card] }), JSON.stringify(failed)].join('\n') + '\n');
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    if (scenario !== 'restart') await sessions.setSessionId(UID, cid, agentId, 'codex', 'thread-1', {
      sourceMessageId: `${cid}-source`,
      turnId: 'turn-1',
      runId: 'run-1',
      terminalStatus: 'timeout',
    });
    const groupChat = await import('../../../../src/main/features/group_chat');

    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe(mode);
    expect(resolved.value.enqueue.failedTurnRetryMode).toBe(mode);
    expect(resolved.value.enqueue.retryFallback?.retryTodoContext).toContain(card.content);
    expect(resolved.value.enqueue.retryFallback?.preserveCliSession).toBe(scenario === 'startup-timeout' ? true : undefined);
    if (mode === 'resume') expect(resolved.value.enqueue.retryTodoContext).toBeUndefined();
    else expect(resolved.value.enqueue.retryTodoContext).toContain(card.content);
  });

  it.each(['no binding', 'previous completed turn', 'wrong turn for the same source'])('targets the original request after a Codex interruption with %s', async binding => {
    const cid = 'codex-interrupted-before-checkpoint';
    const agentId = 'cli-agent';
    const paths = await import('../../../../src/main/paths');
    const dir = paths.agentDir(UID, agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: agentId, name: 'CLI Agent', runtime: { kind: 'cli', cli: 'codex' }, created_at: 't', updated_at: 't',
    }));
    const state = await import('../../../../src/main/features/group_chat/state');
    await state.seedReservedActors(UID, cid);
    await state.ensureAgentMember(UID, cid, agentId, 'CLI Agent');
    const [, interrupted] = await writeAttempt(cid, {
      source_message_id: `${cid}-source`, turn_id: 'interrupted-turn', system_kind: 'reply_interrupted',
      text: 'The previous reply was interrupted.', failure_kind: undefined, failure_code: undefined,
    }, agentId);
    if (binding !== 'no binding') {
      const sessions = await import('../../../../src/main/features/local_agents/sessions');
      await sessions.setSessionId(UID, cid, agentId, 'codex', 'previous-thread', {
        sourceMessageId: binding === 'previous completed turn' ? 'previous-request' : `${cid}-source`,
        turnId: 'previous-turn', terminalStatus: binding === 'previous completed turn' ? 'completed' : 'running',
      });
    }
    const groupChat = await import('../../../../src/main/features/group_chat');
    const before = await groupChat.readMessages(UID, cid);
    const result = await groupChat.resolveFailedTurnRetry({
      userId: UID, cid, failedMessageId: interrupted.id, visibleText: 'Continue',
    });
    expect(result).toMatchObject({ ok: true, value: { mode: 'recover', enqueue: {
      forceTo: [agentId], retrySourceMessageId: `${cid}-source`,
      model_text: expect.stringContaining(`"failed_message_id":"${interrupted.id}"`),
    } } });
    expect(await groupChat.readMessages(UID, cid)).toEqual(before);
    expect((await groupChat.listTasks(UID, cid)).tasks).toEqual([]);
  });

  it('does not recover a missing roster entry for a disabled Agent', async () => {
    const cid = 'disabled-agent-retry-cid';
    const agentId = 'disabled-cli-agent';
    const paths = await import('../../../../src/main/paths');
    const dir = paths.agentDir(UID, agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: agentId,
      name: 'Disabled CLI Agent',
      runtime: { kind: 'cli', cli: 'codex' },
      created_at: 't',
      updated_at: 't',
    }));
    const enabled = await import('../../../../src/main/features/component_enabled');
    enabled.setAgentEnabled(UID, agentId, false);
    await writeAttempt(cid, { failure_kind: 'runtime', failure_code: 'cli_timeout' }, agentId);

    const groupChat = await import('../../../../src/main/features/group_chat');
    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved).toEqual({ ok: false, error: 'retry actor is unavailable' });
  });

  it.each([
    'model_not_configured',
    'model_preflight',
  ])('uses the authoritative request and attachments after a confirmed preflight failure (%s)', async code => {
    const cid = 'restart-cid';
    await writeAttempt(cid, { failure_kind: 'config', failure_code: code });
    const groupChat = await import('../../../../src/main/features/group_chat');

    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('restart');
    expect(resolved.value.enqueue).toMatchObject({
      uid: UID,
      cid,
      fromActorId: 'user',
      text: 'Continue',
      model_text: 'Authoritative original request',
      attachments: ['brief.txt'],
      forceTo: ['commander'],
    });
    expect(resolved.value.enqueue).not.toHaveProperty('resumeActiveTurn');
    expect(resolved.value.enqueue.failedTurnRetryMode).toBe('restart');
    expect(resolved.value.enqueue.retrySourceMessageId).toBe(`${cid}-source`);
    expect(resolved.value.recovery).toMatchObject({
      active_turn: false,
      completed_work_count: 0,
      produced_count: 0,
      uncertain_operation_count: 0,
    });
  });

  it('retries the causally linked request when a newer user message was persisted first', async () => {
    const cid = 'interleaved-retry-cid';
    const rows = await writeAttempt(cid, {
      failure_kind: 'config',
      failure_code: 'model_not_configured',
      source_message_id: `${cid}-source`,
    });
    const layout = await import('../../../../src/main/util/project-layout');
    const file = layout.conversationMessageFile(UID, cid);
    const newerUser = {
      id: `${cid}-newer-user`,
      ts: '2026-07-20T10:00:30.000Z',
      from: 'user',
      to: ['commander'],
      text: 'Visible newer queued request',
      model_text: 'Authoritative newer queued request',
      attachments: ['newer.txt'],
    };
    fs.writeFileSync(file, `${[rows[0], newerUser, rows[1]]
      .map((row) => JSON.stringify(row))
      .join('\n')}\n`);

    const groupChat = await import('../../../../src/main/features/group_chat');
    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('restart');
    expect(resolved.value.enqueue.model_text).toBe('Authoritative original request');
    expect(resolved.value.enqueue.attachments).toEqual(['brief.txt']);
    expect(resolved.value.enqueue.retrySourceMessageId).toBe(`${cid}-source`);
  });

  it.each([undefined, 'Original bounded goal; final answer in Arabic.', 'x'.repeat(4001)])('uses an explicitly linked internal dispatch and its trusted goal after reload (%s)', async (goal) => {
    const cid = 'dispatch-source-retry-cid';
    const layout = await import('../../../../src/main/util/project-layout');
    const file = layout.conversationMessageFile(UID, cid);
    const rows = [
      {
        id: `${cid}-user`,
        ts: '2026-07-20T10:00:00.000Z',
        from: 'user',
        to: ['commander'],
        text: 'Broad user objective',
        model_text: 'Broad authoritative user objective',
      },
      {
        id: `${cid}-dispatch`,
        ts: '2026-07-20T10:00:30.000Z',
        from: 'specialist-agent',
        to: ['commander'],
        text: 'Internal continuation',
        model_text: 'Exact internal continuation payload',
        dispatch: true,
        ...(goal !== undefined ? { orchestration_goal: goal } : {}),
      },
      {
        id: `${cid}-failed`,
        ts: '2026-07-20T10:01:00.000Z',
        from: 'commander',
        to: ['user'],
        text: 'The continuation failed.',
        failure_kind: 'model',
        failure_code: 'provider_error',
        source_message_id: `${cid}-dispatch`,
        execution_not_started: true,
      },
    ];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    const groupChat = await import('../../../../src/main/features/group_chat');
    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.mode).toBe('restart');
    expect(resolved.value.enqueue.model_text).toBe('Exact internal continuation payload');
    expect(resolved.value.enqueue.retryFallback?.modelText).toContain('Exact internal continuation payload');
    expect(resolved.value.enqueue.retryFallback?.modelText).not.toContain('Broad authoritative user objective');
    expect(resolved.value.enqueue.retrySourceMessageId).toBe(`${cid}-dispatch`);
    if (goal === undefined) expect(resolved.value.enqueue).not.toHaveProperty('orchestrationGoal');
    else expect(resolved.value.enqueue.orchestrationGoal).toBe(goal.slice(0, 4000));
  });

  it.each([
    {},
    { produced: ['original-draft.md'] },
    { failure_kind: 'config', failure_code: 'model_not_configured' },
  ])('resolves the selected older failure without taking over the newer active turn (%o)', async facts => {
    const cid = 'stale-failure-cid';
    await writeAttempt(cid, facts);
    const layout = await import('../../../../src/main/util/project-layout');
    const file = layout.conversationMessageFile(UID, cid);
    fs.appendFileSync(file, [
      JSON.stringify({
        id: `${cid}-newer-user`,
        ts: '2026-07-20T10:02:00.000Z',
        from: 'user',
        to: ['commander'],
        text: 'A newer task',
        model_text: 'Authoritative newer task',
      }),
      JSON.stringify({
        id: `${cid}-newer-failed`,
        ts: '2026-07-20T10:03:00.000Z',
        from: 'commander',
        to: ['user'],
        text: 'The newer reply failed.',
        failure_kind: 'model',
        failure_code: 'provider_error',
      }),
    ].join('\n') + '\n');
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const session = await sessions.getSession(state.buildGconvSessionId(cid));
    session.beginUserTurn([{ type: 'text', text: 'A newer task' }]);
    session.ensureExecutionPlanAnchor();

    const groupChat = await import('../../../../src/main/features/group_chat');
    const before = await groupChat.readMessages(UID, cid);
    const failedMessageId = `${cid}-failed`;
    const result = await groupChat.resolveFailedTurnRetry({
      userId: UID, cid, failedMessageId, visibleText: 'Continue',
    });
    expect(result).toMatchObject({ ok: true, value: { mode: 'recover', enqueue: {
      forceTo: ['commander'], retrySourceMessageId: `${cid}-source`, attachments: ['brief.txt'],
    } } });
    if (!result.ok) return;
    expect(result.value.enqueue).not.toHaveProperty('resumeActiveTurn');
    expect(result.value.enqueue.model_text).toContain(`"failed_message_id":"${failedMessageId}"`);
    expect(result.value.enqueue.model_text).toContain('Authoritative original request');
    expect(result.value.enqueue.model_text).not.toContain('Authoritative newer task');
    expect(await groupChat.readMessages(UID, cid)).toEqual(before);
    expect((await groupChat.listTasks(UID, cid)).tasks).toEqual([]);
    expect(session.getMessages().some(message => JSON.stringify(message.content).includes('A newer task'))).toBe(true);
    expect(session.getSerializedContextState()?.activeTurn).toBeDefined();
  });

  it('resumes the original checkpoint after a separate Agent task', async () => {
    const cid = 'retry-after-independent-agent';
    const [, failed] = await writeAttempt(cid, { source_message_id: `${cid}-source` });
    const layout = await import('../../../../src/main/util/project-layout');
    fs.appendFileSync(layout.conversationMessageFile(UID, cid), [
      { id: 'other-request', from: 'user', to: ['other-agent'], text: 'Handle another task.' },
      { id: 'other-reply', from: 'other-agent', to: ['user'], text: 'The other task is done.' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const state = await import('../../../../src/main/features/group_chat/state');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const session = await sessions.getSession(state.buildGconvSessionId(cid));
    session.beginUserTurn([{ type: 'text', text: 'Authoritative original request' }]);

    const api = await import('../../../../src/main/features/group_chat');
    expect(await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: failed.id, visibleText: 'Continue' }))
      .toMatchObject({ ok: true, value: { mode: 'resume', enqueue: {
        resumeActiveTurn: true, forceTo: ['commander'],
        model_text: expect.stringContaining(`"failed_message_id":"${failed.id}"`),
      } } });
  });

  it('restores only Send now updates owned by the selected failure and avoids repeating acknowledged input', async () => {
    const cid = 'send-now-retry-context';
    const turnId = 'interrupted-turn';
    const [source, failed] = await writeAttempt(cid, { turn_id: turnId, source_message_id: `${cid}-source` });
    const board = await import('../../../../src/main/features/group_chat/task_board');
    const layout = await import('../../../../src/main/util/project-layout');
    const sequence = [
      { id: 'already-applied', text: 'Keep the acknowledged headline.', accepted: turnId },
      { id: 'unconsumed', text: 'Use a blue caption.', cancelled: true, attachments: ['caption.png'] },
      { id: 'standalone', text: 'Already ran as a separate task.', accepted: '' },
      { id: 'different-target', text: 'Update a different turn.', target: 'other-turn', cancelled: true },
      { id: 'different-ack', text: 'Actually accepted on another turn.', accepted: 'other-turn' },
      { id: 'still-queued', text: 'Leave the live queue alone.' },
      { id: 'old-schema', text: 'Never infer an update from an old unlinked message.', cancelled: true },
    ];
    const rows: unknown[] = [source];
    const taskIds = new Map<string, string>();
    for (const update of sequence) {
      const task = await board.createTask(UID, cid, {
        assignee: 'commander', instruction: update.text, createdBy: 'user', sourceMsgId: update.id,
      });
      taskIds.set(update.id, task.task_id);
      if (update.cancelled) await board.cancelPending(UID, cid, task.task_id);
      if (update.accepted === turnId) {
        await board.claimTask(UID, cid, task.task_id, { absorbedIntoTurnId: update.accepted });
        await board.finishTask(UID, cid, task.task_id, 'done');
      }
      rows.push({
        todo_cards: [{ project_id: '', task_id: 't_123456abcdef', status: 'todo', content: 'policy-' + update.id }],
        ...source, id: update.id, text: update.text, model_text: update.text, attachments: update.attachments,
        ...(update.id !== 'old-schema' ? {
          send_now: { target_turn_id: update.target || turnId, task_id: task.task_id },
        } : {}),
      });
    }
    const journal = layout.conversationMessageFile(UID, cid);
    const writeRows = (messages: unknown[]) => fs.writeFileSync(journal, messages.map(row => JSON.stringify(row)).join('\n') + '\n');
    writeRows([...rows, failed]);
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const state = await import('../../../../src/main/features/group_chat/state');
    const session = await sessions.getSession(state.buildGconvSessionId(cid));
    session.beginUserTurn([{ type: 'text', text: source.model_text }]);
    session.addMessage('user', [{ type: 'text', text: sequence[0].text }]);
    const api = await import('../../../../src/main/features/group_chat');
    const resolve = async (failedMessageId: string) => {
      const result = await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId, visibleText: 'Retry' });
      if (!result.ok) throw new Error(result.error);
      return result.value;
    };
    const resumed = await resolve(failed.id);
    expect(resumed.mode).toBe('resume');
    expect(resumed.enqueue.model_text).toContain(sequence[1].text);
    expect(resumed.enqueue.model_text).not.toContain(sequence[0].text);
    expect(resumed.enqueue.attachments).toEqual(['caption.png']);
    expect(resumed.enqueue.retryFallback?.attachments).toEqual(['brief.txt', 'caption.png']);
    expect(resumed.enqueue.retryTodoContext).toContain('policy-unconsumed');
    expect(resumed.enqueue.retryTodoContext).not.toContain('policy-already-applied');
    expect(resumed.enqueue.retryFallback?.retryTodoContext).toContain('policy-already-applied');
    expect(resumed.enqueue.retryFallback?.retryTodoContext).toContain('policy-unconsumed');
    expect(resumed.enqueue.retryFallback?.retryTodoContext).not.toContain('policy-standalone');
    expect(resumed.enqueue.retrySteerMessageIds).toEqual(['already-applied', 'unconsumed']);

    const retryMessage = { ...source, id: 'first-retry', model_text: resumed.enqueue.model_text,
      retry_source_message_id: source.id,
      retry_of_message_id: failed.id, retry_steer_message_ids: resumed.enqueue.retrySteerMessageIds };
    const retryFailure = { ...failed, id: 'retry-failure', source_message_id: retryMessage.id, turn_id: 'retry-turn' };
    writeRows([...rows, failed, retryMessage, retryFailure]);
    const notStarted = await resolve(retryFailure.id);
    expect(notStarted.enqueue.model_text).toContain(sequence[1].text);
    session.addMessage('user', [{ type: 'text', text: `<msg from="user" to="commander">\n${retryMessage.model_text}\n</msg>` }]);
    const subsequent = await resolve(retryFailure.id);
    expect(subsequent.mode).toBe('resume');
    expect(subsequent.enqueue.retryTodoContext).toBeUndefined();
    expect(subsequent.enqueue.model_text).not.toContain('<user-send-now-updates>');
    expect(subsequent.enqueue.retryFallback?.steerMessageIds).toEqual(['already-applied', 'unconsumed']);

    // The independent fallback has no assistant reply yet. Its board claim
    // already proves the original checkpoint cannot be selected by recency.
    await board.claimTask(UID, cid, taskIds.get('standalone')!);
    await board.claimTask(UID, cid, taskIds.get('different-ack')!, { absorbedIntoTurnId: 'other-turn' });
    writeRows([...rows, failed]);
    const displaced = await resolve(failed.id);
    expect(displaced.mode).toBe('recover');
    expect(displaced.enqueue.model_text).not.toContain(sequence[2].text);
    expect(displaced.enqueue.model_text).not.toContain(sequence[4].text);

    const later = { ...source, id: 'independent-turn', text: 'A new independent request.', model_text: 'A new independent request.' };
    writeRows([...rows, failed, retryMessage, retryFailure, later]);
    const recovered = await resolve(retryFailure.id);
    expect(recovered.mode).toBe('recover');
    for (const [index, update] of sequence.entries()) {
      expect(recovered.enqueue.model_text?.includes(update.text), update.id).toBe(index < 2);
    }
    expect(recovered.enqueue.model_text).not.toContain(later.model_text);
    expect(recovered.enqueue.retryTodoContext).toContain('policy-already-applied');
    expect(recovered.enqueue.retryTodoContext).toContain('policy-unconsumed');
    expect(recovered.enqueue.retryTodoContext).not.toContain('policy-standalone');
    expect(recovered.enqueue.attachments).toEqual(['brief.txt', 'caption.png']);
  });

  it('keeps the original tool receipt when the retry itself also failed', async () => {
    const cid = 'retry-older-attempt-receipt';
    const [source, failure] = await writeAttempt(cid, {
      source_message_id: `${cid}-source`,
      process: [{ event: { stream: 'tool', data: {
        phase: 'end', id: 'write-1', name: 'write_file', isError: false, result_preview: 'Original write succeeded.',
      } } }],
    });
    const layout = await import('../../../../src/main/util/project-layout');
    fs.appendFileSync(layout.conversationMessageFile(UID, cid), [
      { id: 'first-retry', from: 'user', to: ['commander'], text: 'Continue', model_text: 'First retry wrapper',
        retry_of_message_id: failure.id, retry_source_message_id: source.id, retry_isolated: true },
      { id: 'retry-failure', from: 'commander', to: ['user'], text: 'The retry was interrupted.',
        failure_code: 'provider_error', source_message_id: 'first-retry' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const api = await import('../../../../src/main/features/group_chat');
    const result = await api.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: 'retry-failure', visibleText: 'Continue' });
    expect(result).toMatchObject({ ok: true, value: { mode: 'recover' } });
    if (!result.ok) return;
    expect(result.value.enqueue.model_text).toContain('Original write succeeded.');
    expect(result.value.enqueue.model_text).toContain('Authoritative original request');
    expect(result.value.enqueue.model_text).toContain('"failed_message_id":"retry-failure"');
    expect(result.value.enqueue.model_text).not.toContain('First retry wrapper');
  });

  it.each([
    { failure_code: 'orkas_llm_quota_exceeded' },
    { failure_kind: 'dependency', failure_code: 'late_dependency_error' },
    { failure_kind: 'runtime', failure_code: 'worker_turn_exception' },
    { produced: ['draft.md'] },
    { execution_not_started: true, produced: ['draft.md'] },
    { failure_code: 'provider_error' },
  ])('targets recovery at the selected message when the original checkpoint is unavailable (%o)', async facts => {
    const cid = 'retry-without-checkpoint';
    const [, failed] = await writeAttempt(cid, facts);
    const groupChat = await import('../../../../src/main/features/group_chat');
    expect(await groupChat.resolveFailedTurnRetry({ userId: UID, cid, failedMessageId: failed.id, visibleText: 'Continue' }))
      .toMatchObject({ ok: true, value: { mode: 'recover', enqueue: {
        model_text: expect.stringContaining(`"failed_message_id":"${failed.id}"`),
      } } });
    expect((await groupChat.listTasks(UID, cid)).tasks).toEqual([]);
  });

  it('recovers from the original message when only the interruption was saved', async () => {
    const stoppedCid = 'stopped-retry-cid';
    await writeAttempt(stoppedCid, {
      failure_kind: undefined,
      failure_code: undefined,
      text: 'Partial result.\n\n(stopped)',
      process: [{
        type: 'event',
        event: {
          stream: 'runtime',
          data: { phase: 'end', status: 'error', aborted: true, errored: false },
        },
      }],
    });
    const startupCid = 'startup-interruption-retry-cid';
    await writeAttempt(startupCid, {
      failure_kind: undefined,
      failure_code: undefined,
      text: 'The previous reply was interrupted.',
      system_kind: 'reply_interrupted',
    });
    const groupChat = await import('../../../../src/main/features/group_chat');

    for (const cid of [stoppedCid, startupCid]) {
      const resolved = await groupChat.resolveFailedTurnRetry({
        userId: UID,
        cid,
        failedMessageId: `${cid}-failed`,
        visibleText: 'Continue',
      });

      expect(resolved, cid).toMatchObject({ ok: true, value: { mode: 'recover' } });
    }
  });

  it('rejects a successful assistant message as a retry target', async () => {
    const cid = 'success-cid';
    await writeAttempt(cid, { failure_kind: undefined, failure_code: undefined, text: 'Done.' });
    const groupChat = await import('../../../../src/main/features/group_chat');

    const resolved = await groupChat.resolveFailedTurnRetry({
      userId: UID,
      cid,
      failedMessageId: `${cid}-failed`,
      visibleText: 'Continue',
    });

    expect(resolved).toEqual({ ok: false, error: 'retry target is not a failed assistant reply' });
  });
});
