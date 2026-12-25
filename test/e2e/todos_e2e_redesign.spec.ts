import { openSidebarEntry, expect, test } from './fixtures/orkas';
import path from 'node:path';

// Use isolated native storage and the real renderer/IPC; no model execution.

for (const language of ['zh', 'en']) {
  test(`organizes dated work and preserves creation, editing and moves in the redesigned board (${language})`, async ({ orkas }, testInfo) => {
    test.setTimeout(120_000);
    const page = orkas.page!;

    await page.evaluate(lang => (window as any).setLang(lang), language);
    await page.setViewportSize({ width: language === 'zh' ? 1440 : 1024, height: language === 'zh' ? 900 : 640 });
    const { project } = await orkas.invoke<any>('projects.create', { name: 'Design verification' });
    const { task } = await orkas.invoke<any>('projects.tasks.create', {
      projectId: project.project_id, content: 'Review the release checklist and retain all details\n' + 'Long task content '.repeat(25),
      status: 'todo', due_at: '2020-01-02',
    });
    await orkas.invoke('projects.tasks.create', {
      projectId: project.project_id, status: 'progress', owner_agent_id: 'commander',
      content: language === 'zh' ? '整理本周工作资料，核对待办与交付文件' : 'Organize the weekly work and check delivered files',
      due_at: await page.evaluate(() => {
        const date = new Date();
        return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
      }),
    });
    const { task: reviewed } = await orkas.invoke<any>('projects.tasks.create', {
      projectId: project.project_id, status: 'review',
      content: language === 'zh' ? '确认新版内容与展示效果' : 'Confirm the updated content and presentation',
    });
    await orkas.electronApp!.evaluate(async (_electron, input) => {
      const req = (process as any).mainModule.require.bind((process as any).mainModule);
      const uid = req(input.main + '/features/users.ts').getActiveUserId();
      await req(input.main + '/features/project_tasks.ts').updateTask(uid, input.pid, input.tid,
        { note: 'Completed the review. Ready for confirmation.', note_kind: 'result' });
    }, { main: path.resolve(__dirname, '../../src/main'), pid: project.project_id, tid: reviewed.id });
    await orkas.invoke('projects.tasks.create', { content: 'Global work stays separate' });
    await openSidebarEntry(page, '#todos-btn');
    await page.locator('.todo-scope-chip').filter({ hasText: 'Design verification' }).click();
    const host = page.locator('#todos-content');
    const card = host.locator(`[data-tid="${task.id}"]`);
    const top = card.locator('.todo-card-top');
    await expect(top.locator('.project-todo-due.is-overdue')).toBeVisible();
    await expect(card.locator('.todo-card-meta .project-todo-assign')).toBeVisible();
    await expect(card.locator('.todo-card-actions [data-action="todo-run"]')).toBeVisible();
    const statusControl = card.locator('[data-action="todo-status"]');
    await expect(top.locator('[data-action="todo-status"]')).toHaveText(language === 'zh' ? '状态' : 'Status');
    const placement = await card.evaluate(element => {
      const status = element.querySelector('[data-action="todo-status"]')!.getBoundingClientRect();
      const title = element.querySelector('.project-todo-title')!.getBoundingClientRect();
      const menu = element.querySelector('[data-action="todo-menu"]')!.getBoundingClientRect();
      return { aboveTitle: status.bottom <= title.top, beforeMenu: status.right <= menu.left };
    });
    expect(placement).toEqual({ aboveTitle: true, beforeMenu: true });
    await statusControl.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: language === 'zh' ? '待确认' : 'Awaiting confirmation', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: language === 'zh' ? '待确认' : 'Awaiting confirmation', exact: true })).not.toBeVisible();
    await card.locator('.project-todo-title').click();
    const detail = page.locator('#todo-detail-overlay');
    await expect(detail).toBeVisible();
    await detail.locator('[data-action="todo-status"]').click();
    await page.getByRole('menuitem', { name: language === 'zh' ? '待确认' : 'Awaiting confirmation', exact: true }).click();
    await expect(host.locator('.todo-column.is-review').locator(`[data-tid="${task.id}"]`)).toBeVisible();
    await expect(detail).toBeVisible();
    await detail.locator('[data-detail-action="close"]').click();
    expect((await orkas.invoke<any>('projects.tasks.list', { projectId: project.project_id })).tasks.find((t: any) => t.id === task.id).status).toBe('review');
    await host.locator('.todo-column.is-todo .todo-lane-add').click();
    await expect(page.locator('#todo-editor-modal')).toHaveClass(/open/);
    await page.locator('#project-todo-input').fill('Created from the lane');
    await page.locator('#project-todo-save').click();
    await expect(host.locator('.project-todo-title').filter({ hasText: 'Created from the lane' })).toBeVisible();
    const created = host.locator('.project-todo-item').filter({ hasText: 'Created from the lane' });
    await created.locator('[data-action="todo-menu"]').click();
    await page.getByRole('menuitem', { name: language === 'zh' ? '编辑' : 'Edit', exact: true }).click();
    await page.locator('#project-todo-input').fill('Edited and saved');
    await page.locator('#project-todo-save').click();
    await expect(host.locator('.project-todo-title').filter({ hasText: 'Edited and saved' })).toBeVisible();
    await page.locator('[data-todo-group="status"]').click();
    await expect(host.locator('.todo-card-project').filter({ hasText: 'Design verification' }).first()).toBeVisible();
    await page.locator('[data-todo-group="project"]').click();
    await page.locator('.todo-scope-chip').filter({ hasText: 'Design verification' }).click();
    await page.locator('#todos-cleanup-btn').click();
    await expect(page.locator('#cleanup-overlay')).toHaveClass(/open/);
    await page.locator('#cleanup-cancel').click();
    const resultCard = host.locator(`[data-tid="${reviewed.id}"]`);
    await resultCard.locator('.project-todo-title').click();
    await expect(detail.locator('.todo-detail-record')).toContainText('Completed the review. Ready for confirmation.');
    await detail.locator('[data-detail-action="close"]').click();
    const geometry = await page.evaluate(() => {
      const title = document.querySelector('#panel-todos .project-detail-header')!.getBoundingClientRect();
      return { viewport: innerWidth, width: document.documentElement.scrollWidth, header: title.width };
    });
    expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
    expect(geometry.header).toBeGreaterThan(500);
    const heads = await host.locator('.todo-column .todo-column-head').evaluateAll(elements =>
      elements.map(element => element.getBoundingClientRect().top));
    expect(heads.every((top, index) => index === 0 || top > heads[index - 1])).toBe(true);
    expect(await host.locator('.todo-board').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`todo-redesign-${language}.png`) });
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 640 }]) {
      await page.setViewportSize(size);
      await expect.poll(() => host.locator('.todo-card-top').evaluateAll(elements => elements.every(element => {
        const header = element.getBoundingClientRect();
        const controls = Array.from(element.children).map(child => child.getBoundingClientRect());
        return controls.every(rect => rect.left >= header.left - 1 && rect.right <= header.right + 1)
          && controls.every((rect, index) => controls.slice(index + 1).every(other =>
            rect.right <= other.left + 1 || other.right <= rect.left + 1
            || rect.bottom <= other.top + 1 || other.bottom <= rect.top + 1));
      }))).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`todo-status-${language}-${size.width}.png`) });
    }
    // A real project reentry reads the same saved work rather than sample data.
    await page.evaluate(pid => (window as any).setView('project', pid), project.project_id);
    await page.locator('[data-project-tab="todo"]').click();
    await expect(page.locator('#project-todo-list .project-todo-title').filter({ hasText: 'Edited and saved' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`todo-redesign-project-${language}.png`) });
  });
}

