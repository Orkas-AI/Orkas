import { openSidebarEntry, expect, test } from './fixtures/orkas';


// The user's grouped-grid reference replaces sideways lanes on both entry points.
// Real storage seeds many cards; geometry and wheel input independently prove reachability.
for (const language of ['zh', 'en']) {
  test(`status groups reflow without sideways navigation and retain disclosure (${language})`, async ({ orkas }, info) => {
    test.setTimeout(120_000);
    const page = orkas.page!;
    await page.evaluate(lang => (window as any).setLang(lang), language);
    const { project } = await orkas.invoke<any>('projects.create', { name: language === 'zh' ? '产品迭代' : 'Product iteration' });
    const pid = project.project_id;
    const names = language === 'zh'
      ? ['完善产品介绍与交付清单', '整理本周用户反馈', '核对多语言内容', '准备新版发布资料']
      : ['Review the release checklist', 'Organize weekly feedback', 'Check localized content', 'Prepare release materials'];
    for (const [index, status] of ['todo', 'progress', 'review', 'done'].entries()) {
      for (let card = 0; card < (index === 0 ? 7 : 2); card++) {
        await orkas.invoke('projects.tasks.create', {
          projectId: pid, status,
          content: `${names[index]} ${card + 1}\n\n${language === 'zh' ? '保留完整说明与附件，检查任务内容和操作入口。' : 'Retain the full description and attachments; verify content and available actions.'}`,
        });
      }
    }
    await openSidebarEntry(page, '#todos-btn');
    await page.locator('[data-todo-group="status"]').click();
    const sizes = [
      { width: 1536, height: 824 }, { width: 1366, height: 768 },
      { width: 1280, height: 664 }, { width: 1024, height: 640 },
    ];
    for (const scope of ['global', 'project']) {
      if (scope === 'project') {
        await page.evaluate(id => (window as any).setView('project', id), pid);
        await page.locator('[data-project-tab="todo"]').click();
      }
      const host = page.locator(scope === 'global' ? '#todos-content' : '#project-todo-list');
      const board = host.locator('.todo-board').first();
      for (const size of sizes) {
        await page.setViewportSize(size);
        await host.evaluate(el => { el.scrollTop = 0; });
        const groups = await board.locator(':scope > .todo-column').evaluateAll(elements => elements.map(el => {
          const box = el.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
        }));
        expect(groups).toHaveLength(4);
        expect(groups.every((group, i) => i === 0 || group.top >= groups[i - 1].bottom)).toBe(true);
        expect(groups.every(group => Math.abs(group.left - groups[0].left) <= 1 && Math.abs(group.right - groups[0].right) <= 1)).toBe(true);
        expect(await board.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        expect(await host.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const cards = board.locator('.is-todo .project-todo-item');
        await expect(cards).toHaveCount(7);
        const columns = await cards.evaluateAll(elements => new Set(elements.map(el => Math.round(el.getBoundingClientRect().left))).size);
        if (scope === 'global') expect(columns).toBe(size.width === 1024 ? 2 : 3);
        expect(await cards.first().evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(240);
        // Cards wrap into multiple rows instead of requiring a horizontal gesture.
        expect(await cards.last().evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThan(await cards.first().evaluate(el => el.getBoundingClientRect().top));
        await expect(board.locator('.is-todo .project-detail-tab-count')).toHaveText('7');
        await page.screenshot({ path: info.outputPath(`group-grid-${scope}-${language}-${size.width}.png`) });
        const toggle = board.locator('.is-todo .todo-collapse');
        await toggle.focus();
        await page.keyboard.press('Enter');
        await expect(board.locator('.is-todo .todo-column-body')).toBeHidden();
        await expect(toggle.locator('.project-detail-tab-count')).toHaveText('7');
        await page.screenshot({ path: info.outputPath(`group-grid-collapsed-${scope}-${language}-${size.width}.png`) });
        await page.keyboard.press('Enter');
        await expect(cards.first()).toBeVisible();
        await host.hover();
        await page.mouse.wheel(0, 500);
        await expect.poll(() => host.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
        await board.locator('.is-done .todo-collapse').scrollIntoViewIfNeeded();
        const done = board.locator('.is-done .todo-collapse');
        if (await done.getAttribute('aria-expanded') === 'false') await done.click();
        await board.locator('.is-done .project-todo-title').last().click();
        await expect(page.locator('#todo-detail-title')).toContainText(names[3]);
        await page.locator('[data-detail-action="close"]').click();
        await expect(page.locator('#todo-detail-overlay')).toHaveCount(0);
        expect(await board.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      }
    }
    const { project: empty } = await orkas.invoke<any>('projects.create', { name: 'Empty project' });
    await page.evaluate(id => (window as any).setView('project', id), empty.project_id);
    await page.locator('[data-project-tab="todo"]').click();
    const emptyBoard = page.locator('#project-todo-list .todo-board');
    await expect(emptyBoard.locator('.project-detail-tab-count')).toHaveText(['0', '0', '0', '0']);
    await expect(emptyBoard.locator('.project-todo-item')).toHaveCount(0);
    await expect(emptyBoard.locator('.is-todo .todo-column-empty')).toBeVisible();
    expect(await emptyBoard.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });
}
