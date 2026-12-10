import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures/orkas';


test('Process now sends the missing attachment fact to the model without waiting', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const title = 'Compare the construction bids';
  const name = 'revised-bid.txt';
  const { project: { project_id: projectId } } = await app.invoke<{ project: { project_id: string } }>(
    'projects.create', { name: 'Construction bids' },
  );
  const { task: { id: taskId } } = await app.invoke<{ task: { id: string } }>('projects.tasks.create', {
    projectId, content: title,
  });
  expect(await app.invoke('projects.tasks.attachments.upload', {
    projectId, taskId, name, dataBase64: Buffer.from('A revised bid').toString('base64'),
  })).toMatchObject({ ok: true });
  const local = await app.invoke<{ ok: boolean; path: string }>('projects.tasks.attachments.absPath', {
    projectId, taskId, name,
  });
  expect(local.ok).toBe(true);
  unlinkSync(local.path);

  let modelInput = '';
  app.setModelRequestScript(request => {
    const input = JSON.stringify(request.messages);
    if (!input.includes(title)) return undefined;
    modelInput = input;
    return { text: 'I can start the comparison.' };
  });
  await page.evaluate(async pid => {
    const host = window as any;
    await host.setLang('en');
    await host.loadProjects(true);
    await host.setView('project', pid);
  }, projectId);
  await page.locator('[data-project-tab="todo"]').click();
  const card = page.locator(`.project-todo-item[data-tid="${taskId}"]`);
  await card.hover();
  await card.locator('[data-action="todo-menu"]').click();
  await page.locator('.context-menu .context-menu-item', { hasText: 'Process now' }).click();
  await expect(page.locator('#chat-history .chat-message.assistant').last()).toContainText('I can start the comparison.');
  expect(modelInput).toContain(name);
  await expect(page.locator('#chat-history .chat-message.user').last()).toContainText(title);
  await expect(page.locator('#chat-history .chat-message.user').last()).not.toContainText(name);
});

// Requester decision 2026-11-30: dependencies are set in conversation, shown on
// the card, and Process now stays greyed out until they are done.
test('shows what a to-do waits for and keeps Process now greyed out until its dependencies are done', async ({ modelOrkas: orkas }, testInfo) => {
  const page = orkas.page!;
  const created = await orkas.invoke<any>('projects.create', { name: 'Lighting plan pipeline' });
  const pid = created.project.project_id;
  const make = async (content: string, extra: Record<string, unknown> = {}) =>
    (await orkas.invoke<any>('projects.tasks.create', { projectId: pid, content, ...extra })).task;
  const tests = await make('Run the lighting-plan tests for every floor and record the failing symbols');
  const collect = await make('Collect the floor drawings', { status: 'done' });
  const review = await make('Approve the stage', { depends_on: [tests.id, collect.id] });

  const openBoard = async () => {
    await page.evaluate(async id => (window as any).setView('project', id), pid);
    await page.locator('[data-project-tab="todo"]').click();
  };
  const card = () => page.locator(`.project-todo-item[data-tid="${review.id}"]`);
  const waiting = () => card().locator('.project-todo-waiting');
  const processNow = async (label: string) => {
    // The row menu appears on hover, like the other row actions.
    await card().hover();
    await card().locator('[data-action="todo-menu"]').click();
    const item = page.locator('.context-menu .context-menu-item', { hasText: label });
    await expect(item).toBeVisible();
    return item;
  };

  for (const [width, height, lang, label, prefix] of [
    [1440, 900, 'zh', '立即处理', '等待：'],
    [1024, 720, 'en', 'Process now', 'Waiting on: '],
    [1024, 720, 'ar', 'معالجة الآن', 'بانتظار: '],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(value => (window as any).setLang(value), lang);
    await openBoard();
    // Only the open dependency is named; the done one is not, and a long first
    // line is shortened rather than widening the row.
    await expect(waiting()).toHaveText(`${prefix}Run the lighting-plan te…`);
    const row = await card().boundingBox();
    const chip = await waiting().boundingBox();
    expect(row && chip).toBeTruthy();
    expect(chip!.x).toBeGreaterThanOrEqual(row!.x);
    expect(chip!.x + chip!.width).toBeLessThanOrEqual(row!.x + row!.width + 0.5);
    const item = await processNow(label);
    await expect(item).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath(`todo-waiting-${lang}-${width}.png`) });
    await page.keyboard.press('Escape');
    await expect(page.locator('.context-menu')).toHaveCount(0);
  }

  // The main process refuses too, so another entry or a stale list cannot start it.
  expect(await orkas.invoke('projects.tasks.run', { projectId: pid, taskId: review.id }))
    .toMatchObject({ ok: false, error: 'dependencies_open' });

  // Even when the list temporarily omits the unfinished prerequisite, the
  // real host must still refuse the stale or newly enabled Process now action.
  const dependencyFile = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'projects', pid, 'tasks', `${tests.id}.json`);
  const original = readFileSync(dependencyFile);
  writeFileSync(dependencyFile, '{"content":"interrupted');
  try {
    expect(await orkas.invoke('projects.tasks.run', { projectId: pid, taskId: review.id }))
      .toMatchObject({ ok: false, error: 'dependencies_open' });
    expect(await orkas.invoke('projects.tasks.list', { projectId: pid })).toMatchObject({
      tasks: expect.arrayContaining([expect.objectContaining({ id: review.id, status: 'todo' })]),
    });
    expect(readFileSync(dependencyFile, 'utf8')).toBe('{"content":"interrupted');
  } finally { writeFileSync(dependencyFile, original); }

  await orkas.invoke('projects.tasks.update', { projectId: pid, taskId: tests.id, status: 'done' });
  await page.evaluate(() => (window as any).setLang('zh'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await openBoard();
  await expect(waiting()).toHaveCount(0);
  await expect(await processNow('立即处理')).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('todo-dependencies-done-zh-1440.png') });
  await page.keyboard.press('Escape');
});

