import { expect, OrkasTestApp, test } from './fixtures/orkas';

test('shows one short hint for sidebar overflow buttons and still opens their menus', async ({}, info) => {
  const app = new OrkasTestApp(info, { seedLanguage: 'en' });
  try {
    await app.launch();
    const page = app.page!;
    const hint = page.locator('.action-tooltip').filter({ visible: true });
    await page.setViewportSize({ width: 1100, height: 740 });

    const { project } = await app.invoke<{ project: { project_id: string } }>(
      'projects.create', { name: 'Launch preparation project' },
    );
    const title = 'Review the launch checklist and confirm the remaining items';
    const { conversation } = await app.invoke<{ conversation: { conversation_id: string } }>('conversations.create', { title });
    await page.evaluate(async () => {
      const renderer = window as any;
      await renderer.loadProjects(true);
      await renderer.loadUnprojectedConversations({ reset: true });
    });
    const projectRow = page.locator(`#projects-list .project-row[data-pid="${project.project_id}"]`);
    const projectMore = projectRow.locator('[data-project-menu]');
    await projectRow.hover();
    await projectRow.evaluate(row => row.setAttribute('title', 'Launch preparation project'));
    await projectMore.hover();
    await expect(projectMore).toHaveAttribute('title', '');
    await expect(projectRow).toHaveAttribute('title', 'Launch preparation project');
    await expect(projectMore).toHaveAccessibleName('More');
    await expect(hint).toHaveText('More');
    await page.screenshot({ path: info.outputPath('sidebar-project-more-en.png') });
    await projectMore.click();
    await expect(page.locator('#project-row-menu').getByText('Rename', { exact: true })).toBeVisible();
    await expect(hint).toBeHidden();

    await page.setViewportSize({ width: 960, height: 640 });
    await page.evaluate(() => (window as any).setLang('zh'));
    const taskRow = page.locator(`#conversation-list .conv-item[data-cid="${conversation.conversation_id}"]`);
    await taskRow.click();
    await expect(taskRow).toHaveClass(/\bactive\b/);
    const taskMore = taskRow.getByRole('button', { name: '更多', exact: true });
    await taskMore.hover();
    await expect(hint).toHaveText('更多');
    await taskMore.evaluate(button => button.setAttribute('title', '更多操作'));
    await expect(taskMore).toHaveAttribute('title', '');
    await expect(taskRow.locator('.conv-item-title')).toHaveAttribute('title', title);
    await page.screenshot({ path: info.outputPath('sidebar-task-more-zh.png') });
    await taskMore.click();
    await expect(page.getByRole('menu').getByRole('menuitem', { name: '重命名', exact: true })).toBeVisible();
    await expect(hint).toBeHidden();
  } finally {
    await app.dispose();
  }
});

test('explains icon actions on hover and keyboard focus in the current language', async ({}, info) => {
  const app = new OrkasTestApp(info, { seedLanguage: 'en' });
  try {
    await app.launch();
    const page = app.page!;
    await page.setViewportSize({ width: 1100, height: 740 });
    const addProject = page.locator('#projects-add-btn');
    const hint = page.locator('.action-tooltip').filter({ visible: true });

    await addProject.hover();
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText('New project');
    await page.screenshot({ path: info.outputPath('icon-hint-en.png') });

    await page.locator('#sidebar-search-btn').hover();
    await expect(hint).toBeHidden();
    await page.locator('#projects-section-toggle').focus();
    await page.keyboard.press('Tab');
    await expect(addProject).toBeFocused();
    await expect(hint).toHaveText('New project');
    await expect(hint).toBeVisible();

    await page.evaluate(() => (window as any).setLang('zh'));
    await expect(hint).toHaveText('新建项目');
    await page.keyboard.press('Escape');
    await expect(hint).toBeHidden();
    await expect(addProject).toBeFocused();

    await page.setViewportSize({ width: 880, height: 680 });
    await page.locator('#auto-btn').click();
    await page.locator('#auto-add-btn').click();
    await page.locator('#auto-freq-select .ai-select-trigger').click();
    await page.locator('#auto-freq-select-listbox [data-value="one_time"]').click();
    const datePicker = page.locator('button[aria-controls="auto-date-picker-popover"]');
    await datePicker.hover();
    await expect(hint).toHaveText('选择日期');
    await datePicker.click();
    const nextMonth = page.locator('#auto-date-picker-popover [data-action="next"]');
    await nextMonth.hover();
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText('下个月');
    const bounds = (await hint.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(880);
    await page.screenshot({ path: info.outputPath('icon-hint-narrow-zh.png') });

    // Month navigation redraws the trigger while the pointer is still there.
    const period = page.locator('#auto-date-picker-popover .auto-date-picker-heading');
    const previousPeriod = await period.textContent();
    await nextMonth.click();
    await expect(period).not.toHaveText(previousPeriod!);
    await page.keyboard.press('Escape');
    await expect(nextMonth).toBeHidden();
    await expect(hint).toBeHidden();
    await page.locator('#auto-dialog-cancel-btn').click();
  } finally {
    await app.dispose();
  }
});

test('uses the same action hint in a separate file preview window', async ({}, info) => {
  const app = new OrkasTestApp(info, { seedLanguage: 'en' });
  try {
    await app.launch();
    const { conversation } = await app.invoke<{ conversation: { conversation_id: string } }>(
      'conversations.create', { title: 'Preview action hints' },
    );
    const cid = conversation.conversation_id;
    const name = 'preview.txt';
    const data = Buffer.from('A text file for the preview toolbar.').toString('base64');
    const upload = await app.invoke<{ ok: boolean; info: { name: string } }>(
      'conversations.attachments.upload', { cid, name, data },
    );
    expect(upload.ok).toBe(true);
    const file = await app.invoke<{ path: string }>('attachments.absPath', { cid, name: upload.info.name });
    const preview = await app.openPreview(() => app.page!.evaluate(
      ({ path, name, cid }) => (window as any).openChatFileViewer(path, name, { cid }),
      { path: file.path, name, cid },
    ));
    const reveal = preview.locator('.chat-file-viewer-reveal');
    await reveal.hover();
    const hint = preview.locator('.action-tooltip').filter({ visible: true });
    await expect(hint).toHaveText('Open in folder');
    await preview.screenshot({ path: info.outputPath('preview-icon-hint-en.png') });
    await preview.locator('.chat-file-viewer-body').hover();
    await expect(hint).toBeHidden();
    await app.closePreview(preview);
  } finally {
    await app.dispose();
  }
});
