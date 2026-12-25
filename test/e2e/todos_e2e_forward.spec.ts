import { expect, test } from './fixtures/orkas';

// Board "…" → Forward to task → choose a task → the same card waits in that
// task's composer and is sent with the user's words (requester, 2026-12-10).
for (const language of ['zh', 'en'] as const) {
  test(`forwards a board to-do into a chosen task as the same card and shows its creation day (${language})`, async ({ modelOrkas: app }, info) => {
    test.setTimeout(240_000);
    const zh = language === 'zh';
    let page = app.page!;
    await page.evaluate(lang => (window as any).setLang(lang), language);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { project } = await app.invoke<any>('projects.create', { name: zh ? '发布检查' : 'Release checks' });
    const title = zh
      ? '核对 <发布> & 部署说明，确认安装包签名和更新日志都已经准备好，然后通知全体成员开始验收'
      : 'Review <release> & deployment notes and confirm the signed installers and changelog are ready before everyone starts acceptance';
    const content = `${title}\n- ${zh ? '检查' : 'Check'} **signing**\n- ${zh ? '更新' : 'Update'} \`CHANGELOG\``;
    const { task } = await app.invoke<any>('projects.tasks.create', { projectId: project.project_id, content, due_at: '2026-12-20' });
    const targetTitle = zh ? '上线评审' : 'Launch review';
    const target = await app.invoke<any>('conversations.create', { title: targetTitle, projectId: project.project_id });
    const other = await app.invoke<any>('conversations.create', { title: zh ? '无关任务' : 'Unrelated task' });
    const cid = target.conversation.conversation_id;
    const created = await page.evaluate(value => (window as any)._todoCardDateLabel(value), task.created_at);
    expect(created).not.toBe('');
    const createdText = zh ? `${created} 创建` : `Created ${created}`;

    const openBoard = async () => {
      await page.evaluate(id => (window as any).setView('project', id), project.project_id);
      await page.locator('[data-project-tab="todo"]').click();
      return page.locator(`#project-todo-list .project-todo-item[data-tid="${task.id}"]`);
    };
    let card = await openBoard();
    // The creation day closes the assignment row, after the local Agent assignment.
    const createdLabel = card.locator('.todo-card-meta .todo-card-created');
    await expect(createdLabel).toHaveText(createdText);
    const assignment = await card.locator('.todo-card-meta .project-todo-assign').boundingBox();
    const day = await createdLabel.boundingBox();
    const box = await card.boundingBox();
    expect(day!.x).toBeGreaterThan(assignment!.x + assignment!.width);
    expect(Math.abs((day!.y + day!.height / 2) - (assignment!.y + assignment!.height / 2))).toBeLessThan(4);
    expect(day!.x + day!.width).toBeLessThanOrEqual(box!.x + box!.width);
    await card.screenshot({ path: info.outputPath(`todo-card-created-${language}.png`) });

    await card.hover();
    await card.locator('[data-action="todo-menu"]').click();
    const forward = page.getByRole('menuitem', { name: zh ? '转发到任务对话' : 'Forward to task', exact: true });
    await expect(forward).toBeVisible();
    await page.locator('.context-menu').screenshot({ path: info.outputPath(`todo-menu-forward-${language}.png`) });
    await forward.click();
    const picker = page.getByRole('dialog', { name: zh ? '转发待办到' : 'Forward to-do to' });
    await expect(picker).toBeVisible();
    // The board is not a task, so no row is marked as the current one.
    await expect(picker.locator('.chat-reference-current-task')).toHaveCount(0);
    await picker.screenshot({ path: info.outputPath(`todo-forward-picker-${language}.png`) });
    await picker.locator('.chat-reference-target-search').fill(zh ? '上线' : 'Launch');
    await expect(picker.locator('[data-target-cid]')).toHaveCount(1);
    await picker.locator(`[data-target-cid="${cid}"]`).click();
    await expect(picker).toHaveCount(0);
    await expect(page.locator('#chat-header-title')).toHaveText(targetTitle);

    // Waiting in the composer, not sent.
    const staged = page.locator('#chat-quote-preview .chat-quote-item.is-todo .chat-todo-card');
    await expect(staged).toHaveCount(1);
    await expect(staged.locator('.project-todo-title')).toHaveText(title);
    await expect(staged.locator('.todo-card-created')).toHaveText(createdText);
    expect(app.modelRequests).toHaveLength(0);
    await page.locator('#chat-quote-preview').screenshot({ path: info.outputPath(`todo-forward-composer-${language}.png`) });

    // Forwarding the same to-do again keeps one card.
    card = await openBoard();
    await card.hover();
    await card.locator('[data-action="todo-menu"]').click();
    await page.getByRole('menuitem', { name: zh ? '转发到任务对话' : 'Forward to task', exact: true }).click();
    await page.getByRole('dialog').locator(`[data-target-cid="${cid}"]`).click();
    await expect(page.locator('#chat-header-title')).toHaveText(targetTitle);
    await expect(staged).toHaveCount(1);
    // A to-do survives navigation as part of the task's draft.
    expect((await page.evaluate(id => (window as any)._readDraftData(id), cid)).references)
      .toEqual([expect.objectContaining({ kind: 'todo', todo: expect.objectContaining({ task_id: task.id }) })]);

    const ask = zh ? '请今天处理完这条' : 'Please finish this today';
    await page.locator('#chat-input').fill(ask);
    await page.locator('#chat-input').press('Enter');
    const sent = page.locator('#chat-history .chat-message.user').filter({ hasText: ask });
    const sentCard = sent.locator('.chat-todo-card');
    await expect(sentCard).toHaveCount(1);
    await expect(sentCard.locator('.project-todo-title')).toHaveText(title);
    await expect(sentCard.locator('.todo-card-created')).toHaveText(createdText);
    await expect(page.locator('#chat-quote-preview .chat-quote-item')).toHaveCount(0);
    // The model reads the to-do the host re-read, quoted before the request.
    await expect.poll(() => app.modelRequests.length).toBeGreaterThan(0);
    const prompt = JSON.stringify(app.modelRequests.at(-1));
    expect(prompt).toContain('<referenced-todos>');
    expect(prompt).toContain(task.id);
    expect(prompt.indexOf('<referenced-todos>')).toBeLessThan(prompt.lastIndexOf(ask));
    await sent.screenshot({ path: info.outputPath(`todo-forward-message-${language}.png`) });

    // Saved on the message: a relaunch renders the same card from history.
    page = await app.relaunch();
    await page.evaluate(async id => { const w = window as any; await w.loadConversations(); w.setView('conversation', id); }, cid);
    const restored = page.locator('#chat-history .chat-message.user .chat-todo-card');
    await expect(restored).toHaveCount(1);
    await expect(restored.locator('.project-todo-title')).toHaveText(title);

    await page.setViewportSize({ width: 900, height: 700 });
    const narrowBox = await restored.boundingBox();
    const bubbleBox = await page.locator('#chat-history .chat-message.user .chat-bubble').first().boundingBox();
    expect(narrowBox!.x + narrowBox!.width).toBeLessThanOrEqual(bubbleBox!.x + bubbleBox!.width + 1);
    await page.locator('#chat-history .chat-message.user').first()
      .screenshot({ path: info.outputPath(`todo-forward-message-narrow-${language}.png`) });

    // A quoted message carries the original card as data, without forwarding a live task again.
    const row = page.locator('#chat-history .chat-message.user').first();
    await row.hover();
    await row.locator('.bubble-select-btn').click();
    await page.locator('[data-selection-reference]').click();
    await page.locator('.chat-reference-target-modal [data-target-cid="' + other.conversation.conversation_id + '"]').click();
    await expect(page.locator('#chat-quote-preview .chat-quote-body')).toContainText(title);
    const question = zh ? '引用的待办哪天截止？' : 'When is the quoted task due?';
    await page.locator('#chat-input').fill(question);
    await page.locator('#chat-input').press('Enter');
    await expect.poll(() => JSON.stringify(app.modelRequests.at(-1))).toContain(question);
    const quoted = JSON.stringify(app.modelRequests.at(-1));
    expect(quoted).toContain('2026-12-20');
    expect(quoted).toContain('CHANGELOG');
    expect(quoted).not.toContain('<referenced-todos>');
    await page.evaluate(id => (window as any).setView('conversation', id), cid);

    // The title opens the live to-do on its board.
    await restored.locator('.project-todo-title').click();
    await expect(page.locator(`#todos-content .project-todo-item[data-tid="${task.id}"]`)).toBeVisible();
    const narrowCard = page.locator(`#todos-content .project-todo-item[data-tid="${task.id}"]`);
    await expect(narrowCard.locator('.todo-card-created')).toHaveText(createdText);
    await narrowCard.screenshot({ path: info.outputPath(`todo-card-created-narrow-${language}.png`) });
  });
}