test('keeps a linked to-do in place on an unreadable original index, then resumes its original conversation', async ({ modelOrkas: app }, info) => {
  const page = app.page!;
  const title = 'Continue the lighting plan';
  const { project: { project_id: pid } } = await app.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Lighting plan' });
  const { task } = await app.invoke<{ task: { id: string } }>('projects.tasks.create', { projectId: pid, content: title });
  app.setModelTextReplies(['The original plan is ready.']);
  const started = await app.invoke<{ ok: boolean; cid: string }>('projects.tasks.run', { projectId: pid, taskId: task.id });
  expect(started.ok).toBe(true);
  const history = () => app.invoke<{ history: Array<{ from: string; text: string }> }>('conversations.history', { cid: started.cid, limit: 20 });
  await expect.poll(async () => (await history()).history.some(row => row.text.includes('The original plan is ready.'))).toBe(true);
  await expect.poll(async () => (await app.invoke<{ processing: boolean }>('groupChat.runtimeStatus', { cid: started.cid })).processing).toBe(false);
  const requestsBefore = app.modelRequests.length;
  const readTodo = async () => (await app.invoke<{ tasks: Array<{ id: string; origin_cid?: string; status: string }> }>('projects.tasks.list', { projectId: pid })).tasks.find(row => row.id === task.id);
  expect(await readTodo()).toMatchObject({ status: 'progress', origin_cid: started.cid });
  await page.evaluate(async id => {
    const host = window as any;
    await host.loadProjects(true);
    await host.setView('project', id);
  }, pid);
  await page.locator('[data-project-tab="todo"]').click();
  const card = page.locator(`.project-todo-item[data-tid="${task.id}"]`);
  await expect(card).toBeVisible();

  const index = path.join(app.workspaceRoot, 'account-e2e', 'cloud', 'projects', pid, 'chats', '_index.json');
  const original = readFileSync(index);
  const interrupted = '{"items":';
  try {
    writeFileSync(index, interrupted);
    for (const [lang, width, height, label, message] of [
      ['zh', 1440, 900, '立即处理', '暂时无法读取原会话，请稍后重试。'],
      ['en', 1024, 720, 'Process now', 'Couldn’t load the original conversation. Please try again later.'],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(value => (window as any).setLang(value), lang);
      await card.hover();
      await card.locator('[data-action="todo-menu"]').click();
      await page.locator('.context-menu-item', { hasText: label }).click();
      const toast = page.locator('.ui-toast.is-warning', { hasText: message });
      await expect(toast).toBeVisible();
      await expect(page.locator('#panel-project')).toHaveClass(/\bactive\b/);
      await expect(page.locator('.ui-dialog-overlay.open')).toHaveCount(0);
      expect(await readTodo()).toMatchObject({ status: 'progress', origin_cid: started.cid });
      expect(app.modelRequests).toHaveLength(requestsBefore);
      expect(readFileSync(index, 'utf8')).toBe(interrupted);
      await page.screenshot({ path: info.outputPath(`origin-unavailable-${lang}.png`) });
      await toast.click();
    }
  } finally { writeFileSync(index, original); }
  app.setModelTextReplies(['The original plan has been updated.']);
  await card.hover();
  await card.locator('[data-action="todo-menu"]').click();
  await page.locator('.context-menu-item', { hasText: 'Process now' }).click();
  await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#chat-history')).toContainText('The original plan has been updated.');
  expect(await readTodo()).toMatchObject({ origin_cid: started.cid });
  const rows = (await history()).history;
  expect(rows.filter(row => row.from === 'user')).toHaveLength(2);
  expect(rows.some(row => row.text.includes('The original plan is ready.'))).toBe(true);
});
