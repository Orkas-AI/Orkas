import { openSidebarEntry, expect, test } from './fixtures/orkas';



for (const scope of ['global', 'project'] as const) {
  for (const language of ['zh', 'en']) {
  test(`previews ${scope} todo attachments from the card, detail and editor without editing or removing them (${language})`, async ({ orkas }, info) => {
    const page = orkas.page!;
    await page.evaluate(lang => (window as any).setLang(lang), language);
    const project = scope === 'project' ? await orkas.invoke<any>('projects.create', { name: 'Preview project' }) : null;
    const projectId = project?.project.project_id || '';
    const created = await orkas.invoke<any>('projects.tasks.create', { projectId, content: 'Read the attached document' });
    const taskId = created.task.id;
    const empty = await orkas.invoke<any>('projects.tasks.create', { projectId, content: 'No attachments' });
    const upload = (name: string, text: string) => orkas.invoke('projects.tasks.attachments.upload', {
      projectId, taskId, name, dataBase64: Buffer.from(text).toString('base64'),
    });
    await upload('brief.txt', 'Original attachment body');
    if (projectId) {
      await page.evaluate(async (pid) => {
        await (window as any).setView('project', pid);
      }, projectId);
      await page.locator('[data-project-tab="todo"]').click();
    } else await openSidebarEntry(page, '#todos-btn');
    const card = page.locator(`.project-todo-item[data-tid="${taskId}"]:visible`);
    await expect(page.locator(`.project-todo-item[data-tid="${empty.task.id}"] [data-action="todo-attachments"]`)).toHaveCount(0);
    await expect(card.locator('.todo-card-detail')).toHaveCount(0);
    const attachments = card.locator('[data-action="todo-attachments"]');
    await expect(attachments).toHaveText(language === 'zh' ? '附件 1' : 'Attachments 1');
    await expect(attachments.locator('svg')).toHaveCount(1);
    await card.locator('.project-todo-title').click();
    await expect(page.locator('#todo-detail-overlay')).toBeVisible();
    const detail = page.locator('.todo-detail-panel');
    const detailAttachments = detail.locator('.todo-detail-meta [data-action="todo-attachments"]');
    await expect(detailAttachments).toHaveText(language === 'zh' ? '附件 1' : 'Attachments 1');
    await expect(detailAttachments.locator('svg')).toHaveCount(1);
    const detailPreview = await orkas.openPreview(() => detailAttachments.click());
    await expect(detailPreview.locator('.chat-file-viewer-body')).toContainText('Original attachment body');
    await expect(detailPreview.locator('[data-tve-action="edit"]')).toHaveCount(0);
    await detailPreview.close();
    await expect(detail).toHaveAttribute('data-tid', taskId);
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/\bopen\b/);
    // Switching to an empty task removes the entry; returning restores the
    // current task's files rather than retaining another task's attachment state.
    const towardsEmpty = await detail.locator('[data-detail-action="next"]').isEnabled() ? 'next' : 'previous';
    await detail.locator(`[data-detail-action="${towardsEmpty}"]`).click();
    await expect(detail).toHaveAttribute('data-tid', empty.task.id);
    await expect(detail.locator('[data-action="todo-attachments"]')).toHaveCount(0);
    await detail.locator(`[data-detail-action="${towardsEmpty === 'next' ? 'previous' : 'next'}"]`).click();
    await expect(detail).toHaveAttribute('data-tid', taskId);
    await expect(detailAttachments).toHaveText(language === 'zh' ? '附件 1' : 'Attachments 1');
    await page.locator('[data-detail-action="close"]').click();
    const preview = await orkas.openPreview(() => card.locator('[data-action="todo-attachments"]').click());
    await expect(preview.locator('.chat-file-viewer-body')).toContainText('Original attachment body');
    await expect(preview.locator('[data-tve-action="edit"]')).toHaveCount(0);
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/\bopen\b/);
    await expect(page.locator('#todo-detail-overlay')).toHaveCount(0);
    await preview.close();

    // Multiple files require a choice; selecting one previews its actual bytes.
    await upload('城市.CSV', '\ufeff城市,数量\r\n"北京,朝阳",2\r\n');
    await page.evaluate(async (pid) => {
      if (pid) await (window as any)._loadProjectTodos(pid);
      else await (window as any)._refreshGlobalTodos('');
    }, projectId);
    await expect(attachments).toHaveText(language === 'zh' ? '附件 2' : 'Attachments 2');
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 640 }]) {
      await page.setViewportSize(size);
      // Window resizing can coincide with a background board refresh. The
      // actionability check re-resolves a replaced card without opening it.
      await attachments.click({ trial: true });
      expect(await attachments.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: info.outputPath(`todo-card-attachments-${language}-${size.width}.png`) });
    }
    await card.locator('[data-action="todo-attachments"]').click();
    await expect(page.locator('#todo-detail-overlay')).toHaveCount(0);
    const chosen = await orkas.openPreview(() => page.locator('.context-menu-item', { hasText: '城市.CSV' }).click());
    const csvView = chosen.locator('.chat-file-viewer-body');
    await expect(csvView.getByRole('cell', { name: '北京,朝阳', exact: true })).toBeVisible();
    await expect(csvView.getByRole('cell', { name: '2', exact: true }).last()).toBeVisible();
    await expect(chosen.locator('[data-tve-action="edit"]')).toHaveCount(0);
    await chosen.close();

    await card.locator('.project-todo-title').click();
    await expect(detailAttachments).toHaveText(language === 'zh' ? '附件 2' : 'Attachments 2');
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 640 }]) {
      await page.setViewportSize(size);
      await expect(detailAttachments).toBeInViewport();
      expect(await detailAttachments.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: info.outputPath(`todo-detail-attachments-${language}-${size.width}.png`) });
    }
    await detailAttachments.press('Enter');
    await expect(page.locator('.context-menu-item')).toHaveText(['brief.txt', '城市.CSV']);
    const detailChosen = await orkas.openPreview(() => page.locator('.context-menu-item', { hasText: '城市.CSV' }).click());
    await expect(detailChosen.getByRole('cell', { name: '北京,朝阳', exact: true })).toBeVisible();
    await detailChosen.close();
    await expect(detail).toHaveAttribute('data-tid', taskId);
    const afterPreview = await orkas.invoke<any>('projects.tasks.list', { projectId });
    const unchanged = afterPreview.tasks.find((task: any) => task.id === taskId);
    expect(unchanged.status).toBe('todo');
    expect(unchanged.origin_cid).toBeFalsy();
    await page.locator('[data-detail-action="close"]').click();

    await card.hover();
    await card.locator('[data-action="todo-menu"]').click();
    await page.locator('.context-menu-item', { hasText: language === 'zh' ? '编辑' : 'Edit' }).click();
    const chip = page.locator('#project-todo-attachments .chat-attach-chip[data-name="brief.txt"]');
    const editorPreview = await orkas.openPreview(() => scope === 'project' ? chip.press('Enter') : chip.click());
    await expect(editorPreview.locator('.chat-file-viewer-body')).toContainText('Original attachment body');
    await editorPreview.close();
    await expect(page.locator('#project-todo-input')).toHaveValue('Read the attached document');
    await page.screenshot({ path: info.outputPath('todo-attachment-editor.png') });
    await chip.locator('.chat-attach-remove').click();
    await expect(chip).toHaveCount(0);
    await page.locator('#project-todo-cancel').click();
    const saved = await orkas.invoke<any>('projects.tasks.list', { projectId });
    expect(saved.tasks.find((task: any) => task.id === taskId).attachments).toEqual(['brief.txt', '城市.CSV']);
  });
  }
}
