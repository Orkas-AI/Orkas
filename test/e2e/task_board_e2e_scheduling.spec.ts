import { expectComposerText } from './fixtures/composer';
/**
 * Conversation task-board scheduling — real app, real bus, stubbed model.
 *
 * Scenario value (D29, plan conversation-task-board.md): a user writing
 * "@A do X. @B do Y from it." in ONE message gets the planned split — here the
 * fixture planner's in-order chain — with a visible dependency and a real
 * hand-off. Multi-task coordination and the
 * blocked/run-anyway recovery path stay visible on the board, then the board
 * retracts when only an ordinary single run remains.
 * The cases here reproduce live-app defects: the invisible chain handover
 * (quiescence latch) and the invisible blocked/run-anyway path (blocked
 * publication + observer attach), both found by the 2026-08-23 scheduling
 * probe, plus the new-chat landing page silently collapsing a two-agent
 * request to one (2026-08-26).
 */
import { expect, test as base } from './fixtures/orkas';
import type { Page } from '@playwright/test';

// Opening an existing-conversation fixture includes the app's cold feature
// imports and a seed turn. Give setup its own bounded budget so it cannot
// consume the assertions' time on a loaded test host. Landing-page coverage
// below deliberately does not request this fixture.
const test = base.extend<{ boardPage: Page }>({
  boardPage: [async ({ modelOrkas }, use) => {
    await use(await openConversation(modelOrkas, 'task board'));
  }, { timeout: 60_000 }],
});

async function openConversation(
  app: import('./fixtures/orkas').OrkasTestApp,
  label: string,
): Promise<import('@playwright/test').Page> {
  if (!app.page) throw new Error('Orkas renderer is unavailable');
  const page = app.page;
  app.setModelTextReplies([`ok ${label}`]);
  await page.locator('#new-chat-btn').click();
  await page.locator('#new-chat-input').fill(`hello ${label}`);
  await page.locator('#new-chat-send-btn').click();
  await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
  return page;
}

async function sendMultiMention(
  page: import('@playwright/test').Page,
  text: string,
): Promise<void> {
  const input = page.locator('#chat-input');
  await input.fill(text);
  await input.dispatchEvent('input');
  // D29: the dispatch planner decides order; there is no composer toggle.
  await expect(page.locator('#chat-seq-toggle')).toHaveCount(0);
  await page.locator('#chat-send-btn').click();
}

async function openPlannedProjectTask(page: Page, cid: string): Promise<void> {
  await page.evaluate(async taskId => {
    const app = window as any;
    await app.loadConversations();
    await app.setView('conversation', taskId);
  }, cid);
  await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
  await expect.poll(() => page.evaluate<string>('currentCid')).toBe(cid);
}

async function bindPlannedRecoveryProject(
  app: import('./fixtures/orkas').OrkasTestApp, page: Page, cid: string,
): Promise<void> {
  const { project } = await app.invoke<{ project: { project_id: string } }>('projects.create', {
    name: 'Local planned recovery',
  });
  const projectId = project.project_id;
  const { agents } = await app.invoke<{ agents: Array<{ agent_id: string; name: string }> }>('agents.list');
  for (const name of ['ContentWriter', 'UIDesigner', 'DeepResearcher']) {
    const id = agents.find(agent => agent.name === name)?.agent_id;
    expect(id, name).toBeTruthy();
    await app.invoke('projects.bindings.add', { projectId, kind: 'agent', id });
  }
  const { conversation } = await app.invoke<{ conversation: { project_id: string } }>(
    'conversations.move', { cid, projectId },
  );
  expect(conversation.project_id).toBe(projectId);
  await openPlannedProjectTask(page, cid);
}

function submitResult(summary: string, waitFor?: Promise<void>) {
  return { calls: [{ callId: 'call-e2e-submission', name: 'submit_handoff', args: { summary } }], waitFor };
}

function heldSubmission() {
  let release!: () => void;
  const waitFor = new Promise<void>(resolve => { release = resolve; });
  return { release, waitFor };
}

