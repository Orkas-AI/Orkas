import { openSidebarEntry, expect, test } from './fixtures/orkas';
import path from 'node:path';
import type { Locator } from '@playwright/test';

const content = '# Release review\n\nRead the **complete evidence** before proceeding. Check `release_id`.\n\n## Scope\n- Preserve every task\n- Keep the original content\n\n[Reference](https://example.com/' + 'long-reference-'.repeat(40) + ')\n\n```json\n{"evidence":"' + 'long value '.repeat(80) + '"}\n```\n\n| Item | Evidence | Decision |\n| --- | --- | --- |\n| Release | ' + 'evidence '.repeat(60) + ' | Pending |\n\n' + ('## Additional evidence\n\nRetain the original wording and all conditions.\n\n').repeat(12) + '<img onerror="window.__todoUnsafe=true"><script>window.__todoUnsafe=true</script>';

// Measure painted text rather than the flex label box, which can include empty space.
async function expectCompactAssignees(scope: Locator) {
  for (const [control, icon, name] of [
    ['.project-todo-assign', '.project-todo-agent-icon', '.project-todo-assign-name'],
  ]) {
    const geometry = await scope.locator(control).evaluate((element, selectors) => {
      const icon = element.querySelector(selectors.icon)!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element.querySelector(selectors.name)!);
      const text = range.getBoundingClientRect();
      return { gap: text.left - icon.right, centerOffset: Math.abs((text.top + text.bottom - icon.top - icon.bottom) / 2) };
    }, { icon, name });
    expect(geometry.gap).toBeGreaterThanOrEqual(0);
    expect(geometry.gap).toBeLessThanOrEqual(8);
    expect(geometry.centerOffset).toBeLessThanOrEqual(3);
  }
}

