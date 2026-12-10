import { openSidebarEntry, expect, test } from './fixtures/orkas';

for (const language of ['zh', 'en']) {
  test(`shows framed empty groups and readable full-width collapsed headers on every todo board (${language})`, async ({ orkas }, testInfo) => {
    const page = orkas.page!;
    await page.evaluate(lang => (window as any).setLang(lang), language);
    await page.setViewportSize({ width: language === 'zh' ? 1440 : 1024, height: language === 'zh' ? 900 : 720 });
    const { project } = await orkas.invoke<any>('projects.create', { name: 'Empty lane checks' });
    const { task } = await orkas.invoke<any>('projects.tasks.create', {
      projectId: project.project_id, content: 'Completed work remains reachable', status: 'done',
    });
    await openSidebarEntry(page, '#todos-btn');

    for (const entry of ['project-group', 'status-group', 'project']) {
      if (entry === 'project') {
        await page.evaluate(async pid => (window as any).setView('project', pid), project.project_id);
        await page.locator('[data-project-tab="todo"]').click();
      } else {
        await page.locator(`[data-todo-group="${entry === 'project-group' ? 'project' : 'status'}"]`).click();
      }
      const host = page.locator(entry === 'project' ? '#project-todo-list' : '#todos-content');
      const board = host.locator('.todo-board');
      await expect(board).toBeVisible();
      const review = board.locator('.todo-column.is-review');
      const empty = review.locator('.todo-column-empty');
      await expect(empty).toHaveText(language === 'zh' ? '暂无待办' : 'No tasks yet');
      await expect(empty).toHaveCSS('border-top-style', 'dashed');
      const geometry = await empty.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const body = element.parentElement!.getBoundingClientRect();
        return { width: bounds.width, height: bounds.height, bodyWidth: body.width };
      });
      expect(geometry.height).toBeGreaterThanOrEqual(64);
      expect(geometry.width).toBeCloseTo(geometry.bodyWidth, 0);
      const done = board.locator('.todo-column.is-done');
      const completed = done.locator(`.project-todo-item[data-tid="${task.id}"]`);
      await expect(done.locator('.todo-collapse')).toHaveAttribute('aria-expanded', 'false');
      const boardWidth = await board.evaluate(element => element.getBoundingClientRect().width);
      expect((await done.boundingBox())!.width).toBeCloseTo(boardWidth, 0);
      expect((await done.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      await expect(done.locator('.todo-collapse-label')).toHaveCSS('writing-mode', 'horizontal-tb');
      await expect(done.locator('.project-detail-tab-count')).toHaveText('1');
      await expect(completed).toBeHidden();
      await page.screenshot({ path: testInfo.outputPath(`empty-lanes-${entry}-${language}.png`) });

      // A collapsed group keeps its work accessible and releases vertical space.
      await done.locator('.todo-collapse').click();
      await expect(completed).toBeVisible();
      await expect.poll(async () => (await done.boundingBox())?.width || 0).toBeGreaterThanOrEqual(190);
      await done.locator('.todo-collapse').click();
      await expect(completed).toBeHidden();
      const toggle = review.locator('.todo-collapse');
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(empty).toBeHidden();
      expect((await review.boundingBox())!.width).toBeCloseTo(boardWidth, 0);
      expect((await review.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      await expect(toggle).toHaveAccessibleName(language === 'zh' ? /^待确认\s*0$/ : /^Awaiting confirmation\s*0$/);
      await expect(toggle).toHaveAttribute('title', language === 'zh' ? '待确认' : 'Awaiting confirmation');
      const countFits = await toggle.locator('.project-detail-tab-count').evaluate(count => {
        const strip = count.closest('.todo-column')!.getBoundingClientRect();
        const number = count.getBoundingClientRect();
        return number.height > 0 && number.bottom < strip.bottom
          && number.left >= strip.left && number.right <= strip.right;
      });
      expect(countFits).toBe(true);
      await page.keyboard.press('Enter');
      await expect(empty).toBeVisible();
      await expect(toggle).toBeFocused();

      // Every collapsed group spans the list in vertical workflow order.
      for (const status of ['todo', 'progress', 'review']) {
        await board.locator(`.todo-column.is-${status} .todo-collapse`).click();
      }
      const strips = board.locator('.todo-column.is-collapsed');
      await expect(strips).toHaveCount(4);
      const bounds = await strips.evaluateAll(columns =>
        columns.map(column => {
          const { top, bottom, height, width } = column.getBoundingClientRect();
          return { top, bottom, height, width };
        }),
      );
      expect(bounds.every(({ height, width }) => height >= 40 && Math.abs(width - boardWidth) <= 1)).toBe(true);
      expect(bounds.every(({ top }, index) => index === 0 || top >= bounds[index - 1].bottom)).toBe(true);
      expect(await host.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`collapsed-lanes-${entry}-${language}.png`) });
    }
  });
}