test.describe('task board scheduling (D29 planned dependencies)', () => {
  test.describe.configure({
    timeout: process.platform === 'win32' ? 120_000 : 60_000,
  });

  test('recovers an unstarted planned child and preserves the exact predecessor result on a later retry', async ({ modelOrkas: app, boardPage }) => {
    test.setTimeout(120_000);
    const cid = (await boardPage.locator('#conversation-list .conv-item').first().getAttribute('data-cid'))!;
    await bindPlannedRecoveryProject(app, boardPage, cid);
    type Row = { task_id: string; instruction: string; status: string; after?: string[]; retry_of_task_id?: string;
      result_msg_id?: string; predecessor_results?: Array<{ task_id: string; result_msg_id: string }> };
    const list = () => app.invoke<{ tasks: Row[]; recovered?: Row[] }>('groupChat.tasks.list', { cid });
    const existing = new Set((await list()).tasks.map(row => row.task_id));
    const planRows = async () => (await list()).tasks.filter(row => !existing.has(row.task_id));
    const baseline = app.modelRequests.length;
    app.setModelMode('controlled-slow');
    app.setModelRequestScript((_request, tools) => {
      app.setModelRequestScript(null);
      return tools.has('submit_handoff') ? submitResult('Launch introduction delivered.') : undefined;
    });
    const original = '@ContentWriter write the launch introduction. @UIDesigner make the slides from it. @DeepResearcher check the claims in those slides.';
    await sendMultiMention(boardPage, original);
    await expect.poll(() => app.modelRequests.length).toBe(baseline + 2);
    await expect.poll(async () => (await planRows()).map(row => row.status)).toEqual(['done', 'running', 'queued']);
    const [first, second, third] = await planRows();
    expect(third.after).toEqual([second.task_id]);
    await boardPage.locator('#chat-input').fill('@UIDesigner Add the footer date as a separate follow-up.');
    await boardPage.locator('#chat-input').press('Enter');
    await expect.poll(async () => (await planRows()).filter(row => row.status === 'queued').length).toBe(2);

    const page = await app.relaunch();
    await openPlannedProjectTask(page, cid);
    await expect(page.locator('#chat-history .chat-message.assistant', { hasText: 'Launch introduction delivered.' })).toHaveCount(1);
    const pending = page.locator(`#chat-task-board-list [data-task-id="${third.task_id}"]`);
    const resume = pending.locator('[data-act="task-resend"]');
    await expect(pending).toBeVisible();
    await expect(pending.locator('.chat-queue-dep')).toContainText('UIDesigner');
    await expect(resume).toBeDisabled();
    await expect(pending.locator('[data-act="task-edit"]')).toHaveCount(0);
    await expect(page.locator('#chat-task-board-list', { hasText: 'Add the footer date as a separate follow-up.' })).toContainText('Ready to resend');
    await expect.poll(async () => (await list()).recovered?.find(row => row.task_id === third.task_id)?.after)
      .toEqual([second.task_id]);
    expect(await app.invoke('groupChat.tasks.sendNow', { cid, task_id: third.task_id, restore_plan: true })).toMatchObject({ ok: false });
    expect(app.modelRequests).toHaveLength(baseline + 2);

    app.setModelMode('success');
    app.setModelRequestScript((_request, tools) => {
      app.setModelRequestScript(null);
      return tools.has('submit_handoff') ? submitResult('Slides from the launch introduction delivered.') : undefined;
    });
    const interrupted = page.locator('#chat-history .chat-message.assistant[data-interrupted="1"]');
    await interrupted.hover();
    await interrupted.locator('.bubble-retry-btn').click();
    await expect.poll(async () => (await list()).tasks.find(row => row.retry_of_task_id === second.task_id)?.status)
      .toBe('done');
    await expect(resume).toBeEnabled();
    expect(app.modelRequests).toHaveLength(baseline + 3);
    app.setModelMode('controlled-slow');
    await resume.click();
    await expect.poll(() => app.modelRequests.length).toBe(baseline + 4);
    expect(JSON.stringify(app.modelRequests.at(-1))).toContain('Slides from the launch introduction delivered.');
    await expect.poll(async () => (await list()).tasks.find(row => row.task_id === third.task_id)?.status).toBe('running');
    expect((await list()).tasks.find(row => row.task_id === first.task_id)?.status).toBe('done');
    expect((await list()).recovered?.some(row => row.task_id === third.task_id)).toBe(false);
    await expect(page.locator('#chat-history .chat-message.user', { hasText: original })).toHaveCount(1);

    const reopened = await app.relaunch();
    await openPlannedProjectTask(reopened, cid);
    const afterRestart = await list();
    const delivered = afterRestart.tasks.find(row => row.retry_of_task_id === second.task_id);
    expect(delivered?.result_msg_id).toBeTruthy();
    expect(afterRestart.tasks.find(row => row.task_id === third.task_id)?.predecessor_results).toEqual([
      { task_id: delivered!.task_id, result_msg_id: delivered!.result_msg_id },
    ]);
    const history = await app.invoke<{ history: Array<{ id: string; task_id?: string }> }>('conversations.history', { cid });
    const failedChild = history.history.slice().reverse().find(row => row.task_id === third.task_id);
    expect(failedChild?.id).toBeTruthy();
    const bubble = reopened.locator(`#chat-history .chat-message.assistant[data-msg-id="${failedChild!.id}"]`);
    app.setModelMode('success');
    app.setModelTextReplies(['Independent research delivered.']);
    await reopened.locator('#chat-input').fill('@DeepResearcher Independently check the office hours.');
    await reopened.locator('#chat-input').press('Enter');
    await expect(reopened.locator('#chat-history .chat-message.assistant', { hasText: 'Independent research delivered.' })).toBeVisible();
    await expect(reopened.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);

    app.setModelTextReplies(['Slide claims verified.']);
    await bubble.hover();
    await bubble.locator('.bubble-retry-btn').click();
    await expect(reopened.locator('#chat-history .chat-message.assistant', { hasText: 'Slide claims verified.' })).toBeVisible();
    expect(app.modelRequests).toHaveLength(baseline + 6);
    const isolated = JSON.stringify(app.modelRequests.at(-1));
    expect(isolated).toContain(JSON.stringify('<task-retry mode="recover">').slice(1, -1));
    expect(isolated.includes('Independent research delivered.')).toBe(false);
    expect({
      handoff: isolated.includes('<predecessor-task-result'),
      result: isolated.includes('Slides from the launch introduction delivered.'),
    }).toEqual({ handoff: true, result: true });
    await expect.poll(async () => (await list()).tasks.find(row => row.retry_of_task_id === third.task_id)?.status).toBe('done');
    expect((await list()).tasks.find(row => row.retry_of_task_id === third.task_id)?.after).toEqual([second.task_id]);
    expect(await app.invoke('groupChat.tasks.sendNow', { cid, task_id: third.task_id, restore_plan: true })).toMatchObject({ ok: false });
    expect(app.modelRequests).toHaveLength(baseline + 6);
  });

  test('keeps an explicitly cancelled planned child discarded after relaunch', async ({ modelOrkas: app, boardPage }) => {
    const cid = (await boardPage.locator('#conversation-list .conv-item').first().getAttribute('data-cid'))!;
    await bindPlannedRecoveryProject(app, boardPage, cid);
    const list = () => app.invoke<{ recovered?: Array<{ task_id: string }> }>('groupChat.tasks.list', { cid });
    const baseline = app.modelRequests.length;
    app.setModelMode('controlled-slow');
    await sendMultiMention(boardPage, '@ContentWriter write the intro. @UIDesigner build the slides from it.');
    await expect.poll(() => app.modelRequests.length).toBe(baseline + 1);
    const pending = boardPage.locator('#chat-task-board-list .chat-queue-item').filter({ has: boardPage.locator('.chat-queue-dep') });
    await expect(pending).toHaveCount(1);
    const taskId = (await pending.getAttribute('data-task-id'))!;
    await pending.locator('[data-act="task-cancel"]').click();
    await expect(pending.locator('[data-act="task-cancel"]')).toHaveCount(0);

    const page = await app.relaunch();
    await openPlannedProjectTask(page, cid);
    await expect(page.locator('#chat-history .chat-message.assistant[data-interrupted="1"] .bubble-retry-btn')).toBeVisible();
    expect((await list()).recovered?.find(row => row.task_id === taskId)).toBeUndefined();
    expect(await app.invoke('groupChat.tasks.sendNow', { cid, task_id: taskId, restore_plan: true })).toMatchObject({ ok: false });
    expect(app.modelRequests).toHaveLength(baseline + 1);
  });

  test('retracts when a serial multi-task run drains to one task', async ({
    modelOrkas, boardPage,
  }) => {
    const app = modelOrkas;
    const page = boardPage;
    const board = page.locator('#chat-task-board');
    const rows = page.locator('#chat-task-board-list .chat-queue-item');
    const before = app.modelRequests.length;

    const held = heldSubmission();
    app.setModelRequestScript((_request, tools) => tools.has('submit_handoff')
      ? submitResult('E2E intro written.', held.waitFor) : undefined);
    await sendMultiMention(page, '@ContentWriter write the intro piece. @UIDesigner build the deck from it.');
    await expect.poll(() => app.modelRequests.length, { timeout: 15_000 }).toBe(before + 1);

    // While the predecessor runs: the successor is queued and NAMES its
    // dependency on the board (not a second silent parallel run).
    await expect(board).toBeVisible({ timeout: 5_000 });
    await expect(rows).toHaveCount(2);
    await expect(page.locator('#chat-task-board-list .chat-queue-dep')).toHaveCount(1);
    // Assignment and dependency order are fixed when the task enters the
    // queue. The queued row keeps both facts visible, but exposes no selector
    // that could silently change who runs it or which result it waits for.
    const queuedRow = rows.nth(1);
    await expect(queuedRow.locator('xpath=ancestor::section[contains(@class, "chat-queue-agent-group")][1]').locator('.chat-queue-agent-name')).toHaveText('UIDesigner');
    await expect(queuedRow.locator('[data-act="task-reassign"]')).toHaveCount(0);
    await expect(queuedRow.locator('[data-act="task-after"]')).toHaveCount(0);

    await expect(queuedRow.locator('[data-act="task-edit"], [data-act="task-send-now"]')).toHaveCount(0);
    await expect(queuedRow.locator('[data-act="task-cancel"]')).toBeVisible();

    // The header still supports a compact view while multiple tasks need the
    // board; expanding it restores both actionable rows.
    const header = page.locator('#chat-task-board .chat-queue-header');
    await header.click();
    await expect(page.locator('#chat-task-board-list')).toBeHidden();
    await expect(board).toBeVisible();
    await header.click();
    await expect(rows).toHaveCount(2);

    // Successor releases automatically and its turn input carries the
    // predecessor's persisted result.
    held.release();
    app.setModelTextReplies(['E2E deck built from the intro.']);
    await expect.poll(() => app.modelRequests.length, { timeout: 20_000 }).toBe(before + 2);
    const successorRequest = JSON.stringify(app.modelRequests[app.modelRequests.length - 1]);
    expect(successorRequest).toContain('predecessor-task-result');
    // Once the predecessor is terminal, the remaining ordinary running task
    // is represented by its conversation bubble and no longer needs a board.
    await expect(board).toBeHidden({ timeout: 10_000 });

    // Both replies still land in history, which remains the durable outcome
    // surface after the transient multi-task controls retract.
    await expect(page.locator('#chat-history')).toContainText('E2E deck built from the intro.', { timeout: 20_000 });
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
    await expect(board).toBeHidden();

  });

  test('keeps ordinary admission hidden despite delayed prior-turn events and surfaces a real queue', async ({ modelOrkas, boardPage }) => {
    const app = modelOrkas;
    const page = boardPage;
    const board = page.locator('#chat-task-board');
    const rows = page.locator('#chat-task-board-list .chat-queue-item');
    const afterFirstBatch = app.modelRequests.length;
    app.setModelMode('controlled-slow');
    const input = page.locator('#chat-input');
    // Observe the whole admission interval, not just its final DOM state. A
    // normal send is born `queued` before the scheduler claims it; rendering
    // that internal transition briefly flashed the task board even though the
    // assertion below eventually saw the correct hidden state.
    await page.evaluate(() => {
      const board = document.getElementById('chat-task-board');
      if (!board) throw new Error('missing task board');
      const probe = { becameVisible: false, observer: null as MutationObserver | null };
      const inspect = () => {
        if (window.getComputedStyle(board).display !== 'none') probe.becameVisible = true;
      };
      probe.observer = new MutationObserver(inspect);
      probe.observer.observe(board, { attributes: true, attributeFilter: ['style', 'class'] });
      inspect();
      (window as any).__orkasTaskBoardFlashProbe = probe;
      const taskBoard = (window as any).TaskBoard;
      const original = taskBoard.onEvent;
      const captured: Array<{ cid: string; event: any }> = [];
      taskBoard.onEvent = (cid: string, event: any) => {
        if (event.task?.status === 'running') captured.push({ cid, event: JSON.parse(JSON.stringify(event)) });
        return original(cid, event);
      };
      (window as any).__orkasTaskBoardEventProbe = { original, captured };
    });
    await input.fill('@ContentWriter start a later long draft.');
    await input.dispatchEvent('input');
    await page.locator('#chat-send-btn').click();
    await expect.poll(() => app.modelRequests.length, { timeout: 15_000 }).toBe(afterFirstBatch + 1);
    app.setModelMode('success');
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
    const priorCid = await page.locator('#conversation-list .conv-item').first().getAttribute('data-cid');
    const priorTaskId = await page.evaluate(() => (
      (window as any).__orkasTaskBoardEventProbe.captured[0]?.event.task.task_id
    ));
    expect(priorTaskId).toBeTruthy();
    await expect.poll(async () => {
      const data = await app.invoke<{ tasks: Array<{ task_id: string; status: string }> }>('groupChat.tasks.list', { cid: priorCid });
      return data.tasks.find((task) => task.task_id === priorTaskId)?.status;
    }).toBe('done');
    // Replay the actual running snapshot from a completed turn, as a slow
    // redundant observer can do after the primary stream or list has settled
    // it. The next ordinary send must not see a phantom concurrent task.
    await page.evaluate(() => {
      const probe = (window as any).__orkasTaskBoardEventProbe;
      const delayed = probe.captured[0];
      if (!delayed) throw new Error('missing captured running task event');
      // Deliver immediately before the new task event, after any reconnect
      // resync. Otherwise resync could repair the injected defect before the
      // assertion ever exercises the competing event streams.
      (window as any).TaskBoard.onEvent = (cid: string, event: any) => {
        if (cid === delayed.cid && event.type === 'task_created'
          && event.task?.task_id !== delayed.event.task.task_id) {
          (window as any).TaskBoard.onEvent = probe.original;
          probe.original(delayed.cid, delayed.event);
          probe.replayed = true;
        }
        return probe.original(cid, event);
      };
    });
    app.setModelMode('controlled-slow');
    await input.fill('@ContentWriter start the next independent draft.');
    await input.press('Enter');
    await expect.poll(() => app.modelRequests.length, { timeout: 15_000 }).toBe(afterFirstBatch + 2);
    const admissionProbe = await page.evaluate(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const probe = (window as any).__orkasTaskBoardFlashProbe;
      probe?.observer?.disconnect();
      delete (window as any).__orkasTaskBoardFlashProbe;
      const eventProbe = (window as any).__orkasTaskBoardEventProbe;
      (window as any).TaskBoard.onEvent = eventProbe.original;
      delete (window as any).__orkasTaskBoardEventProbe;
      return { flashed: probe?.becameVisible === true, replayed: eventProbe.replayed === true };
    });
    expect(admissionProbe).toEqual({ flashed: false, replayed: true });
    await expect(board).toBeHidden();

    await input.fill('@ContentWriter queue a later revision.');
    await input.press('Enter');
    await expect(board).toBeVisible({ timeout: 5_000 });
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toContainText('queue a later revision');

    app.setModelMode('success');
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    await expect.poll(() => app.modelRequests.length, { timeout: 20_000 }).toBe(afterFirstBatch + 3);
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
    await expect(board).toBeHidden({ timeout: 10_000 });
  });

  test('a two-mention message written on the new-chat landing page dispatches both agents', async ({
    modelOrkas,
  }) => {
    // Scenario value: the landing page is where most tasks start. It used to
    // be able to address exactly ONE agent — picking from the `@` list ate the
    // typed `@` and only moved the recipient chip — so a deliberate two-agent
    // request silently became a one-agent run (on-device 2026-08-26).
    const app = modelOrkas;
    if (!app.page) throw new Error('Orkas renderer is unavailable');
    const page = app.page;
    const before = app.modelRequests.length;

    await page.locator('#new-chat-btn').click();
    // The chip preview resolves names against the Agent summary cache.
    await page.evaluate(async () => {
      await (window as any).loadRendererFeature('agents');
      await (window as any).loadAgents(true, { summary: true });
    });
    const held = heldSubmission();
    app.setModelRequestScript((_request, tools) => tools.has('submit_handoff')
      ? submitResult('E2E intro written.', held.waitFor) : undefined);
    app.setModelTextReplies(['E2E deck built from the intro.']);

    const input = page.locator('#new-chat-input');
    await input.fill('@ContentWriter write the intro piece. @UIDesigner build the deck from it.');
    await input.dispatchEvent('input');
    // The chip is this surface's only routing preview: it must name BOTH
    // assignees rather than a single picked recipient. Order is decided by
    // the dispatch planner (D29), so no order toggle is offered.
    await expect(page.locator('#new-chat-recipient-name')).toHaveText('ContentWriter, UIDesigner');
    await expect(page.locator('#new-chat-seq-toggle')).toHaveCount(0);

    await page.locator('#new-chat-send-btn').click();
    await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);

    // Both assignees reach the board of the conversation this send created,
    // and the second one depends on the first (the fixture plan's chain).
    const rows = page.locator('#chat-task-board-list .chat-queue-item');
    await expect(rows).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('#chat-task-board-list .chat-queue-dep')).toHaveCount(1);

    // Both turns really ran — a single-agent regression leaves the second
    // reply (and its model request) missing.
    held.release();
    await expect(page.locator('#chat-history')).toContainText('E2E deck built from the intro.', { timeout: 30_000 });
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
    expect(app.modelRequests.length).toBeGreaterThanOrEqual(before + 2);
  });

  test('plans explicit Commander and Agent assignments in dependency order (D29)', async ({
    modelOrkas, boardPage,
  }) => {
    const app = modelOrkas;
    const page = boardPage;
    const before = app.modelRequests.length;
    const plannerCalls = app.dispatchPlannerRequests.length;
    const held = heldSubmission();
    app.setModelRequestScript((_request, tools) => tools.has('submit_handoff')
      ? submitResult('E2E outline ready.', held.waitFor) : undefined);
    app.setDispatchPlanReplies([JSON.stringify({
      tasks: [
        { key: 't1', assignee: 'commander', part: '写一个大纲', after: [] },
        { key: 't2', assignee: 'a1', part: '基于大纲写正文', after: ['t1'] },
      ],
      references: [],
      question: null,
    })]);

    const input = page.locator('#chat-input');
    await input.fill('@指挥官 写一个大纲 @ContentWriter 基于大纲写正文');
    await input.dispatchEvent('input');
    await expect(page.locator('#chat-recipient-name')).toHaveText(/^(Commander|指挥官), ContentWriter$/);
    await page.locator('#chat-send-btn').click();
    await expect.poll(() => app.dispatchPlannerRequests.length, { timeout: 15_000 }).toBe(plannerCalls + 1);
    await expect.poll(() => app.modelRequests.length, { timeout: 15_000 }).toBe(before + 1);

    // Commander runs its planned part; the addressed Agent waits for its result.
    const board = page.locator('#chat-task-board');
    const rows = page.locator('#chat-task-board-list .chat-queue-item');
    await expect(board).toBeVisible();
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('写一个大纲');
    await expect(rows.nth(1)).toContainText('基于大纲写正文');
    await expect(page.locator('#chat-task-board-list .chat-queue-dep')).toHaveCount(1);

    app.setModelTextReplies(['E2E article written from the outline.']);
    held.release();
    await expect.poll(() => app.modelRequests.length, { timeout: 20_000 }).toBe(before + 2);
    const agentRequest = JSON.stringify(app.modelRequests.at(-1));
    expect(agentRequest).toContain('predecessor-task-result');
    expect(agentRequest).toContain('基于大纲写正文');
    await expect(page.locator('#chat-history')).toContainText('E2E article written from the outline.', { timeout: 30_000 });
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
    await expect(board).toBeHidden();
  });

  test('waits for the actual delegated result before starting a planned successor', async ({ modelOrkas: app, boardPage: page }, testInfo) => {
    const before = app.modelRequests.length;
    const fact = 'Verified revenue is 731 units.';
    app.setDispatchPlanReplies([JSON.stringify({ tasks: [
      { key: 't1', assignee: 'commander', part: 'Determine the verified revenue', after: [] },
      { key: 't2', assignee: 'a1', part: 'Summarize the verified revenue', after: ['t1'] },
    ], references: [], question: null })]);
    const held = heldSubmission();
    let requested = false;
    app.setModelRequestScript((_request, tools) => {
      if (tools.has('hand_off_to')) return { calls: [{ callId: 'call-delegate', name: 'hand_off_to',
        args: { to: '78900d8758bc', message: 'Determine the verified revenue' } }] };
      if (tools.has('submit_handoff')) {
        requested = true;
        return submitResult(fact, held.waitFor);
      }
      return { text: 'Revenue summary prepared.' };
    });
    await sendMultiMention(page, '@commander determine the verified revenue, then @ContentWriter summarize that revenue.');
    try {
      await expect.poll(() => requested, { timeout: 20_000 }).toBe(true);
      const board = page.locator('#chat-task-board');
      const successor = board.locator('.chat-queue-item').filter({ hasText: 'Summarize the verified revenue' });
      await expect(board).toBeVisible();
      await expect(successor.locator('.chat-queue-dep')).toBeVisible();
      expect(app.modelRequests).toHaveLength(before + 2);
      await board.screenshot({ path: testInfo.outputPath('delegated-dependency-waiting.png') });
    } finally {
      held.release();
    }
    await expect.poll(() => app.modelRequests.length, { timeout: 20_000 }).toBe(before + 3);
    const successorRequest = JSON.stringify(app.modelRequests.at(-1));
    expect(successorRequest).toContain('predecessor-task-result');
    expect(successorRequest).toContain(fact);
    await expect(page.locator('#chat-history')).toContainText('Revenue summary prepared.', { timeout: 20_000 });
    await expect(page.locator('#chat-task-board')).toBeHidden({ timeout: 20_000 });
  });

  test('shows a send as running while it is planned, and Stop leaves no task (D29)', async ({
    modelOrkas, boardPage,
  }, testInfo) => {
    const app = modelOrkas;
    const page = boardPage;
    const before = app.modelRequests.length;
    const plannerCalls = app.dispatchPlannerRequests.length;
    app.holdDispatchPlan();
    await sendMultiMention(page, '@ContentWriter 写初稿，然后 @UIDesigner 做成幻灯片 STOP_WHILE_PLANNING');
    await expect.poll(() => app.dispatchPlanParked, { timeout: 15_000 }).toBe(true);

    // Planning takes seconds: the message is already in history and the send
    // is visibly running, so the user can see it and stop it.
    await expect(page.locator('#chat-history .chat-message.user').last()).toContainText('STOP_WHILE_PLANNING');
    await expect(page.locator('#chat-task-board').getByText('Arranging', { exact: true })).toBeVisible();
    const sendBtn = page.locator('#chat-send-btn');
    await expect(sendBtn).toHaveClass(/\bstreaming\b/);
    await page.screenshot({ path: testInfo.outputPath('planning-in-progress.png') });
    await sendBtn.click();
    await expect(sendBtn).not.toHaveClass(/\bstreaming\b/, { timeout: 15_000 });
    app.releaseDispatchPlan();

    const cid = await page.evaluate<string>('currentCid');
    const { tasks } = await app.invoke<{ tasks: Array<{ instruction: string }> }>('groupChat.tasks.list', { cid });
    expect(tasks.filter((task) => task.instruction.includes('STOP_WHILE_PLANNING'))).toEqual([]);
    expect(app.dispatchPlannerRequests.length).toBe(plannerCalls + 1);
    expect(app.modelRequests.length).toBe(before);
    await expect(page.locator('#chat-task-board')).toBeHidden();
  });

  test('continues a blocked slide task with the successful research retry without a second click', async ({
    modelOrkas: app, boardPage: page,
  }) => {
    test.setTimeout(95_000);
    const plannerCalls = app.dispatchPlannerRequests.length;
    const fact = 'Confirmed April revenue was 28743 dollars.';
    const delivery = 'The monthly slide is ready.';
    app.setDispatchPlanReplies([JSON.stringify({ tasks: [
      { key: 't1', assignee: 'a1', part: 'Check April revenue.', after: [] },
      { key: 't2', assignee: 'a2', part: 'Make a monthly slide from the revenue.', after: ['t1'] },
    ], references: [], question: null })]);
    app.holdDispatchPlan();
    await sendMultiMention(page, '@ContentWriter check April revenue. @UIDesigner make a slide with that figure.');
    await expect.poll(() => app.dispatchPlanParked, { timeout: 15_000 }).toBe(true);
    // Each deliberately failed turn makes one request and three retries.
    for (let attempt = 0; attempt < 1 * 4; attempt++) {
      app.expectApiFailure('POST', '/api/v1/chat/completions', 500);
    }
    app.setModelMode('http-error');
    app.releaseDispatchPlan();
    await expect(page.locator('#chat-task-board-list [data-act="task-run-anyway"]')).toBeVisible({ timeout: 40_000 });

    const before = app.modelRequests.length;
    app.setModelMode('success');
    app.setModelRequestScript((_request, tools) => tools.has('submit_handoff') ? submitResult(fact) : { text: delivery });
    const retry = page.locator('#chat-history .bubble-retry-btn').last();
    await retry.locator('xpath=ancestor::*[contains(@class, "chat-message")]').hover();
    await retry.click();
    await expect(page.locator('#chat-history .chat-message.assistant', { hasText: fact })).toBeVisible();
    await expect(page.locator('#chat-history .chat-message.assistant', { hasText: delivery })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#chat-task-board')).toBeHidden();
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
    expect(app.dispatchPlannerRequests).toHaveLength(plannerCalls + 1);
    expect(app.modelRequests).toHaveLength(before + 2);
    const input = JSON.stringify(app.modelRequests.at(-1)!.messages);
    expect(input).toContain('Make a monthly slide from the revenue.');
    expect(input).toContain(fact);
    expect(input).not.toContain('<missing-predecessor-results>');
  });

  test('continues once after retrying Commander and then the failed specialist it handed off to', async ({
    modelOrkas: app, boardPage: page,
  }) => {
    test.setTimeout(150_000);
    const plans = app.dispatchPlannerRequests.length;
    const fact = 'Verified revenue is 731 units.';
    const delivery = 'The revenue summary is ready.';
    app.setDispatchPlanReplies([JSON.stringify({ tasks: [
      { key: 't1', assignee: 'commander', part: 'Determine the verified revenue', after: [] },
      { key: 't2', assignee: 'a1', part: 'Summarize the verified revenue', after: ['t1'] },
    ], references: [], question: null })]);
    app.holdDispatchPlan();
    await sendMultiMention(page, '@commander determine the verified revenue, then @ContentWriter summarize that revenue.');
    await expect.poll(() => app.dispatchPlanParked, { timeout: 15_000 }).toBe(true);
    // Each deliberately failed turn makes one request and three retries.
    for (let attempt = 0; attempt < 2 * 4; attempt++) {
      app.expectApiFailure('POST', '/api/v1/chat/completions', 500);
    }
    app.setModelMode('http-error');
    app.releaseDispatchPlan();
    const blocked = page.locator('#chat-task-board-list [data-act="task-run-anyway"]');
    const retries = page.locator('#chat-history .bubble-retry-btn');
    const retryLast = async () => {
      await retries.last().locator('xpath=ancestor::*[contains(@class, "chat-message")]').hover();
      await retries.last().click();
    };
    await expect(blocked).toBeVisible({ timeout: 40_000 });
    app.setModelMode('success');
    app.setModelRequestScript((_request, tools) => {
      if (!tools.has('hand_off_to')) return;
      // Only the next request, the specialist's turn, should fail.
      app.setModelMode('http-error');
      return { calls: [{ callId: 'call-retry-delegate', name: 'hand_off_to',
        args: { to: '78900d8758bc', message: 'Determine the verified revenue' } }] };
    });
    await retryLast();
    await expect(retries).toHaveCount(2, { timeout: 40_000 });
    await expect(blocked).toBeVisible();
    const before = app.modelRequests.length;
    app.setModelMode('success');
    app.setModelRequestScript((_request, tools) => tools.has('submit_handoff') ? submitResult(fact) : { text: delivery });
    await retryLast();
    await expect(page.locator('#chat-history .chat-message.assistant', { hasText: delivery })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#chat-task-board')).toBeHidden();
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
    expect(app.dispatchPlannerRequests).toHaveLength(plans + 1);
    expect(app.modelRequests).toHaveLength(before + 2);
    const input = JSON.stringify(app.modelRequests.at(-1)!.messages);
    expect(input).toContain('Summarize the verified revenue');
    expect(input).toContain(fact);
    expect(input).not.toContain('<missing-predecessor-results>');
  });

  test('keeps a skipped input visible once on immediate retry and after another assignment', async ({
    modelOrkas: app, boardPage: page,
  }) => {
    test.setTimeout(150_000);
    const plans = app.dispatchPlannerRequests.length;
    const work = 'Create the monthly slide from the verified number.';
    app.setDispatchPlanReplies([JSON.stringify({ tasks: [
      { key: 't1', assignee: 'a1', part: 'Check April revenue.', after: [] },
      { key: 't2', assignee: 'a2', part: work, after: ['t1'] },
    ], references: [], question: null })]);
    app.holdDispatchPlan();
    await sendMultiMention(page, '@ContentWriter check April revenue. @UIDesigner create the monthly slide with that figure.');
    await expect.poll(() => app.dispatchPlanParked, { timeout: 15_000 }).toBe(true);
    // Each deliberately failed turn makes one request and three retries.
    for (let attempt = 0; attempt < 3 * 4; attempt++) {
      app.expectApiFailure('POST', '/api/v1/chat/completions', 500);
    }
    app.setModelMode('http-error');
    app.releaseDispatchPlan();
    const start = page.locator('#chat-task-board-list [data-act="task-run-anyway"]');
    await expect(start).toBeVisible({ timeout: 40_000 });
    await start.click();

    const retries = page.locator('#chat-history .bubble-retry-btn');
    const checkInput = () => {
      const input = JSON.stringify(app.modelRequests.at(-1)!.messages);
      expect(input).toContain(work);
      expect(input.match(/Do not invent their output/g)).toHaveLength(1);
      expect(input).toContain('@ContentWriter (failed)');
      expect(input).not.toContain('green logo');
    };
    const retryLastFailure = async () => {
      await retries.last().locator('xpath=ancestor::*[contains(@class, "chat-message")]').hover();
      await retries.last().click();
    };
    await expect(retries).toHaveCount(2, { timeout: 40_000 });
    checkInput();
    // Fail the immediate retry as well. The next retry will need its own saved hand-off.
    await retryLastFailure();
    await expect(retries).toHaveCount(3, { timeout: 40_000 });
    checkInput();
    app.setModelMode('success');
    app.setModelTextReplies(['The green logo is ready.', 'Monthly draft returned.']);
    await page.locator('#chat-input').fill('@UIDesigner Design a green logo as a separate task.');
    await page.locator('#chat-input').press('Enter');
    await expect(page.locator('#chat-history .chat-message.assistant', { hasText: 'The green logo is ready.' })).toBeVisible();
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
    const before = app.modelRequests.length;
    await retryLastFailure();
    await expect(page.locator('#chat-history .chat-message.assistant', { hasText: 'Monthly draft returned.' })).toBeVisible();
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
    expect(app.modelRequests).toHaveLength(before + 1);
    expect(app.dispatchPlannerRequests).toHaveLength(plans + 1);
    checkInput();
  });

  test('stopping the running predecessor blocks the successor visibly; run-anyway releases it visibly', async ({
    modelOrkas, boardPage,
  }) => {
    const app = modelOrkas;
    const page = boardPage;
    const board = page.locator('#chat-task-board');
    const rows = page.locator('#chat-task-board-list .chat-queue-item');
    const before = app.modelRequests.length;
    const recoveryWarnings: string[] = [];
    page.on('console', message => {
      if (message.text().includes('plan recovery history reconcile failed')) {
        recoveryWarnings.push(message.text());
      }
    });

    app.setModelMode('very-slow');
    await sendMultiMention(page, '@ContentWriter slow research task. @UIDesigner deck after research.');
    await expect.poll(() => app.modelRequests.length, { timeout: 15_000 }).toBe(before + 1);
    await expect(rows).toHaveCount(2, { timeout: 5_000 });

    // Per-task Stop on the RUNNING row (first row) — §4.8: the dependent
    // successor must surface as blocked with the run-anyway decision, never
    // silently cancel and never stay painted queued.
    await rows.first().locator('[data-act="task-cancel"]').click();
    const runAnyway = page.locator('#chat-task-board-list [data-act="task-run-anyway"]');
    await expect(runAnyway).toBeVisible({ timeout: 10_000 });

    // Run anyway: the released turn is a full visible execution — reply in
    // the chat, board cleared — even though no send stream was open when the
    // user clicked (the click itself must re-attach event delivery).
    app.setModelMode('success');
    app.setModelTextReplies(['ran anyway fine.']);
    // Simulate a missed history render while the canonical seed reply remains
    // on disk. Reattaching must recover it once as well as show the new reply.
    const seedReply = page.locator('#chat-history .chat-message.assistant').filter({ hasText: 'ok task board' });
    await expect(seedReply).toHaveCount(1);
    await seedReply.evaluate(node => node.remove());
    await runAnyway.click();
    await expect.poll(() => app.modelRequests.length, { timeout: 15_000 }).toBe(before + 2);
    await expect(page.locator('#chat-history')).toContainText('ran anyway fine.', { timeout: 15_000 });
    // The lone blocked row remained visible long enough to recover. Once it
    // is released into an ordinary single run, the board retracts and the
    // final result remains in chat history.
    await expect(board).toBeHidden({ timeout: 10_000 });
    await expect(seedReply).toHaveCount(1);
    expect(recoveryWarnings).toEqual([]);
  });

  test('groups by agent, drags queued messages only within that agent, and removes cancelled sends', async ({ modelOrkas, boardPage }, testInfo) => {
    const app = modelOrkas;
    const page = boardPage;
    const before = app.modelRequests.length;
    const input = page.locator('#chat-input');
    const rows = page.locator('#chat-task-board-list .chat-queue-item');
    const groups = page.locator('#chat-task-board-list .chat-queue-agent-group');
    const send = async (text: string) => {
      await input.fill(text);
      await input.press('Enter');
      // This scenario prepares distinct accepted sends before testing drag
      // order. A key event alone does not await the async send: filling the
      // next draft early lets the previous acknowledgement clear that draft.
      await expectComposerText(input, '');
    };
    const row = (text: string) => rows.filter({ hasText: text });
    app.setModelMode('controlled-slow');
    await send('@ContentWriter draft the article.');
    await expect.poll(() => app.modelRequests.length).toBe(before + 1);
    await send('@UIDesigner draft the layout.');
    await expect.poll(() => app.modelRequests.length).toBe(before + 2);
    // Two actual unfinished tasks still surface the execution controls even
    // without queued work; stale event protection must preserve this rule.
    await expect(page.locator('#chat-task-board')).toBeVisible();
    await expect(rows).toHaveCount(2);
    await send('@ContentWriter queued first revision.');
    await send('@UIDesigner queued layout revision.');
    await send('@ContentWriter queued second revision.');
    await send('@ContentWriter discard this unsent revision.');
    await expect(rows).toHaveCount(6);
    await expect(groups.locator('.chat-queue-agent-name')).toHaveText(['ContentWriter', 'UIDesigner']);
    await expect(groups.nth(0).locator('.chat-queue-item')).toHaveCount(4);
    await expect(groups.nth(1).locator('.chat-queue-item')).toHaveCount(2);
    await expect(row('draft the article.')).toHaveAttribute('draggable', 'false');
    await expect(row('queued first revision.')).toHaveAttribute('draggable', 'true');
    await expect(row('queued first revision.').locator('.chat-queue-drag svg')).toBeVisible();
    await expect(row('draft the article.').locator('.chat-queue-drag')).toHaveCount(0);
    await expect(groups.nth(0).locator('.chat-queue-agent-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(groups.nth(1).locator('.chat-queue-agent-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(rows.locator('[data-act="task-move-up"], [data-act="task-move-down"]')).toHaveCount(0);

    const cid = await page.locator('#conversation-list .conv-item').first().getAttribute('data-cid');
    expect(cid).toBeTruthy();
    const readTasks = async () => (await app.invoke<{ tasks: Array<{ task_id: string; instruction: string; assignee: string; status: string; order?: number }> }>(
      'groupChat.tasks.list', { cid },
    )).tasks;
    const cancelledId = await row('discard this unsent revision.').getAttribute('data-task-id');
    await row('discard this unsent revision.').locator('[data-act="task-cancel"]').click();
    await expect(rows).toHaveCount(5);
    await expect(row('discard this unsent revision.')).toHaveCount(0);
    await expect(page.locator('#chat-task-board-count')).toHaveText('5');
    await page.evaluate(async (conversationId) => {
      (window as any).TaskBoard.resync(conversationId);
      await (window as any).TaskBoard.sync(conversationId);
    }, cid);
    await expect(row('discard this unsent revision.')).toHaveCount(0);
    expect((await readTasks()).find((task) => task.task_id === cancelledId)?.status).toBe('cancelled');

    // Keep one native gesture pressed across a refresh, all the way to the persisted reorder.
    const dragHandle = row('queued second revision.').locator('.chat-queue-drag');
    // Runtime repaint can replace the row while the fixture scrolls it into view.
    await expect(async () => {
      await dragHandle.scrollIntoViewIfNeeded({ timeout: 1000 });
    }).toPass({ timeout: 5000 });
    const expectedTask = await row('queued second revision.').getAttribute('data-task-id');
    const geometry: { bounds: Awaited<ReturnType<typeof dragHandle.boundingBox>> } = { bounds: null };
    await expect.poll(async () => {
      geometry.bounds = await dragHandle.boundingBox();
      return geometry.bounds !== null;
    }).toBe(true);
    const bounds = geometry.bounds;
    if (!bounds) throw new Error('Queued drag handle is unavailable');
    const { x, y } = bounds;
    // A repaint can replace the locator's node before mouse-down. Observe the
    // actual pressed node and use only that node for the held-gesture assertion.
    const pressed = await page.evaluateHandle(() => {
      let source: Element | null = null;
      function capture(event: PointerEvent) {
        source = (event.target as Element | null)?.closest('.chat-queue-drag') ?? null;
      }
      document.addEventListener('pointerdown', capture, { capture: true, once: true });
      return { get source() { return source; }, dispose: () => document.removeEventListener('pointerdown', capture, true) };
    });
    try {
      await page.mouse.move(x + 8, y + 8);
      await page.mouse.down();
      expect(await pressed.evaluate(state => state.source?.closest('.chat-queue-item')?.getAttribute('data-task-id'))).toBe(expectedTask);
      await page.evaluate((conversationId) => { (window as any).TaskBoard.render(conversationId); }, cid);
      expect(await pressed.evaluate(state => state.source?.isConnected)).toBe(true);
      const target = await row('queued first revision.').boundingBox();
      if (!target) throw new Error('Queued drop target is unavailable');
      await page.mouse.move(target.x + 130, target.y + 3, { steps: 8 });
      await page.mouse.move(target.x + 131, target.y + 3);
    } finally {
      await page.mouse.up();
      await pressed.evaluate(state => state.dispose());
      await pressed.dispose();
    }
    await expect(groups.nth(0).locator('.chat-queue-item')).toHaveText([
      /draft the article/, /queued second revision/, /queued first revision/,
    ]);
    const queueOrder = async () => (await readTasks()).filter((task) => task.status === 'queued')
      .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)).map((task) => task.instruction);
    await expect.poll(queueOrder).toEqual([
      expect.stringContaining('queued second revision'),
      expect.stringContaining('queued layout revision'),
      expect.stringContaining('queued first revision'),
    ]);
    const savedOrder = await queueOrder();

    // Cross-agent and running-row drop attempts leave persisted order intact.
    await row('queued first revision.').dragTo(row('queued layout revision.'), {
      sourcePosition: { x: 130, y: 12 }, targetPosition: { x: 130, y: 3 },
    });
    await row('queued first revision.').dragTo(row('draft the article.'), {
      sourcePosition: { x: 130, y: 12 }, targetPosition: { x: 130, y: 3 },
    });
    expect(await queueOrder()).toEqual(savedOrder);
    const tasks = await readTasks();
    const first = tasks.find((task) => task.instruction.includes('queued first revision'))!;
    const other = tasks.find((task) => task.instruction.includes('queued layout revision'))!;
    expect(await app.invoke('groupChat.tasks.reorder', {
      cid, task_id: first.task_id, before_task_id: other.task_id,
    })).toMatchObject({ ok: false, error: 'different_assignee' });
    expect(await queueOrder()).toEqual(savedOrder);

    // Finish both initial turns, then hold their successors. Completed rows
    // must leave a still-visible multi-agent board, including after resync.
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    app.setModelMode('controlled-slow');
    await expect.poll(() => app.modelRequests.length).toBe(before + 4);
    await expect(row('draft the article.')).toHaveCount(0);
    await expect(row('draft the layout.')).toHaveCount(0);
    await expect(rows).toHaveCount(3);
    await expect(page.locator('#chat-task-board-count')).toHaveText('3');
    await expect(row('queued second revision.')).toHaveAttribute('draggable', 'false');
    await expect(row('queued second revision.').locator('.chat-queue-drag')).toHaveCount(0);
    await expect(row('queued first revision.').locator('.chat-queue-drag')).toBeVisible();

    const firstToggle = groups.nth(0).locator('.chat-queue-agent-toggle');
    const secondToggle = groups.nth(1).locator('.chat-queue-agent-toggle');
    await firstToggle.click();
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(groups.nth(0).locator('.chat-queue-agent-items')).toBeHidden();
    await expect(groups.nth(1).locator('.chat-queue-agent-items')).toBeVisible();
    await expect(page.locator('#chat-task-board-count')).toHaveText('3');
    await page.evaluate((conversationId) => {
      (window as any).TaskBoard.resync(conversationId);
      (window as any).TaskBoard.render(conversationId);
    }, cid);
    await expect(firstToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(row('draft the article.')).toHaveCount(0);
    await firstToggle.focus();
    await firstToggle.press('Enter');
    await expect(groups.nth(0).locator('.chat-queue-agent-items')).toBeVisible();

    // Capture the actual renderer in the user's language, with both groups
    // visible and then one folded. Locale rerenders must preserve that choice.
    await page.evaluate(async (conversationId) => {
      await (window as any).setLang('zh');
      (window as any).TaskBoard.render(conversationId);
    }, cid);
    await input.focus();
    await page.mouse.move(0, 0);
    await page.locator('#chat-task-board-list').evaluate((list) => { list.scrollTop = 0; });
    await page.locator('#chat-task-board').screenshot({ path: testInfo.outputPath('agent-groups-expanded.png') });
    await secondToggle.click();
    await expect(groups.nth(1).locator('.chat-queue-agent-items')).toBeHidden();
    await expect(groups.nth(0).locator('.chat-queue-agent-items')).toBeVisible();
    await page.evaluate((conversationId) => { (window as any).TaskBoard.render(conversationId); }, cid);
    await expect(secondToggle).toHaveAttribute('aria-expanded', 'false');
    await page.mouse.move(0, 0);
    await page.locator('#chat-task-board').screenshot({ path: testInfo.outputPath('agent-groups-collapsed.png') });
    await secondToggle.focus();
    // A task event can replace the group between Space down and up. Keep
    // keyboard ownership and activate once even across that live repaint.
    await page.keyboard.down('Space');
    await page.evaluate((conversationId) => { (window as any).TaskBoard.render(conversationId); }, cid);
    await expect(secondToggle).toBeFocused();
    await page.keyboard.down('Space'); // Holding the key must not toggle twice.
    await page.keyboard.up('Space');
    await expect(groups.nth(1).locator('.chat-queue-agent-items')).toBeVisible();
    await secondToggle.press('Space');
    await expect(groups.nth(1).locator('.chat-queue-agent-items')).toBeHidden();
    await secondToggle.press('Enter');
    await expect(groups.nth(1).locator('.chat-queue-agent-items')).toBeVisible();
    await expect(groups.nth(0).locator('.chat-queue-agent-items')).toBeVisible();

    app.setModelMode('success');
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
    const calls = app.modelRequests.slice(before).map((request) => JSON.stringify(request));
    const firstIndex = calls.findIndex((request) => request.includes('queued first revision'));
    const secondIndex = calls.findIndex((request) => request.includes('queued second revision'));
    expect(secondIndex).toBeGreaterThanOrEqual(2);
    expect(firstIndex).toBeGreaterThan(secondIndex);
    expect(calls.some((request) => request.includes('discard this unsent revision'))).toBe(false);
    await expect(page.locator('#chat-history')).not.toContainText('discard this unsent revision');
    await expect(page.locator('#chat-task-board')).toBeHidden();
  });

  test('edits through the composer, holds admission, and executes the saved multiline message', async ({ modelOrkas, boardPage }, testInfo) => {
    const app = modelOrkas;
    const page = boardPage;
    const before = app.modelRequests.length;
    const input = page.locator('#chat-input');
    await expect(page.locator('#chat-queue-edit-delete-btn')).toHaveCount(0);
    app.setModelMode('controlled-slow');
    await input.fill('@ContentWriter keep writing the first draft.');
    await input.press('Enter');
    await expect.poll(() => app.modelRequests.length).toBe(before + 1);
    await input.fill('@ContentWriter old pending wording.');
    await input.press('Enter');
    const oldRow = page.locator('#chat-task-board-list .chat-queue-item', { hasText: 'old pending wording.' });
    await expect(oldRow).toBeVisible();
    const taskId = await oldRow.getAttribute('data-task-id');
    const cid = await page.locator('#conversation-list .conv-item').first().getAttribute('data-cid');
    expect(await oldRow.locator('.chat-queue-actions button').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-act'))))
      .toEqual(['task-send-now', 'task-edit', 'task-cancel']);
    await input.fill('Unsent composer draft stays intact');
    await oldRow.locator('[data-act="task-edit"]').click();
    await expectComposerText(input, /old pending wording/);
    await expect(page.locator('.ui-dialog-overlay.open:visible')).toHaveCount(0);
    await expect(page.locator('#chat-send-btn')).toHaveClass(/queue-editing/);
    await input.fill('Discard these edits');
    await input.press('Escape');
    await expectComposerText(input, 'Unsent composer draft stays intact');
    await expect(oldRow).toBeVisible();
    await oldRow.locator('[data-act="task-edit"]').click();
    await expectComposerText(input, /old pending wording/);
    const edited = 'Updated queued wording.\nKeep this second line.';
    await input.fill(edited);
    app.setModelMode('success');
    app.setModelTextReplies(['Updated draft delivered.']);
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    await expect.poll(async () => (await app.invoke<{ tasks: Array<{ status: string }> }>('groupChat.tasks.list', { cid }))
      .tasks.filter((task) => task.status === 'running').length).toBe(0);
    await expect(oldRow).toBeVisible();
    await expect(oldRow.locator('[data-act="task-cancel"]')).toBeEnabled();
    await expect(page.locator('#chat-queue-edit-delete-btn')).toHaveCount(0);
    expect(app.modelRequests).toHaveLength(before + 1);
    await expectComposerText(input, edited);
    await expect(page.locator('#chat-history')).not.toContainText('old pending wording.');
    await page.locator('#panel-conversation .chat-input-wrapper').screenshot({ path: testInfo.outputPath('queued-message-composer.png') });
    await page.locator('#chat-send-btn').click();
    await expectComposerText(input, 'Unsent composer draft stays intact');
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/queue-editing/);
    await expect.poll(() => app.modelRequests.length, { timeout: 20_000 }).toBe(before + 2);
    const request = JSON.stringify(app.modelRequests.at(-1));
    expect(request).toContain('Updated queued wording.');
    expect(request).toContain('Keep this second line.');
    expect(request).not.toContain('old pending wording.');
    const tasks = await app.invoke<{ tasks: Array<{ task_id: string; instruction: string }> }>('groupChat.tasks.list', { cid });
    expect(tasks.tasks.find((task) => task.task_id === taskId)?.instruction).toBe(edited);
    await expect(page.locator('#chat-history')).toContainText('Updated queued wording.');
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
  });

  for (const separateDraft of [false, true]) {
    test(`keeps queued edit attachments out of the ${separateDraft ? 'independent' : 'empty'} draft after navigation and reload`, async ({ modelOrkas, boardPage }, testInfo) => {
      const app = modelOrkas;
      const page = boardPage;
      const input = page.locator('#chat-input');
      const chips = page.locator('#chat-attachments .chat-attach-label');
      const before = app.modelRequests.length;
      await page.evaluate(async (lang) => { await (window as any).setLang(lang); }, separateDraft ? 'zh' : 'en');
      if (separateDraft) await page.setViewportSize({ width: 1000, height: 720 });
      const attach = async (name: string) => {
        const source = app.createFixtureFile(name, `Source content for ${name}`);
        await app.selectFilesOnNextDialog([source]);
        await page.locator('#chat-attach-btn').click();
        await expect(chips).toContainText([name]);
        await expect(page.locator('#chat-attachments .is-uploading')).toHaveCount(0);
      };
      app.setModelMode('controlled-slow');
      await input.fill('@ContentWriter keep the preceding reply running.');
      await input.press('Enter');
      await expect.poll(() => app.modelRequests.length).toBe(before + 1);
      await attach('queued.txt');
      await input.fill('@ContentWriter original attached queued message.');
      await input.press('Enter');
      const row = page.locator('#chat-task-board-list .chat-queue-item', { hasText: 'original attached queued message.' });
      await expect(row).toBeVisible();
      await expect(chips).toHaveCount(0);
      const cid = await page.locator('#conversation-list .conv-item').first().getAttribute('data-cid');
      expect(cid).toBeTruthy();
      const refreshAttachments = async () => {
        // Await the real navigation refresh boundary; an empty-DOM assertion
        // before this async response could miss attachments returning later.
        await page.evaluate(async (conversationId) => {
          await (window as any)._chatAttachRefreshFromServer(conversationId);
        }, cid);
      };
      await page.locator('#new-chat-btn').click();
      await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
      await refreshAttachments();
      await expect(chips).toHaveCount(0);
      if (separateDraft) {
        await attach('draft.txt');
        await input.fill('Keep my independent draft');
      }
      await row.locator('[data-act="task-edit"]').click();
      await expect(chips).toHaveText(['queued.txt']);
      await input.press('Escape');
      await expectComposerText(input, separateDraft ? 'Keep my independent draft' : '');
      await refreshAttachments();
      await expect(chips).toHaveText(separateDraft ? ['draft.txt'] : []);
      await row.locator('[data-act="task-edit"]').click();
      await expect(chips).toHaveText(['queued.txt']);
      await attach('edit-added.txt');
      await input.fill('Edited attached queued message.');
      await page.locator('#chat-send-btn').click();
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/queue-editing/);
      await expectComposerText(input, separateDraft ? 'Keep my independent draft' : '');
      await refreshAttachments();
      await expect(chips).toHaveText(separateDraft ? ['draft.txt'] : []);
      expect(app.modelRequests).toHaveLength(before + 1);
      await page.locator('#panel-conversation .chat-input-wrapper').screenshot({ path: testInfo.outputPath('restored-attachment-draft.png') });
      await page.reload();
      await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
      await refreshAttachments();
      await expectComposerText(input, separateDraft ? 'Keep my independent draft' : '');
      await expect(chips).toHaveText(separateDraft ? ['draft.txt'] : []);
      app.setModelMode('success');
      app.releaseControlledModelChunk();
      app.finishControlledModelStream();
      const bubble = page.locator('#chat-history .chat-message.user', { hasText: 'Edited attached queued message.' });
      await expect(bubble.locator('.chat-msg-attach .chat-attach-label')).toHaveText(['queued.txt', 'edit-added.txt']);
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
      await refreshAttachments();
      await expect(chips).toHaveText(separateDraft ? ['draft.txt'] : []);
      await page.screenshot({ path: testInfo.outputPath('recovered-queued-user-and-draft.png') });
    });
  }

  test('cancels the editing message from the queue after the preceding reply finishes', async ({ modelOrkas, boardPage }) => {
    const app = modelOrkas;
    const page = boardPage;
    const input = page.locator('#chat-input');
    const before = app.modelRequests.length;
    app.setModelMode('controlled-slow');
    await input.fill('@ContentWriter finish the preceding reply.');
    await input.press('Enter');
    await expect.poll(() => app.modelRequests.length).toBe(before + 1);
    await input.fill('@ContentWriter cancel this queued message.');
    await input.press('Enter');
    const row = page.locator('#chat-task-board-list .chat-queue-item', { hasText: 'cancel this queued message.' });
    await expect(row).toBeVisible();
    const taskId = await row.getAttribute('data-task-id');
    const cid = await page.locator('#conversation-list .conv-item').first().getAttribute('data-cid');
    await input.fill('Keep my separate draft');
    await row.locator('[data-act="task-edit"]').click();
    await expectComposerText(input, /cancel this queued message/);
    await expect(row.locator('[data-act="task-send-now"]')).toHaveCount(0);
    await input.fill('Never send this unsaved revision');
    app.setModelMode('success');
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    await expect.poll(async () => (await app.invoke<{ tasks: Array<{ status: string }> }>('groupChat.tasks.list', { cid }))
      .tasks.filter((task) => task.status === 'running').length).toBe(0);
    await expect(row).toBeVisible();
    expect(app.modelRequests).toHaveLength(before + 1);
    await row.locator('[data-act="task-cancel"]').click();
    await expectComposerText(input, 'Keep my separate draft');
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/queue-editing/);
    await expect(row).toHaveCount(0);
    const tasks = await app.invoke<{ tasks: Array<{ task_id: string; status: string }> }>('groupChat.tasks.list', { cid });
    expect(tasks.tasks.find((task) => task.task_id === taskId)?.status).toBe('cancelled');
    await input.fill('@ContentWriter continue after cancellation.');
    await input.press('Enter');
    await expect.poll(() => app.modelRequests.length).toBe(before + 2);
    const requests = JSON.stringify(app.modelRequests.slice(before));
    expect(requests).not.toContain('cancel this queued message.');
    expect(requests).not.toContain('Never send this unsaved revision');
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  });

  test('retains composer edits across reload and failed save, then cancels without reviving the message', async ({ modelOrkas, boardPage }) => {
    const app = modelOrkas;
    const page = boardPage;
    const before = app.modelRequests.length;
    const input = page.locator('#chat-input');
    app.setModelMode('controlled-slow');
    await input.fill('@ContentWriter keep working on the draft.');
    await input.press('Enter');
    await expect.poll(() => app.modelRequests.length).toBe(before + 1);
    await input.fill('@ContentWriter original queued instruction.');
    await input.press('Enter');
    const row = page.locator('#chat-task-board-list .chat-queue-item', { hasText: 'original queued instruction.' });
    await expect(row).toBeVisible();
    const taskId = await row.getAttribute('data-task-id');
    const cid = await page.locator('#conversation-list .conv-item').first().getAttribute('data-cid');
    await input.fill('Separate composer draft');
    await row.locator('[data-act="task-edit"]').click();
    await expectComposerText(input, /original queued instruction/);
    const draft = 'My unsaved changes\nPreserve this second line.';
    await input.fill(draft);
    await page.reload();
    await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
    await expectComposerText(input, draft);
    await expect(page.locator('#chat-send-btn')).toHaveClass(/queue-editing/);
    expect(await app.invoke('groupChat.tasks.cancel', { cid, task_id: taskId })).toMatchObject({ ok: true });
    await page.locator('#chat-send-btn').click();
    const alert = page.locator('.ui-dialog-overlay.open:visible');
    await expect(alert).toContainText('no longer editable');
    await alert.locator('[data-act="ok"]').click();
    await expectComposerText(input, draft);
    await input.press('Escape');
    await expectComposerText(input, 'Separate composer draft');
    app.setModelMode('success');
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });
    const tasks = await app.invoke<{ tasks: Array<{ task_id: string; status: string }> }>('groupChat.tasks.list', { cid });
    expect(tasks.tasks.find((task) => task.task_id === taskId)?.status).toBe('cancelled');
    expect(app.modelRequests).toHaveLength(before + 1);
    await expect(page.locator('#chat-history')).not.toContainText('My unsaved changes');
  });

  for (const acknowledged of [false, true]) {
    test(`retries the original interrupted turn after relaunch ${acknowledged ? 'with an acknowledged Send now message' : 'before Send now is acknowledged'}`, async ({ modelOrkas: app, boardPage }) => {
      test.setTimeout(140_000);
      const cid = (await boardPage.locator('#conversation-list .conv-item').first().getAttribute('data-cid'))!;
      const before = app.modelRequests.length;
      const original = 'Draft the regional launch announcement.';
      const correction = 'Use orchid as the launch color.';
      const independent = 'Separately check the support desk hours.';
      const input = boardPage.locator('#chat-input');
      app.setModelMode('controlled-slow');
      await input.fill(`@ContentWriter ${original}`);
      await input.press('Enter');
      await expect.poll(() => app.modelRequests.length).toBe(before + 1);
      await input.fill(`@ContentWriter ${correction}`);
      await input.press('Enter');
      const row = boardPage.locator('#chat-task-board-list .chat-queue-item', { hasText: correction });
      const taskId = await row.getAttribute('data-task-id');
      await row.locator('[data-act="task-send-now"]').click();
      await expect(boardPage.locator('#chat-history .chat-message.user', { hasText: correction })).toHaveCount(1);
      type Task = { task_id: string; status: string; message_sent_at?: string; started_at?: string; absorbed_into_turn_id?: string };
      const list = () => app.invoke<{ tasks: Task[] }>('groupChat.tasks.list', { cid });
      const sent = (await list()).tasks.find(task => task.task_id === taskId);
      expect(sent).toMatchObject({ status: 'queued', message_sent_at: expect.any(String) });
      expect(sent?.started_at).toBeUndefined();
      expect(sent?.absorbed_into_turn_id).toBeUndefined();
      if (acknowledged) {
        app.releaseControlledModelChunk();
        app.finishControlledModelStream();
        app.setModelMode('controlled-slow');
        await expect.poll(() => app.modelRequests.length).toBe(before + 2);
        await expect.poll(async () => (await list()).tasks.find(task => task.task_id === taskId)?.absorbed_into_turn_id)
          .toEqual(expect.any(String));
      }

      const page = await app.relaunch();
      await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
      const interrupted = page.locator('#chat-history .chat-message.assistant[data-interrupted="1"]');
      const retry = async (reply: string) => {
        app.setModelTextReplies([reply]);
        await interrupted.hover();
        await interrupted.locator('.bubble-retry-btn').click();
        await expect(page.locator('#chat-history .chat-message.assistant', { hasText: reply })).toBeVisible();
        await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
        const request = app.modelRequests.at(-1);
        // The stub also exposes a normalized messages view of Responses input.
        return JSON.stringify(request?.input ?? request?.messages);
      };
      app.setModelMode('success');
      const resumed = await retry('The launch draft has resumed.');
      app.setModelTextReplies(['The support desk opens at noon.']);
      await page.locator('#chat-input').fill(`@ContentWriter ${independent}`);
      await page.locator('#chat-input').press('Enter');
      await expect(page.locator('#chat-history .chat-message.assistant', { hasText: 'The support desk opens at noon.' })).toBeVisible();
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
      const recovered = await retry('The launch draft has recovered.');
      expect(app.modelRequests).toHaveLength(before + (acknowledged ? 5 : 4));
      expect(resumed).toContain(JSON.stringify('<task-retry mode="resume">').slice(1, -1));
      expect(recovered).toContain(JSON.stringify('<task-retry mode="recover">').slice(1, -1));
      for (const [mode, request] of [['resume', resumed], ['recover', recovered]]) {
        expect(request).toContain(original);
        expect(request.split(correction).length - 1, `${mode} model request`).toBe(1);
        expect(request).not.toContain(independent);
      }
      await expect(page.locator('#chat-history .chat-message.user', { hasText: correction })).toHaveCount(1);
    });
  }

  for (const trigger of ['button', 'Shift+Enter']) {
    test(`sends an already-queued task into its matching active turn using ${trigger}`, async ({ modelOrkas, boardPage }, testInfo) => {
      const app = modelOrkas;
      const page = boardPage;
      const rows = page.locator('#chat-task-board-list .chat-queue-item');
      const before = app.modelRequests.length;

      // Hold the active turn through layout checks and the Send now action.
      app.setModelMode('controlled-slow');
      const input = page.locator('#chat-input');
      await input.fill('@ContentWriter keep working on the long draft.');
      await input.dispatchEvent('input');
      await page.locator('#chat-send-btn').click();
      await expect.poll(() => app.modelRequests.length, { timeout: 15_000 }).toBe(before + 1);
      // The pre-send composer shortcut was removed: ordinary sends queue first,
      // and only the durable queue row may offer the explicit promotion action.
      await expect(page.locator('#chat-steer-btn')).toHaveCount(0);

      // Use the ordinary composer send path so the second message first becomes a
      // durable backend queue task. The row must then restore the explicit
      // Send-now choice instead of forcing cancel + duplicate resend.
      await input.fill('@ContentWriter include the new headline immediately.');
      await input.press('Enter');
      const queuedRow = page.locator('#chat-task-board-list .chat-queue-item', {
        hasText: 'include the new headline immediately',
      });
      await expect(queuedRow).toBeVisible({ timeout: 5_000 });
      // Screenshot regression: an ordinary same-Agent queued row used to show
      // both an assignee dropdown and a "No dependency" dropdown. It now keeps
      // the send-time assignee as text, has no dependency chip, and offers only
      // actions that do not rewrite either fact.
      await expect(queuedRow.locator('xpath=ancestor::section[contains(@class, "chat-queue-agent-group")][1]').locator('.chat-queue-agent-name')).toHaveText('ContentWriter');
      await expect(queuedRow.locator('.chat-queue-dep')).toHaveCount(0);
      await expect(queuedRow.locator('[data-act="task-reassign"]')).toHaveCount(0);
      await expect(queuedRow.locator('[data-act="task-after"]')).toHaveCount(0);
      await expect(queuedRow.locator('[data-act="task-cancel"]')).toBeVisible();
      const sendNow = queuedRow.locator('[data-act="task-send-now"]');
      await expect(sendNow).toBeVisible();
      await expect(sendNow).toHaveAttribute('aria-keyshortcuts', 'Shift+Enter');
      await expect(sendNow).toHaveAccessibleName('Send now');

      if (trigger === 'button') {
        const shortcutStrokesMatchLabel = () => sendNow.evaluate(button => {
          const labelColor = getComputedStyle(button).color;
          const paths = Array.from(button.querySelectorAll('.chat-queue-shortcut svg path'));
          return paths.length === 2 && paths.every(path => getComputedStyle(path).stroke === labelColor);
        });
        await input.hover();
        await expect.poll(shortcutStrokesMatchLabel, { message: 'Shortcut color at rest' }).toBe(true);
        await sendNow.hover();
        await expect.poll(shortcutStrokesMatchLabel, { message: 'Shortcut color on hover' }).toBe(true);
      }

      if (trigger === 'Shift+Enter') {
        await input.fill('@ContentWriter keep the second correction queued.');
        await input.press('Enter');
        const second = rows.filter({ hasText: 'keep the second correction queued' });
        await expect(second).toBeVisible();
        await expect(second.locator('[aria-keyshortcuts]')).toHaveCount(0);
        // Editing keeps the familiar newline, even with another eligible row.
        await queuedRow.locator('[data-act="task-edit"]').click();
        await input.press('End');
        await input.press('Shift+Enter');
        await expectComposerText(input, '@ContentWriter include the new headline immediately.\n');
        await input.press('Escape');
        await input.fill('Unsent draft stays here.');
        const viewport = page.viewportSize();
        const conversationId = await page.evaluate<string>('currentCid');
        for (const lang of ['en', 'fr', 'ar', 'zh']) {
          await page.evaluate(async ({ lang, conversationId }) => {
            await (window as any).setLang(lang);
            (window as any).TaskBoard.render(conversationId);
          }, { lang, conversationId });
          for (const width of lang === 'en' || lang === 'zh' ? [1360, 800] : [800]) {
            await page.setViewportSize({ width, height: 900 });
            await expect(sendNow).toBeVisible();
            await expect.poll(() => queuedRow.evaluate(row => {
              const list = row.closest('.chat-queue-list');
              const shortcut = row.querySelector('.chat-queue-shortcut');
              if (!row.isConnected || !list || !shortcut?.getClientRects().length) return null;
              const visible = list.getBoundingClientRect();
              const hint = shortcut.getBoundingClientRect();
              const range = document.createRange();
              range.selectNode(shortcut.previousSibling!);
              const label = range.getBoundingClientRect();
              const style = getComputedStyle(shortcut);
              const shiftOutline = shortcut.querySelector('.is-shift path')?.getBoundingClientRect();
              const enterOutline = shortcut.querySelector('.is-enter path')?.getBoundingClientRect();
              return {
                actionsFit: Array.from(row.querySelectorAll('button')).every(button => {
                  const rect = button.getBoundingClientRect();
                  return rect.left >= visible.left && rect.right <= visible.right
                    && button.scrollWidth <= button.clientWidth;
                }),
                shortcutIsUnframed: style.borderStyle === 'none' && style.backgroundColor === 'rgba(0, 0, 0, 0)',
                shortcutClearsLabel: Math.max(hint.left - label.right, label.left - hint.right) >= 6,
                shiftIsWide: (shiftOutline?.width ?? 0) >= 10,
                enterIsCompact: !!enterOutline && enterOutline.width >= 8 && enterOutline.height >= 8
                  && enterOutline.width <= enterOutline.height + 1,
              };
            }), { timeout: 3_000, message: `Queue action layout at ${width}px in ${lang}` }).toEqual({
              actionsFit: true,
              shortcutIsUnframed: true,
              shortcutClearsLabel: true,
              shiftIsWide: true,
              enterIsCompact: true,
            });
            await page.locator('#chat-task-board').screenshot({ path: testInfo.outputPath(`send-now-${lang}-${width}.png`) });
          }
        }
        if (viewport) await page.setViewportSize(viewport);
      }

      app.setModelMode('success');
      app.setModelTextReplies(['E2E queued update absorbed into the active turn.']);
      const firstId = await queuedRow.getAttribute('data-task-id');
      if (trigger === 'button') await sendNow.click();
      else await input.press('Shift+Enter');
      const cid = await page.evaluate<string>('currentCid');
      await expect.poll(async () => {
        const result = await app.invoke<{ tasks: Array<{ task_id: string; message_sent_at?: string }> }>('groupChat.tasks.list', { cid });
        return Boolean(result.tasks.find(task => task.task_id === firstId)?.message_sent_at);
      }).toBe(true);
      app.releaseControlledModelChunk();
      app.finishControlledModelStream();
      if (trigger === 'Shift+Enter') await expectComposerText(input, 'Unsent draft stays here.');
      await expect(page.locator('#chat-history')).toContainText(
        'E2E queued update absorbed into the active turn.',
        { timeout: 20_000 },
      );
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 20_000 });

      // The promoted row shares the active turn's result and is not painted as
      // a fake second execution. With no multi-task controls left, the board
      // retracts instead of keeping the original task as a permanent row.
      await expect(page.locator('#chat-task-board')).toBeHidden({ timeout: 10_000 });
      if (trigger === 'Shift+Enter') {
        await input.fill('Ordinary multiline draft');
        await input.press('Shift+Enter');
        await expectComposerText(input, 'Ordinary multiline draft\n');
      }
    });
  }
});