// Collapsing work must retain readable status names and a clear way back.
for (const language of ['zh', 'en']) {
  test(`collapsed status summaries remain horizontal and reopen without losing work (${language})`, async ({ orkas }, testInfo) => {
    const page = orkas.page!;

    await page.evaluate(lang => (window as any).setLang(lang), language);
    await orkas.invoke('projects.tasks.create', { content: 'Retained task after collapsing', status: 'todo' });
    await openSidebarEntry(page, '#todos-btn');
    const board = page.locator('#todos-content .todo-board').first();
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 640 }]) {
      await page.setViewportSize(size);
      await expect(board.locator('.todo-collapse')).toHaveCount(4);
      for (const status of ['todo', 'progress', 'review', 'done']) {
        const toggle = board.locator(`.todo-column.is-${status} .todo-collapse`);
        if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
      }
      await expect(board.locator('.todo-column.is-collapsed')).toHaveCount(4);
      const summaries = await board.locator('.todo-collapse').evaluateAll(elements => elements.map(element => {
        const label = element.querySelector('.todo-collapse-label')!;
        const count = element.querySelector('.project-detail-tab-count')!;
        const labelBox = label.getBoundingClientRect();
        const countBox = count.getBoundingClientRect();
        return {
          horizontal: getComputedStyle(label).writingMode === 'horizontal-tb',
          readable: label.clientWidth >= label.scrollWidth && labelBox.height > 10,
          inline: Math.abs(labelBox.top - countBox.top) < 8,
          disclosure: getComputedStyle(element.querySelector('.todo-disclosure-chevron')!).display !== 'none',
        };
      }));
      expect(summaries).toEqual(Array.from({ length: 4 }, () => ({ horizontal: true, readable: true, inline: true, disclosure: true })));
      await page.screenshot({ path: testInfo.outputPath(`todo-summaries-${language}-${size.width}.png`) });
      const todo = board.locator('.todo-column.is-todo .todo-collapse');
      await todo.focus();
      await page.keyboard.press('Enter');
      await expect(board.getByText('Retained task after collapsing', { exact: true })).toBeVisible();
      await expect(todo).toHaveAttribute('aria-expanded', 'true');
      expect(await board.locator('.todo-column.is-todo').evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(240);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`todo-readable-${language}-${size.width}.png`) });
    }
  });
}