for (const language of ['zh', 'en']) {
  test(`reads and edits real to-dos without expanding board cards (${language})`, async ({ orkas }, testInfo) => {
    test.setTimeout(120_000);
    const page = orkas.page!;

    await page.evaluate(lang => (window as any).setLang(lang), language);
    const { task } = await orkas.invoke<any>('projects.tasks.create', { content, status: 'todo' });
    const longUrl = 'https://example.com/' + 'long-reference-'.repeat(100);
    const { task: second } = await orkas.invoke<any>('projects.tasks.create', {
      content: 'Second task\n\nSecond description\n\n' + longUrl, status: 'todo', owner_agent_id: 'commander', due_at: '2030-01-02',
    });
    await orkas.electronApp!.evaluate(async (_electron, input) => {
      const req = (process as any).mainModule.require.bind((process as any).mainModule);
      const uid = req(input.main + '/features/users.ts').getActiveUserId();
      await req(input.main + '/features/project_tasks.ts').updateTask(uid, '', input.tid,
        { note: '## Latest result\n\nVerified **reading state**.', note_kind: 'result' });
    }, { main: path.resolve(__dirname, '../../src/main'), tid: task.id });
    await openSidebarEntry(page, '#todos-btn');
    const host = page.locator('#todos-content');
    const card = host.locator(`[data-tid="${task.id}"]`);
    const drawer = page.locator('#todo-detail-overlay');
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 640 }]) {
      await page.setViewportSize(size);
      await expect(card.locator('.todo-card-summary')).toBeVisible();
      await expectCompactAssignees(card);
      await expectCompactAssignees(host.locator(`[data-tid="${second.id}"]`));
      expect(await card.locator('.todo-card-summary').evaluate(e => e.clientHeight <= parseFloat(getComputedStyle(e).lineHeight) * 3 + 1)).toBe(true);
      await host.locator('.todo-board').first().evaluate(e => { e.scrollLeft = 120; });
      await card.locator('.project-todo-title').click();
      // The click may scroll its target into view; retain that actual entry position.
      const boardScroll = await host.locator('.todo-board').first().evaluate(e => e.scrollLeft);
      await expect(drawer).toBeVisible();
      await expectCompactAssignees(drawer);
      // Tables and code carry the same reading content as the surrounding prose.
      const description = drawer.locator('.todo-detail-description');
      await expect(description).toHaveCSS('font-size', '16px');
      for (const selector of ['p code', 'pre code', 'table th', 'table td']) {
        await expect(description.locator(selector).first()).toHaveCSS('font-size', '16px');
      }
      const agentTrigger = drawer.locator('[data-action="todo-assign"]');
      await agentTrigger.click();
      const search = page.locator('.ai-select-search-input:visible');
      await expect(search).toBeFocused();
      await expect(search).toHaveCSS('font-size', '13px');
      expect(await search.evaluate(el => getComputedStyle(el, '::placeholder').fontSize)).toBe('13px');
      await expect(page.locator('.ai-select-popover:visible .ai-select-item-label').first()).toHaveCSS('font-size', '13px');
      await page.screenshot({ path: testInfo.outputPath(`todo-detail-agent-picker-${language}-${size.width}.png`) });
      await search.press('Escape');
      await expect(agentTrigger).toBeFocused();
      await expect(drawer.locator('.todo-detail-footer [data-action="todo-run"]')).toHaveCSS('color', 'rgb(255, 255, 255)');
      await expect(drawer.locator('.todo-detail-description h2').first()).toHaveText('Scope');
      await expect(drawer.locator('#todo-detail-title')).toHaveCSS('font-size', '20px');
      await expect(drawer.locator('.todo-detail-description p').first()).toHaveCSS('font-size', '16px');
      await expect(drawer.locator('.todo-detail-description h2').first()).toHaveCSS('font-size', '16px');
      await expect(drawer.locator('.todo-detail-description strong').first()).toHaveText('complete evidence');
      expect(await page.evaluate(() => (window as any).__todoUnsafe || false)).toBe(false);
      expect(await drawer.locator('script, [onerror]')).toHaveCount(0);
      const box = await drawer.locator('.todo-detail-panel').boundingBox();
      const mainBox = await page.locator('.main-content').boundingBox();
      expect(Math.round(box!.width)).toBe(size.width === 1440 ? 800 : Math.round(mainBox!.width));
      expect(await drawer.locator('.todo-detail-scroll').evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      expect(await drawer.locator('.todo-detail-description pre').evaluate(e => e.scrollWidth > e.clientWidth)).toBe(true);
      expect(await drawer.locator('.todo-detail-table').evaluate(e => e.scrollWidth > e.clientWidth)).toBe(true);
      await expect(drawer.locator('.todo-detail-record')).toHaveCount(1);
      await drawer.locator('.todo-detail-record summary').click();
      await expect(drawer.locator('.todo-detail-record')).not.toHaveAttribute('open', '');
      await drawer.locator('.todo-detail-record summary').click();
      await expect(drawer.locator('.todo-detail-record strong')).toHaveText('reading state');
      await drawer.locator('.todo-detail-scroll').evaluate(e => e.scrollTop = e.scrollHeight);
      const footer = await drawer.locator('.todo-detail-footer').boundingBox();
      expect(footer!.y + footer!.height).toBeLessThanOrEqual(size.height + 1);
      await page.screenshot({ path: testInfo.outputPath(`todo-detail-${language}-${size.width}-records.png`) });
      await drawer.locator('.todo-detail-scroll').evaluate(e => e.scrollTop = 0);
      await page.screenshot({ path: testInfo.outputPath(`todo-detail-${language}-${size.width}.png`) });
      const forward = await drawer.locator('[data-detail-action="next"]').isEnabled() ? 'next' : 'previous';
      await drawer.locator(`[data-detail-action="${forward}"]`).click();
      await expect(drawer.locator('#todo-detail-title')).toHaveText('Second task');
      await expect(drawer.locator('.project-todo-assignee')).toHaveClass(/is-assigned/);
      await expectCompactAssignees(drawer);
      const due = drawer.locator('.todo-detail-meta .project-todo-due');
      // Metadata uses the design token for small body text (12 to 12.5px).
      const dueFontSize = await due.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize));
      expect(dueFontSize).toBeGreaterThanOrEqual(12);
      expect(dueFontSize).toBeLessThanOrEqual(12.5);
      await expect(drawer.locator('.todo-detail-meta [data-action="todo-status"]')).toHaveCSS('font-size', '12px');
      await expect(drawer.locator('.todo-detail-records > .muted')).toHaveCSS('font-size', '13px');
      const dateGeometry = await due.evaluate(element => {
        const icon = element.querySelector('.project-todo-due-icon')!.getBoundingClientRect();
        const text = element.querySelector('span')!.getBoundingClientRect();
        return { gap: text.left - icon.right, centerOffset: Math.abs((text.top + text.bottom - icon.top - icon.bottom) / 2) };
      });
      expect(dateGeometry.gap).toBeGreaterThanOrEqual(3);
      expect(dateGeometry.gap).toBeLessThanOrEqual(8);
      expect(dateGeometry.centerOffset).toBeLessThanOrEqual(2);
      const assignment = drawer.locator('.project-todo-assignee');
      const clear = assignment.locator('[data-action="todo-unassign"]');
      await assignment.hover();
      await expect(clear).toHaveCSS('opacity', '1');
      const name = await assignment.locator('.project-todo-assign-name').boundingBox();
      const clearBox = await clear.boundingBox();
      expect(name!.x + name!.width).toBeLessThanOrEqual(clearBox!.x + 1);
      await drawer.locator('#todo-detail-title').hover();
      await page.screenshot({ path: testInfo.outputPath(`todo-detail-assigned-${language}-${size.width}.png`) });
      await expect(drawer.locator('.todo-detail-description a')).toHaveText(longUrl);
      await page.setViewportSize({ width: 480, height: 640 });
      const link = drawer.locator('.todo-detail-description a');
      expect(await link.evaluate(e => e.getClientRects().length)).toBeGreaterThan(1);
      expect(await drawer.locator('.todo-detail-scroll').evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      await page.setViewportSize(size);
      expect(await drawer.locator('.todo-detail-scroll').evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      await drawer.locator(`[data-detail-action="${forward === 'next' ? 'previous' : 'next'}"]`).click();
      await expect(drawer.locator('#todo-detail-title')).toHaveText('Release review');
      await page.keyboard.press('Escape');
      await expect(drawer).toHaveCount(0);
      expect(await host.locator('.todo-board').first().evaluate(e => e.scrollLeft)).toBe(boardScroll);
    }
    await card.locator('.project-todo-title').click();
    await drawer.locator('[data-detail-action="edit"]').click();
    await expect(page.locator('#todo-editor-modal')).toHaveClass(/open/);
    await expect(page.locator('#project-todo-input')).toHaveValue(task.content);
    await page.keyboard.press('Escape');
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/open/);
    await expect(drawer).toBeVisible();
    await drawer.locator('[data-detail-action="edit"]').click();
    await page.locator('#project-todo-input').fill('# Edited release\n\nSaved **without losing identity**.');
    await page.locator('#project-todo-save').click();
    await expect(drawer.locator('#todo-detail-title')).toHaveText('Edited release');
    await expect(drawer.locator('.todo-detail-description strong')).toHaveText('without losing identity');
    expect((await orkas.invoke<any>('projects.tasks.list', {})).tasks.find((t: any) => t.id === task.id).content).toContain('Saved **without losing identity**.');
    await drawer.locator('[data-action="todo-status"]').click();
    await page.getByRole('menuitem', { name: language === 'zh' ? '待确认' : 'Awaiting confirmation', exact: true }).click();
    await expect(drawer.locator('[data-action="todo-status"]')).toContainText(language === 'zh' ? '待确认' : 'Awaiting confirmation');
    expect((await orkas.invoke<any>('projects.tasks.list', {})).tasks.find((t: any) => t.id === task.id).status).toBe('review');
    await drawer.locator('[data-detail-action="close"]').click();
    await expect(host.locator(`[data-tid="${second.id}"]`)).toBeVisible();
  });
}