test.describe('single-recipient dispatch', () => {

  test('dispatches the entire request to the sole Agent picked at the end of a draft', async ({ modelOrkas: app }) => {
    const page = app.page!;
    const name = 'RoutingWitness';
    const { agent } = await app.invoke<{ agent: { agent_id: string } }>('agents.create', {
      name, description: 'Checks the markers on printed depot labels.', category: 'general',
    });
    await page.evaluate(async () => (window as any).loadAgents(true));
    await page.locator('#new-chat-btn').click();
    const editor = page.locator('.chat-rich-editor[data-rich-input-id="new-chat-input"]');
    const request = 'Check marker TOR-27 on this label.';
    await editor.fill(request);
    await editor.press('End');
    await page.locator('#new-chat-recipient-chip').click();
    const option = page.locator(`#agent-picker .skill-picker-item[data-kind="agent"][data-id="${agent.agent_id}"]`);
    await option.click();
    await expect(page.locator('#new-chat-recipient-name')).toHaveText(name);
    if (await option.isVisible()) await option.press('Escape');
    await expectComposerText(page.locator('#new-chat-input'), `${request} @${name} `);

    const before = { planner: app.dispatchPlannerRequests.length, executor: app.modelRequests.length };
    app.setDispatchPlanReplies([JSON.stringify({ question: 'Who should check the label?' })]);
    const answer = 'The label check received the requested marker.';
    app.setModelTextReplies([answer]);
    await page.locator('#new-chat-send-btn').click();
    const reply = page.locator('#chat-history .chat-message.assistant').filter({ hasText: answer });
    await expect(reply).toHaveAttribute('data-from-actor', agent.agent_id);
    await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
    expect(app.dispatchPlannerRequests).toHaveLength(before.planner);
    expect(app.modelRequests).toHaveLength(before.executor + 1);
    expect(JSON.stringify(app.modelRequests.at(-1))).toContain(request);
    const cid = await page.evaluate<string>('currentCid');
    const { tasks } = await app.invoke<{ tasks: unknown[] }>('groupChat.tasks.list', { cid });
    expect(tasks).toEqual([expect.objectContaining({ assignee: agent.agent_id, status: 'done' })]);
  });
});
