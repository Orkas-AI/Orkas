import { openSidebarEntry, expect, test } from './fixtures/orkas';
import path from 'node:path';
import { readFileSync, statSync } from 'node:fs';

for (const scope of ['global', 'project'] as const) {
  test(`gives long ${scope} todo content room while keeping editor actions reachable`, async ({ orkas }, info) => {
    const page = orkas.page!;
    await page.evaluate(() => (window as any).setLang('en'));
    const project = scope === 'project' ? await orkas.invoke<any>('projects.create', { name: 'Editor layout' }) : null;
    const projectId = project?.project.project_id || '';
    const content = Array.from({ length: 30 }, (_, index) => `Checklist item ${index + 1}: preserve the original task content.`).join('\n');
    const created = await orkas.invoke<any>('projects.tasks.create', { projectId, content });
    const taskId = created.task.id;
    await orkas.invoke('projects.tasks.attachments.upload', {
      projectId, taskId, name: 'brief.txt', dataBase64: Buffer.from('Original attachment').toString('base64'),
    });
    const before = await orkas.invoke('projects.tasks.list', { projectId });
    if (projectId) {
      await page.evaluate(async (pid) => { await (window as any).setView('project', pid); }, projectId);
      await page.locator('[data-project-tab="todo"]').click();
    } else await page.locator('#todos-btn').click();
    const card = page.locator(`.project-todo-item[data-tid="${taskId}"]:visible`);
    await card.hover();
    await card.locator('[data-action="todo-menu"]').click();
    await page.locator('.context-menu-item').filter({ hasText: /^Edit$/ }).click();
    const field = page.locator('#project-todo-input');
    await expect(field).toHaveValue(content);
    await expect(page.locator('#project-todo-attachments')).toContainText('brief.txt');
    const editorRoom = () => page.evaluate(() => {
      const dialog = document.querySelector('#todo-editor-modal .todo-editor-dialog') as HTMLElement;
      const input = document.getElementById('project-todo-input') as HTMLTextAreaElement;
      return {
        lines: Math.floor(input.clientHeight / parseFloat(getComputedStyle(input).lineHeight)),
        fieldScrolls: input.scrollHeight > input.clientHeight,
        dialogScrolls: dialog.scrollHeight > dialog.clientHeight + 1,
      };
    });
    for (const [width, height, minimumLines] of [[1280, 800, 8], [1440, 900, 12]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(async () => (await editorRoom()).lines).toBeGreaterThanOrEqual(minimumLines);
      expect(await editorRoom()).toMatchObject({ fieldScrolls: true, dialogScrolls: false });
      await expect(page.locator('#project-todo-save')).toBeInViewport();
      await field.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      expect(await field.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await page.screenshot({ path: info.outputPath(`todo-editor-${width}.png`) });
    }
    // Small windows may scroll the dialog; cancellation still reaches the action.
    await page.setViewportSize({ width: 1024, height: 600 });
    await page.locator('#project-todo-cancel').scrollIntoViewIfNeeded();
    await expect(page.locator('#project-todo-cancel')).toBeInViewport();
    await page.locator('#project-todo-cancel').click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator(projectId ? '#project-todo-add-btn' : '#todos-add-btn').click();
    await expect(field).toHaveValue('');
    expect(await editorRoom()).toEqual({ lines: 6, fieldScrolls: false, dialogScrolls: false });
    await field.fill('A short draft');
    expect(await editorRoom()).toEqual({ lines: 6, fieldScrolls: false, dialogScrolls: false });
    await page.locator('#project-todo-cancel').click();
    expect(await orkas.invoke('projects.tasks.list', { projectId })).toEqual(before);
  });
}

for (const language of ['en', 'zh']) {
test(`confirms red to-do deletion and preserves cancelled work across account and project boards (${language})`, async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(lang => (window as any).setLang(lang), language);
  await page.setViewportSize({ width: language === 'en' ? 1440 : 1024, height: language === 'en' ? 900 : 720 });
  const { project } = await orkas.invoke<any>('projects.create', { name: 'Release checks' });
  for (const entry of ['account', 'project']) {
    const projectId = entry === 'account' ? '' : project.project_id;
    const content = language === 'en'
      ? 'Review <release> & deployment notes before deleting this to-do\nKeep the remaining work intact.'
      : '删除前核对 <发布> & 部署说明，确认这是要删除的待办\n其他待办应当保留。';
    const { task } = await orkas.invoke<any>('projects.tasks.create', { projectId, content });
    const { task: retained } = await orkas.invoke<any>('projects.tasks.create', { projectId, content: 'Keep this work' });
    if (entry === 'account') await openSidebarEntry(page, '#todos-btn');
    else {
      await page.evaluate(async id => (window as any).setView('project', id), projectId);
      await page.locator('[data-project-tab="todo"]').click();
    }
    const host = page.locator(entry === 'account' ? '#todos-content' : '#project-todo-list');
    const card = host.locator(`.project-todo-item[data-tid="${task.id}"]`);
    const menuButton = card.locator('[data-action="todo-menu"]');
    const openDelete = async (keyboard = false) => {
      await card.hover();
      await menuButton.click();
      const remove = page.getByRole('menuitem', { name: language === 'en' ? 'Delete' : '删除', exact: true });
      await expect(remove).toHaveCSS('color', 'rgb(220, 38, 38)');
      await expect(page.getByRole('menuitem', { name: language === 'en' ? 'Edit' : '编辑', exact: true }))
        .not.toHaveCSS('color', 'rgb(220, 38, 38)');
      await page.locator('.context-menu').screenshot({ path: testInfo.outputPath(`todo-delete-menu-${entry}-${language}.png`) });
      if (keyboard) {
        await page.keyboard.press('End');
        await expect(remove).toBeFocused();
        await expect(remove).toHaveCSS('color', 'rgb(220, 38, 38)');
        await page.keyboard.press('Enter');
      } else {
        await remove.hover();
        await expect(remove).toHaveCSS('color', 'rgb(220, 38, 38)');
        await remove.click();
      }
    };
    const dialog = page.getByRole('alertdialog');
    const tasks = async () => (await orkas.invoke<any>('projects.tasks.list', { projectId })).tasks;
    await openDelete();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.ui-dialog-message')).toHaveText(content, { useInnerText: true });
    await expect(dialog.locator('[data-act="cancel"]')).toBeFocused();
    expect((await tasks()).map((item: any) => item.id)).toContain(task.id);
    await dialog.screenshot({ path: testInfo.outputPath(`todo-delete-confirm-${entry}-${language}.png`) });
    await dialog.locator('[data-act="cancel"]').click();
    await expect(dialog).toHaveCount(0);
    await expect(card).toBeVisible();
    await expect(menuButton).toBeFocused();
    expect((await tasks()).map((item: any) => item.id)).toContain(task.id);

    await openDelete(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(menuButton).toBeFocused();
    expect((await tasks()).map((item: any) => item.id)).toContain(task.id);

    await openDelete(true);
    const cancel = dialog.locator('[data-act="cancel"]');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.locator('[data-act="ok"]')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(menuButton).toBeFocused();
    expect((await tasks()).map((item: any) => item.id)).toContain(task.id);

    await openDelete();
    const confirm = dialog.locator('[data-act="ok"]');
    await expect(confirm).toHaveCSS('color', 'rgb(220, 38, 38)');
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(card).toHaveCount(0);
    const remainingIds = (await tasks()).map((item: any) => item.id);
    expect(remainingIds).not.toContain(task.id);
    expect(remainingIds).toContain(retained.id);
  }
});
}

// The assignment journey exercises both account-scoped agents and execution.

for (const language of ['en', 'zh']) {
test(`creates todos in the selected project and defaults status grouping to global (${language})`, async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(lang => (window as any).setLang(lang), language);
  const { project: alpha } = await orkas.invoke<any>('projects.create', { name: 'Alpha' });
  const { project: beta } = await orkas.invoke<any>('projects.create', { name: 'Beta' });
  for (const projectId of ['', alpha.project_id, beta.project_id]) {
    await orkas.invoke('projects.tasks.create', { projectId, content: `Existing ${projectId || 'global'}` });
  }
  await openSidebarEntry(page, '#todos-btn');
  const picker = page.locator('#project-todo-project');
  const input = page.locator('#project-todo-input');
  const modal = page.locator('#todo-editor-modal');
  const selectProject = async (pid: string) => {
    await picker.locator('.ai-select-trigger').click();
    await page.locator(`#project-todo-project-listbox .ai-select-item[data-value="${pid}"]`).click();
  };
  await page.locator(`#todos-content .todo-scope-chip[data-pid="${alpha.project_id}"]`).click();
  await page.locator('#todos-add-btn').click();
  await expect(picker).toHaveAttribute('data-value', alpha.project_id);
  await expect(picker.locator('.ai-select-trigger')).toBeEnabled();
  await selectProject(beta.project_id);
  await input.fill('Cancelled draft');
  await page.evaluate(async () => (window as any)._refreshGlobalTodos());
  await expect(picker).toHaveAttribute('data-value', beta.project_id);
  await expect(input).toHaveValue('Cancelled draft');
  await page.locator('#project-todo-cancel').click();

  await page.locator('#todos-add-btn').click();
  await expect(picker).toHaveAttribute('data-value', alpha.project_id);
  await expect(input).toHaveValue('');
  await input.fill('Default Alpha task');
  await page.setViewportSize({ width: language === 'en' ? 1440 : 1024, height: 900 });
  await modal.screenshot({ path: testInfo.outputPath(`todo-default-project-${language}.png`) });
  await page.locator('#project-todo-save').click();
  await expect(modal).not.toHaveClass(/\bopen\b/);
  const alphaTasks = await orkas.invoke<any>('projects.tasks.list', { projectId: alpha.project_id });
  expect(alphaTasks.tasks.filter((task: any) => task.content === 'Default Alpha task')).toHaveLength(1);

  await page.locator('[data-todo-group="status"]').click();
  await page.locator('#todos-add-btn').click();
  await expect(picker).toHaveAttribute('data-value', '');
  await input.fill('Default global task');
  await page.locator('#project-todo-save').click();
  await expect(modal).not.toHaveClass(/\bopen\b/);
  const globalTasks = await orkas.invoke<any>('projects.tasks.list', {});
  expect(globalTasks.tasks.filter((task: any) => task.content === 'Default global task')).toHaveLength(1);
  expect(globalTasks.tasks.some((task: any) => task.content === 'Default Alpha task')).toBe(false);

  await page.locator('[data-todo-group="project"]').click();
  await page.locator('#todos-add-btn').click();
  await expect(picker).toHaveAttribute('data-value', alpha.project_id);
  await selectProject(beta.project_id);
  await input.fill('Explicit Beta task');
  await page.locator('#project-todo-save').click();
  await expect(modal).not.toHaveClass(/\bopen\b/);
  const betaTasks = await orkas.invoke<any>('projects.tasks.list', { projectId: beta.project_id });
  expect(betaTasks.tasks.filter((task: any) => task.content === 'Explicit Beta task')).toHaveLength(1);
  await page.locator('#todos-content .todo-scope-chip[data-pid=""]').click();
  await page.locator('#todos-add-btn').click();
  await expect(picker).toHaveAttribute('data-value', '');
  await page.locator('#project-todo-cancel').click();
});
}

test('keeps todo card appearance and unfinished processing consistent across both entry points', async ({ orkas }, testInfo) => {
  test.setTimeout(120_000);
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  const project = await orkas.invoke<any>('projects.create', { name: 'Consistent cards' });
  const pid = project.project.project_id;
  const tasks = [];
  for (const status of ['todo', 'progress', 'review', 'done']) {
    const created = await orkas.invoke<any>('projects.tasks.create', {
      projectId: pid, content: `Check ${status} work\nKeep its full brief`, status,
    });
    tasks.push(created.task);
  }
  const before = await orkas.invoke<any>('projects.tasks.list', { projectId: pid });
  const appearance = (card: ReturnType<typeof page.locator>) => card.evaluate(element => {
    const properties = ['display', 'gap', 'padding', 'borderRadius', 'backgroundColor', 'fontSize',
      'fontWeight', 'lineHeight', 'opacity', 'order'];
    return ['.project-todo-title', '.todo-card-meta', '.project-todo-assign',
      '.project-todo-status-select'].map(selector => {
      const control = element.querySelector(selector)!;
      const style = getComputedStyle(control);
      return { text: control.textContent, style: Object.fromEntries(properties.map(key => [key, (style as any)[key]])) };
    });
  });
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const appearances = [];
    for (const entry of ['account', 'project']) {
      if (entry === 'account') {
        await openSidebarEntry(page, '#todos-btn');
        await page.locator(`#todos-content .todo-scope-chip[data-pid="${pid}"]`).click();
      } else {
        await page.evaluate(async id => (window as any).setView('project', id), pid);
        await page.locator('[data-project-tab="todo"]').click();
      }
      const host = page.locator(entry === 'account' ? '#todos-content' : '#project-todo-list');
      await expect(host.locator('.todo-column .todo-status-icon')).toHaveClass([
        /\bis-todo-pending\b/, /\bis-todo-progress\b/, /\bis-todo-review\b/, /\bis-check-circle\b/,
      ]);
      // Requester decision 2026-12-05: Pending is a dashed ring; In progress is
      // the same solid ring with its right half filled.
      const pendingRing = await host.locator('.todo-status-icon.is-todo-pending circle')
        .evaluate(shape => ({ width: getComputedStyle(shape).strokeWidth, dashes: getComputedStyle(shape).strokeDasharray }));
      const progressShapes = await host.locator('.todo-status-icon.is-todo-progress > *')
        .evaluateAll(shapes => shapes.map(shape => ({ tag: shape.tagName, width: getComputedStyle(shape).strokeWidth,
          fill: getComputedStyle(shape).fill, stroke: getComputedStyle(shape).stroke })));
      expect(pendingRing.dashes).not.toBe('none');
      expect(progressShapes).toHaveLength(2);
      expect(progressShapes[0]).toMatchObject({ tag: 'circle', width: pendingRing.width, fill: 'none' });
      expect(progressShapes[1]).toMatchObject({ tag: 'path', stroke: 'none' });
      expect(progressShapes[1].fill).toBe(progressShapes[0].stroke);
      await host.locator('.todo-column.is-done .todo-collapse').click();
      for (const [index, task] of tasks.entries()) {
        const card = host.locator(`.project-todo-item[data-tid="${task.id}"]`);
        const statusControl = card.locator('[data-action="todo-status"]');
        await page.mouse.move(0, 0);
        await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
        await expect(card.locator('.todo-card-meta')).toHaveCount(1);
        // Move remains discoverable without hover on both entry points.
        await expect(statusControl).toHaveCSS('opacity', '1');
        await expect(statusControl).toHaveCSS('pointer-events', 'auto');
        const layout = () => card.evaluate(element => {
          const bounds = element.getBoundingClientRect();
          const status = element.querySelector('[data-action="todo-status"]')!.getBoundingClientRect();
          return { width: bounds.width, height: bounds.height, statusX: status.x - bounds.x, statusY: status.y - bounds.y };
        });
        const restingLayout = await layout();
        await card.hover();
        await expect(statusControl).toHaveCSS('opacity', '1');
        await expect(statusControl).toHaveCSS('pointer-events', 'auto');
        // Hover must not move or resize controls within a responsive card.
        const hoveredLayout = await layout();
        // Scrolling can change floating-point subtraction without moving a control.
        for (const key of ['width', 'height', 'statusX', 'statusY'] as const) {
          expect(hoveredLayout[key]).toBeCloseTo(restingLayout[key], 2);
        }
        expect(await card.evaluate(element => {
          const title = element.querySelector('.project-todo-title')!.getBoundingClientRect();
          const status = element.querySelector('[data-action="todo-status"]')!.getBoundingClientRect();
          return status.bottom <= title.top;
        })).toBe(true);
        if (entry === 'account') appearances[index] = await appearance(card);
        else expect(await appearance(card)).toEqual(appearances[index]);
        const menu = card.locator('[data-action="todo-menu"]');
        // Settle the opener's scroll before opening a menu that dismisses on scroll.
        // Hovering the card alone can leave its top row behind the sticky scope row.
        await menu.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest' }));
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
        await menu.click();
        await expect(page.locator('.context-menu-item', { hasText: '立即处理' })).toHaveCount(task.status === 'done' ? 0 : 1);
        await page.keyboard.press('Escape');
      }
      await host.screenshot({ path: testInfo.outputPath(`todo-cards-${entry}-${width}.png`) });
      const firstCard = host.locator(`.project-todo-item[data-tid="${tasks[0].id}"]`);
      const statusControl = firstCard.locator('[data-action="todo-status"]');
      for (const locale of ['zh', 'en']) {
        await page.evaluate(lang => (window as any).setLang(lang), locale);
        await page.mouse.move(0, 0);
        await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
        await expect(statusControl).toHaveCSS('opacity', '1');
        await expect.poll(() => host.locator('[data-action="todo-status"]').evaluateAll(elements =>
          elements.map(element => getComputedStyle(element).opacity)))
          .toEqual(tasks.map(() => '1'));
        await host.screenshot({ path: testInfo.outputPath(`todo-resting-${entry}-${width}-${locale}.png`) });
        await statusControl.focus();
        await expect(statusControl).toBeFocused();
        await expect(statusControl).toHaveCSS('opacity', '1');
        await page.keyboard.press('Enter');
        await expect(page.locator('.context-menu')).toBeVisible();
        await page.keyboard.press('Escape');
        await host.screenshot({ path: testInfo.outputPath(`todo-focused-${entry}-${width}-${locale}.png`) });
      }
      await page.evaluate(() => (window as any).setLang('zh'));
      // Restore the collapse preference before the next visit.
      await host.locator('.todo-column.is-done .todo-collapse').click();
    }
  }
  expect(await orkas.invoke('projects.tasks.list', { projectId: pid })).toEqual(before);
});

test('binds auto-advance locally and lets another device disable then re-enable it', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  // Completed backlog: this UI/IPC journey must not enqueue model work.
  const created = await orkas.invoke<any>('projects.create', { name: 'Auto-advance device' });
  const pid = created.project.project_id;
  await orkas.invoke('projects.tasks.create', { projectId: pid, content: 'Completed project work', status: 'done' });
  await orkas.invoke('projects.tasks.create', { content: 'Completed global work', status: 'done' });
  const writeCloudConfig = (config: Record<string, unknown>) => orkas.electronApp!.evaluate(async (_electron, input) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const fs = require('node:fs/promises'), path = require('node:path');
    const uid = require(path.join(input.main, 'features/users.ts')).getActiveUserId();
    const file = require(path.join(input.main, 'paths.ts')).projectDriverFile(uid, input.pid);
    await fs.writeFile(file, JSON.stringify(input.config));
  }, { main: path.resolve(__dirname, '../../src/main'), pid, config });
  // Upgrading an enabled legacy project must display off until the user enables it.
  await writeCloudConfig({ enabled: true, max_advances_per_day: 20 });
  expect((await orkas.invoke<any>('projects.driver.get', { projectId: pid })).config.enabled).toBe(false);
  await page.evaluate(async id => (window as any).setView('project', id), pid);
  await page.locator('[data-project-tab="todo"]').click();
  const toggle = page.locator('#project-driver-toggle');
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const local = await orkas.invoke<any>('projects.driver.get', { projectId: pid });
  await expect(toggle).toHaveText('自动推进 · 本机');
  expect(local.config).toMatchObject({ enabled: true, device_id: local.device.id, device_name: local.device.name });

  await openSidebarEntry(page, '#todos-btn');
  await page.locator(`#todos-content .todo-scope-chip[data-pid="${pid}"]`).click();
  const scopeToggle = page.locator(`#todos-content .todo-scope-driver-toggle[data-pid="${pid}"]`);
  await expect(scopeToggle).toHaveText('自动推进 · 本机');
  await page.locator('#todos-content .todo-scope-chip[data-pid=""]').click();
  const globalToggle = page.locator('#todos-content .todo-scope-driver-toggle[data-pid=""]');
  await globalToggle.click();
  await expect(globalToggle).toHaveText('自动推进 · 本机');
  await page.locator('[data-todo-group="status"]').click();
  await expect(scopeToggle).toHaveText('Auto-advance device · 本机');
  await expect(globalToggle).toHaveText('全局 · 本机');
  await page.evaluate(() => (window as any).setLang('en'));
  await expect(scopeToggle).toContainText(' · This device');
  await expect(globalToggle).toContainText(' · This device');
  await page.evaluate(() => (window as any).setLang('zh'));

  // A sync pull replaces the cloud config with another installation's opt-in.
  await writeCloudConfig({ enabled: true, max_advances_per_day: 20,
    device_id: 'another-installation', device_name: 'Office Mac' });
  await page.evaluate(async id => (window as any)._refreshGlobalTodos(id), pid);
  await expect(scopeToggle).toHaveText('Auto-advance device · Office Mac');
  await page.locator('[data-todo-group="project"]').click();
  await page.locator(`#todos-content .todo-scope-chip[data-pid="${pid}"]`).click();
  await expect(scopeToggle).toHaveText('自动推进 · Office Mac');
  await page.evaluate(async id => (window as any).setView('project', id), pid);
  await page.locator('[data-project-tab="todo"]').click();
  await expect(toggle).toHaveText('自动推进 · Office Mac');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.screenshot({ path: testInfo.outputPath('auto-advance-remote-device.png') });
  await page.evaluate(() => (window as any).setLang('en'));
  await expect(toggle).toContainText(' · Office Mac');
  await page.evaluate(() => (window as any).setLang('zh'));
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(toggle).toHaveText('自动推进');
  expect((await orkas.invoke<any>('projects.driver.get', { projectId: pid })).config.enabled).toBe(false);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(toggle).toHaveText('自动推进 · 本机');
  expect((await orkas.invoke<any>('projects.driver.get', { projectId: pid })).config.device_id).toBe(local.device.id);
  await toggle.screenshot({ path: testInfo.outputPath('auto-advance-local-device.png') });
});

test('hides human responsibility and keeps optional Agent assignment on both boards and in the editor', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  const project = await orkas.invoke<any>('projects.create', { name: 'Private responsibility' });
  const pid = project.project.project_id;
  const created = await orkas.invoke<any>('projects.tasks.create', { projectId: pid, content: 'Review private work' });
  const global = await orkas.invoke<any>('projects.tasks.create', { content: 'Review global work' });
  await openSidebarEntry(page, '#todos-btn');
  for (const [scope, tid] of [['', global.task.id], [pid, created.task.id]]) {
    await page.locator(`#todos-content .todo-scope-chip[data-pid="${scope}"]`).click();
    const card = page.locator(`#todos-content .project-todo-item[data-tid="${tid}"]`);
    await expect(card.getByText('E2E Member', { exact: true })).toHaveCount(0);
    await expect(card.locator('.project-todo-assign')).toHaveText('未指定');
    await expect(card.locator('.project-todo-assign')).toBeVisible();
  }
  await page.evaluate(async id => (window as any).setView('project', id), pid);
  await page.locator('[data-project-tab="todo"]').click();
  const card = page.locator(`#project-todo-list .project-todo-item[data-tid="${created.task.id}"]`);
  await expect(card.getByText('E2E Member', { exact: true })).toHaveCount(0);
  await expect(card.locator('.project-todo-assign')).toHaveText('未指定');
  await card.screenshot({ path: testInfo.outputPath('private-todo-responsibility.png') });
  for (const editing of [false, true]) {
    if (editing) {
      await card.hover();
      await card.locator('[data-action="todo-menu"]').click();
      await page.locator('.context-menu-item', { hasText: '编辑' }).click();
    } else {
      await page.locator('#project-todo-add-btn').click();
    }
    await expect(page.locator('#todo-editor-modal').getByText('E2E Member', { exact: true })).toHaveCount(0);
    await expect(page.locator('#project-todo-agent .ai-select-trigger')).toContainText('未指定');
    await expect(page.locator('#project-todo-agent .ai-select-trigger')).toBeEnabled();
    await page.locator('#todo-editor-modal').screenshot({ path: testInfo.outputPath(`private-todo-${editing ? 'edit' : 'create'}.png`) });
    if (editing) {
      await page.setViewportSize({ width: 1024, height: 720 });
      await page.evaluate(() => (window as any).setLang('en'));
      await expect(page.locator('#todo-editor-modal').getByText('E2E Member', { exact: true })).toHaveCount(0);
      await page.locator('#todo-editor-modal').screenshot({ path: testInfo.outputPath('private-todo-edit-en-narrow.png') });
      await page.locator('#project-todo-input').fill('Reviewed private work');
      await page.locator('#project-todo-save').click();
    } else {
      await page.locator('#project-todo-cancel').click();
    }
  }
  const saved = await orkas.invoke<any>('projects.tasks.list', { projectId: pid });
  expect(saved.tasks).toHaveLength(1);
  expect(saved.tasks[0]).toMatchObject({ id: created.task.id, content: 'Reviewed private work' });
  for (const task of [created.task, global.task, saved.tasks[0]]) {
    expect(task).not.toHaveProperty('assignee_uid');
    expect(task).not.toHaveProperty('assignee_name');
  }
  expect(saved.tasks[0].owner_agent_id).toBeUndefined();
});

test('reads full to-do details with keyboard recovery and unchanged board geometry', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  const project = await orkas.invoke<any>('projects.create', { name: '阅读待办' });
  const pid = project.project.project_id;
  // The full content exceeds the viewport but must not enlarge its board card.
  const text = '核对完整说明\n第一段：保留换行，说明详细目标。\n第二段：' + '长文本'.repeat(1000) + '\n最后一行：<literal> & 保留原文';
  const created = await orkas.invoke<any>('projects.tasks.create', { projectId: pid, content: text });
  const global = await orkas.invoke<any>('projects.tasks.create', { content: text });
  const before = await orkas.invoke<any>('projects.tasks.list', { projectId: pid });
  await openSidebarEntry(page, '#todos-btn');
  for (const [scope, tid] of [['', global.task.id], [pid, created.task.id]]) {
    await page.locator(`#todos-content .todo-scope-chip[data-pid="${scope}"]`).click();
    const card = page.locator(`#todos-content .project-todo-item[data-tid="${tid}"]`);
    const title = card.locator('.project-todo-title');
    await expect(title).toHaveAttribute('aria-haspopup', 'dialog');
    const collapsedHeight = await card.evaluate(element => element.clientHeight);
    await title.click();
    const detail = page.locator('#todo-detail-overlay');
    await expect(detail.locator('#todo-detail-title')).toHaveText('核对完整说明');
    await expect(detail.locator('.todo-detail-description')).toContainText('最后一行：<literal> & 保留原文');
    expect(await card.evaluate(element => element.clientHeight)).toBe(collapsedHeight);
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/\bopen\b/);
    // The footer control keeps its original action without closing the content.
    const status = detail.locator('[data-action="todo-status"]');
    await status.scrollIntoViewIfNeeded();
    // Let the scroll event dismiss existing popups before the next gesture,
    // as when a reader scrolls down to the footer and then opens its menu.
    await status.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await status.click();
    await expect(page.locator('.context-menu-item')).toHaveCount(4);
    await expect(detail).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(detail).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await title.press('Space');
    await expect(detail).toBeVisible();
    await detail.locator('.todo-detail-scroll').evaluate(e => e.scrollTop = 200);
    const top = await detail.locator('.todo-detail-scroll').evaluate(e => e.scrollTop);
    await page.evaluate(async () => (window as any)._refreshGlobalTodos(''));
    await expect(detail).toBeVisible();
    expect(await detail.locator('.todo-detail-scroll').evaluate(e => e.scrollTop)).toBe(top);
    await page.keyboard.press('Escape');
    // Clicking card padding opens the same reading surface.
    await card.click({ position: { x: 3, y: 3 } });
    await expect(detail).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await page.evaluate(async (id) => (window as any).setView('project', id), pid);
  await page.locator('[data-project-tab="todo"]').click();
  const card = page.locator(`#project-todo-list .project-todo-item[data-tid="${created.task.id}"]`);
  const title = card.locator('.project-todo-title');
  const column = page.locator('#project-todo-list .todo-column.is-todo');
  const header = column.locator('.todo-column-head');
  const headerHeight = (await header.boundingBox())!.height;
  await title.click();
  const detail = page.locator('#todo-detail-overlay');
  await expect(detail).toBeVisible();
  expect((await header.boundingBox())!.height).toBeGreaterThanOrEqual(headerHeight - 1);
  const body = card.locator('..');
  await body.evaluate(element => { element.scrollTop = 0; });
  const [headerBox, bodyStart, cardStart] = await Promise.all([
    header.boundingBox(), body.boundingBox(), card.boundingBox(),
  ]);
  expect(bodyStart!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 1);
  expect(cardStart!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height);
  await page.evaluate(async (id) => (window as any)._loadProjectTodos(id), pid);
  await expect(detail).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('todo-reading-detail.png') });
  await detail.locator('.todo-detail-scroll').evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(detail.locator('.todo-detail-footer')).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('todo-reading-detail-end.png') });
  await page.keyboard.press('Escape');
  await expect(detail).toHaveCount(0);
  await card.hover();
  await card.locator('[data-action="todo-menu"]').click();
  await page.locator('.context-menu-item', { hasText: '编辑' }).click();
  await expect(page.locator('#project-todo-input')).toHaveValue(text);
  // Long content gets the room the dialog has: the field grows to the dialog's
  // height cap and scrolls inside, while the dialog itself does not scroll.
  const editorRoom = () => page.evaluate(() => {
    const dialog = document.querySelector('#todo-editor-modal .todo-editor-dialog') as HTMLElement;
    const field = document.getElementById('project-todo-input') as HTMLTextAreaElement;
    return {
      lines: Math.floor(field.clientHeight / parseFloat(getComputedStyle(field).lineHeight)),
      fieldScrolls: field.scrollHeight > field.clientHeight,
      dialogScrolls: dialog.scrollHeight > dialog.clientHeight + 1,
    };
  });
  const longRoom = await editorRoom();
  // The date/member fields consume real space; grow to the actual dialog cap
  // rather than assuming the previous form always had room for eight lines.
  expect(longRoom.lines).toBeGreaterThan(6);
  expect(await page.locator('#todo-editor-modal .todo-editor-dialog').evaluate(element =>
    Math.abs(element.getBoundingClientRect().height - parseFloat(getComputedStyle(element).maxHeight)) < 2,
  )).toBe(true);
  expect(longRoom).toMatchObject({ fieldScrolls: true, dialogScrolls: false });
  await expect(page.locator('#project-todo-cancel')).toBeInViewport();
  await expect(page.locator('#project-todo-save')).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('todo-editor-long.png') });
  await page.locator('#project-todo-cancel').click();
  // An empty field still offers six lines.
  await page.locator('#project-todo-add-btn').click();
  await expect(page.locator('#project-todo-input')).toHaveValue('');
  expect(await editorRoom()).toEqual({ lines: 6, fieldScrolls: false, dialogScrolls: false });
  await page.screenshot({ path: testInfo.outputPath('todo-editor-empty.png') });
  for (const width of [1024, 480]) {
    await page.setViewportSize({ width, height: 600 });
    expect((await editorRoom()).lines).toBeGreaterThanOrEqual(6);
    const inputBox = (await page.locator('#project-todo-composer').boundingBox())!;
    const fieldsBox = (await page.locator('#todo-editor-modal .todo-editor-field-grid').boundingBox())!;
    expect(inputBox.y + inputBox.height).toBeLessThanOrEqual(fieldsBox.y);
    await page.locator('#project-todo-cancel').scrollIntoViewIfNeeded();
    await expect(page.locator('#project-todo-cancel')).toBeInViewport();
    await expect(page.locator('#project-todo-save')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`todo-editor-short-${width}.png`) });
  }
  await page.locator('#project-todo-cancel').click();
  expect(await orkas.invoke('projects.tasks.list', { projectId: pid })).toEqual(before);
});

test('reads saved results and blockers in the reading detail on either board', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  await page.setViewportSize({ width: 1024, height: 720 });
  const { project } = await orkas.invoke<any>('projects.create', { name: '发布检查' });
  const pid = project.project_id;
  const { task } = await orkas.invoke<any>('projects.tasks.create', { projectId: pid, content: '核对发布清单' });
  const { task: blocked } = await orkas.invoke<any>('projects.tasks.create', { projectId: pid, content: '上传发布资料' });
  const result = '已核对 12 项，全部通过。\n核对记录 <v2> & 发布清单已归档。';
  await orkas.electronApp!.evaluate(async (_electron, { source, pid, tid, blockedId, result }) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = load(source + '/features/users.ts').getActiveUserId();
    const { updateTask } = load(source + '/features/project_tasks.ts');
    const saved = await updateTask(uid, pid, tid, { status: 'review', note: result, note_kind: 'result' });
    const blocker = await updateTask(uid, pid, blockedId, { note: '等待资料库访问权限', note_kind: 'blocker' });
    if (!saved.ok || !blocker.ok) throw new Error('Could not save the to-do note fixtures');
  }, { source: path.resolve(__dirname, '../../src/main'), pid, tid: task.id, blockedId: blocked.id, result });
  const before = await orkas.invoke('projects.tasks.list', { projectId: pid });

  await openSidebarEntry(page, '#todos-btn');
  await page.locator(`#todos-content .todo-scope-chip[data-pid="${pid}"]`).click();
  for (const scope of ['#todos-content', '#project-todo-list']) {
    if (scope === '#project-todo-list') {
      await page.evaluate(id => (window as any).setView('project', id), pid);
      await page.locator('[data-project-tab="todo"]').click();
    }
    const card = page.locator(`${scope} .project-todo-item[data-tid="${task.id}"]`);
    const title = card.getByRole('button', { name: '核对发布清单' });
    const detail = page.locator('#todo-detail-overlay');
    const note = detail.locator('.todo-detail-record');
    await expect(title).toBeVisible();
    await expect(detail).toHaveCount(0);
    await title.press('Enter');
    await expect(note).toBeVisible();
    await expect(note.locator('summary')).toHaveText('备注');
    await expect(note).toContainText('已核对 12 项，全部通过。');
    await expect(note).toContainText('核对记录 <v2> & 发布清单已归档。');
    await note.locator('summary').click();
    await expect(note.locator('.markdown-body')).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath(scope.slice(1) + '-result-zh.png') });
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);

    const blockedCard = page.locator(`${scope} .project-todo-item[data-tid="${blocked.id}"]`);
    await blockedCard.getByRole('button', { name: '上传发布资料' }).press('Enter');
    await expect(detail.locator('.todo-detail-record')).toContainText('等待资料库访问权限');
    await page.keyboard.press('Escape');
  }
  expect(await orkas.invoke('projects.tasks.list', { projectId: pid })).toEqual(before);
});

test('manages the same backlog from global and project boards without a duplicate project disclosure', async ({ orkas }, testInfo) => {
  test.setTimeout(180_000);
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  const alpha = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: '桌面应用' });
  const beta = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: '官网改版' });
  await orkas.invoke('projects.create', { name: '空项目' });
  const a = alpha.project.project_id;
  const b = beta.project.project_id;
  const availableAgents = await orkas.invoke<{ agents: Array<{ agent_id: string; name: string }> }>('agents.list', { summary: true });
  const agent = availableAgents.agents[0];
  expect(agent).toBeDefined();
  await orkas.invoke('projects.bindings.add', { projectId: a, kind: 'agent', id: agent.agent_id });
  for (const [projectId, title, status] of [
    [a, '设计项目看板', 'todo'], [a, '实现状态更新', 'progress'],
    [a, '检查空状态', 'review'], [a, '确认视觉规范', 'done'],
    [b, '整理首页文案', 'todo'], [b, '处理依赖阻塞', 'todo'], [b, '确认旧版页面', 'done'],
  ]) {
    await orkas.invoke('projects.tasks.create', { projectId, content: title, status });
  }
  const alphaTasks = await orkas.invoke<{ tasks: Array<{ id: string; content: string }> }>('projects.tasks.list', { projectId: a });
  const assignedTask = alphaTasks.tasks.find((task) => task.content === '设计项目看板')!;
  const completedTask = alphaTasks.tasks.find((task) => task.content === '确认视觉规范')!;
  await orkas.invoke('projects.tasks.update', {
    projectId: a,
    taskId: assignedTask.id,
    owner_agent: agent.name,
    owner_agent_id: agent.agent_id,
  });
  await openSidebarEntry(page, '#todos-btn');
  const content = page.locator('#todos-content');
  const header = page.locator('#panel-todos .project-detail-header');
  await expect(header.locator('.todo-page-actions')).toBeVisible();
  await expect(header.locator('.todo-page-description')).toHaveCount(0);
  await expect(page.locator('#todos-project-filter')).toHaveCount(0);
  await expect(page.locator('#todos-add-btn')).toHaveText('+创建');
  await expect(page.locator('#todos-add-btn')).toHaveClass(/btn-primary/);
  // Every scope with tasks gets a switcher chip; only the picked one paints a board.
  await expect(content.locator('.todo-scope-chip')).toHaveCount(2);
  await expect(content.locator('.todo-scope-chip[aria-pressed="true"]')).toHaveCount(1);
  await expect(content.getByText('空项目', { exact: true })).toHaveCount(0);
  await expect(content.getByText('查看项目', { exact: true })).toHaveCount(0);
  await content.locator(`.todo-scope-chip[data-pid="${a}"]`).click();
  await expect(content.locator('.todo-project-group')).toHaveCount(1);
  await expect(content.locator('.todo-project-group')).toHaveAttribute('data-pid', a);
  await expect(content.locator('.todo-project-head')).toHaveCount(0);
  await expect(content.locator('.todo-scope-actions .todo-project-add')).toHaveCount(0);
  await expect(content.locator('.todo-scope-actions .todo-scope-driver-toggle')).toHaveCount(1);
  await expect(content.locator('.todo-column-head [data-action="todo-menu"]')).toHaveCount(0);
  await expect(content.locator('.todo-column-head .todo-lane-add')).toHaveCount(4);
  await expect(content.locator('.project-todo-item [data-action="todo-menu"]')).toHaveCount(4);
  await expect(content.getByText('整理首页文案', { exact: true })).toHaveCount(0);
  await expect(page.locator('#todos-btn')).toHaveText('待办');
  await expect(page.locator('[data-project-tab="todo"]')).toHaveText('待办 0');
  const alphaGroup = content.locator(`.todo-project-group[data-pid="${a}"]`);
  await expect(alphaGroup.locator('.todo-column-head .todo-collapse')).toHaveText(['待处理1', '处理中1', '待确认1', '已完成1']);
  await expect(alphaGroup.locator('.todo-board')).toBeVisible();
  await expect(alphaGroup.locator('.todo-column-head .todo-disclosure-chevron')).toHaveCount(4);
  for (const status of ['todo', 'progress', 'review']) {
    await expect(alphaGroup.locator(`.todo-column.is-${status} .todo-collapse`)).toHaveAttribute('aria-expanded', 'true');
  }
  const doneToggle = alphaGroup.locator('.todo-column.is-done .todo-collapse');
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(alphaGroup.getByText('确认视觉规范', { exact: true })).toBeHidden();
  await doneToggle.focus();
  await page.keyboard.press('Space');
  await expect(alphaGroup.getByText('确认视觉规范', { exact: true })).toBeVisible();
  await content.locator(`.todo-scope-chip[data-pid="${b}"]`).click();
  await expect(content.getByText('整理首页文案', { exact: true })).toBeVisible();
  await content.locator(`.todo-scope-chip[data-pid="${a}"]`).click();
  await expect(alphaGroup.locator('.todo-board')).toBeVisible();
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'true');

  // The single page-level Create entry lets the user choose the target scope.
  await page.locator('#todos-add-btn').click();
  await page.locator('#project-todo-project .ai-select-trigger').click();
  await page.locator(`#project-todo-project-listbox .ai-select-item[data-value="${a}"]`).click();
  await expect(page.locator('#project-todo-project')).toHaveAttribute('data-value', a);
  await expect(page.locator('#project-todo-project .ai-select-trigger')).toBeEnabled();
  await page.locator('#project-todo-cancel').click();

  // Move precedes the Agent metadata; execution remains a separate action.
  const pendingCard = alphaGroup.locator('.project-todo-item', { hasText: '设计项目看板' });
  const [agentBox, statusBox] = await Promise.all([
    pendingCard.locator('.project-todo-assign').boundingBox(),
    pendingCard.locator('.project-todo-status-select').boundingBox(),
  ]);
  expect(agentBox).not.toBeNull();
  expect(statusBox).not.toBeNull();
  expect(statusBox!.y + statusBox!.height).toBeLessThanOrEqual(agentBox!.y);
  const pendingCardMenu = pendingCard.locator('[data-action="todo-menu"]');
  await page.locator('#panel-todos .project-detail-title').hover();
  await expect(pendingCardMenu).toHaveCSS('opacity', '1');
  await pendingCard.hover();
  await expect(pendingCardMenu).toHaveCSS('opacity', '1');
  await pendingCardMenu.click();
  const cardMenuItems = page.locator('.context-menu-item');
  await expect(cardMenuItems).toHaveText(['立即处理', '编辑', '转发到任务对话', '删除']);
  await expect(page.locator('.context-menu-icon, .context-menu-avatar, .context-menu-trailing-icon')).toHaveCount(0);
  await page.keyboard.press('Escape');
  const assignedChip = pendingCard.locator('.project-todo-assignee');
  const clearAssignment = assignedChip.locator('[data-action="todo-unassign"]');
  await expect(clearAssignment).toHaveCSS('opacity', '0');
  await assignedChip.hover();
  await expect(clearAssignment).toHaveCSS('opacity', '1');
  await clearAssignment.click();
  await expect(pendingCard.locator('.project-todo-assign')).toHaveClass(/is-empty/);
  await pendingCard.locator('.project-todo-assign').click();
  const agentOption = page.getByRole('option', { name: agent.name, exact: true });
  await expect(agentOption.locator('.ai-select-option-icon')).toHaveCount(1);
  await agentOption.click();
  await expect(pendingCard.locator('.project-todo-assign')).toContainText(agent.name);
  await pendingCard.locator('.project-todo-assign').click();
  const selectedAgentOption = page.getByRole('option', { name: agent.name, exact: true, selected: true });
  const selectedAgentCheck = selectedAgentOption.locator('.ai-select-check');
  await expect(selectedAgentOption.locator('.ai-select-option-icon')).toHaveCount(1);
  await expect(selectedAgentCheck).toBeVisible();
  const [selectedAgentLabelBox, selectedAgentCheckBox] = await Promise.all([
    selectedAgentOption.getByText(agent.name, { exact: true }).boundingBox(),
    selectedAgentCheck.boundingBox(),
  ]);
  expect(selectedAgentLabelBox).not.toBeNull();
  expect(selectedAgentCheckBox).not.toBeNull();
  expect(selectedAgentLabelBox!.x).toBeLessThan(selectedAgentCheckBox!.x);
  const selectedAgentColors = await selectedAgentCheck.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--primary-text)';
    document.body.appendChild(probe);
    const result = { check: getComputedStyle(element).color, primary: getComputedStyle(probe).color };
    probe.remove();
    return result;
  });
  expect(selectedAgentColors.check).toBe(selectedAgentColors.primary);
  await page.keyboard.press('Escape');
  await expect(alphaGroup.locator('.todo-column.is-progress .todo-column-head .todo-status-icon')).toHaveCSS('animation-name', 'none');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath('todos-by-project.png') });
  // Narrow desktop windows reach later status groups with vertical scrolling.
  await page.setViewportSize({ width: 1024, height: 768 });
  await alphaGroup.getByText('确认视觉规范', { exact: true }).scrollIntoViewIfNeeded();
  await expect(alphaGroup.getByText('确认视觉规范', { exact: true })).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });

  // Status grouping defaults to an account-level to-do even after selecting a
  // project. Dropped files use the same path as the composer's + button.
  await page.locator('[data-todo-group="status"]').click();
  await page.locator('#todos-add-btn').click();
  await expect(page.locator('#project-todo-project')).toHaveAttribute('data-value', '');
  await expect(page.locator('#project-todo-project .ai-select-label')).toHaveText('全局');
  await expect(page.locator('#project-todo-agent .ai-select-trigger')).toBeEnabled();
  await expect(page.locator('#project-todo-close')).toHaveCount(0);
  await expect(page.locator('.todo-editor-content-field > span')).toHaveText('具体内容');
  await expect(page.locator('#project-todo-detail')).toHaveCount(0);
  await expect(page.locator('#project-todo-attach-btn')).toHaveText('+');
  const [editorTitleBox, editorComposerBox] = await Promise.all([
    page.locator('#project-todo-editor-title').boundingBox(),
    page.locator('#project-todo-composer').boundingBox(),
  ]);
  expect(editorTitleBox).not.toBeNull();
  expect(editorComposerBox).not.toBeNull();
  expect(Math.abs(editorTitleBox!.x - editorComposerBox!.x)).toBeLessThan(1);
  await page.locator('#project-todo-composer').evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['global attachment'], 'global-notes.txt', { type: 'text/plain' }));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
  });
  const droppedAttachment = page.locator('#project-todo-attachments .chat-attach-chip');
  await expect(droppedAttachment).toContainText('global-notes.txt');
  await expect(droppedAttachment).not.toHaveClass(/is-uploading/);
  await page.locator('#project-todo-input').fill('全局跟进发票');
  await page.locator('#project-todo-status .ai-select-trigger').click();
  await page.locator('#project-todo-status-listbox .ai-select-item[data-value="todo"]').click();
  await page.screenshot({ path: testInfo.outputPath('todo-editor.png') });
  await page.locator('#project-todo-save').click();
  await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/\bopen\b/);
  const globalSaved = await orkas.invoke<{ tasks: Array<{ id: string; content: string; detail?: string; status: string; attachments?: string[] }> }>('projects.tasks.list', {});
  const globalTask = globalSaved.tasks.find((task) => task.content === '全局跟进发票')!;
  expect(globalTask).toMatchObject({
    status: 'todo',
    attachments: ['global-notes.txt'],
  });
  expect(globalTask.detail).toBeUndefined();
  await page.locator('[data-todo-group="project"]').click();
  await expect(content.locator('.todo-scope-chip')).toHaveCount(3);
  await content.locator('.todo-scope-chip[data-pid=""]').click();
  await expect(content.locator('.todo-project-group')).toHaveCount(1);
  const globalGroup = content.locator('.todo-project-group[data-pid=""]');
  await expect(globalGroup).toContainText('全局跟进发票');
  await expect(content.locator('.todo-scope-row .todo-scope-driver-toggle[data-pid=""]')).toBeVisible();
  await expect(globalGroup.locator('.todo-column.is-progress .todo-column-empty')).toHaveCSS('text-align', 'center');
  await expect(globalGroup.locator('.todo-board')).toBeVisible();
  await content.locator(`.todo-scope-chip[data-pid="${a}"]`).click();
  await expect(alphaGroup.locator('.todo-board')).toBeVisible();
  await content.locator('.todo-scope-chip[data-pid=""]').click();
  await expect(globalGroup.locator('.todo-board')).toBeVisible();

  // The same editor can still opt into a project explicitly.
  await page.locator('#todos-add-btn').click();
  await page.locator('#project-todo-project .ai-select-trigger').click();
  await page.locator(`#project-todo-project-listbox .ai-select-item[data-value="${b}"]`).click();
  await page.locator('#project-todo-input').fill('完善价格页');
  await page.locator('#project-todo-status .ai-select-trigger').click();
  await page.locator('#project-todo-status-listbox .ai-select-item[data-value="review"]').click();
  await page.locator('#project-todo-save').click();
  await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/\bopen\b/);
  const saved = await orkas.invoke<{ tasks: Array<{ id: string; content: string; detail?: string; status: string }> }>('projects.tasks.list', { projectId: b });
  const created = saved.tasks.find((task) => task.content === '完善价格页')!;
  expect(created).toMatchObject({ status: 'review' });
  expect(created.detail).toBeUndefined();
  const otherProject = await orkas.invoke<{ tasks: Array<{ content: string }> }>('projects.tasks.list', { projectId: a });
  expect(otherProject.tasks.some((task) => task.content === '完善价格页')).toBe(false);
  expect(saved.tasks.some((task) => task.content === '全局跟进发票')).toBe(false);

  await page.locator('[data-todo-group="status"]').click();
  await expect(content.locator(':scope > .todo-board > .todo-column')).toHaveCount(4);
  await expect(content.locator('.todo-project-group')).toHaveCount(0);
  await expect(content.locator('.todo-driver-bar')).toBeVisible();
  await expect(content.locator('.todo-driver-bar .todo-scope-driver-toggle')).toHaveCount(3);
  await expect(content.locator('.todo-driver-bar .todo-scope-driver-toggle[data-pid=""] .todo-driver-scope-icon')).toHaveCount(1);
  const task = content.locator(`.project-todo-item[data-tid="${created.id}"]`);
  await expect(task.locator('.todo-card-project')).toHaveText('官网改版');
  await expect(task.locator('.todo-card-project-icon')).toHaveCount(1);
  const projectColor = await task.locator('.todo-card-project').evaluate((element) => getComputedStyle(element).color);
  const ordinaryMetaColor = await task.locator('.project-todo-status-select').evaluate((element) => getComputedStyle(element).color);
  expect(projectColor).toBe(ordinaryMetaColor);
  const completedCard = content.locator(`.project-todo-item[data-tid="${completedTask.id}"]`);
  const completedTitleColor = await completedCard.locator('.project-todo-title')
    .evaluate((element) => getComputedStyle(element).color);
  // Completed work uses the secondary text tier rather than active-work emphasis.
  const secondaryTextColor = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--text-2)';
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  expect(completedTitleColor).toBe(secondaryTextColor);
  // Project and Move have their own rows; Agent and responsibility wrap together.
  await expect(task.locator('.todo-card-project')).toBeVisible();
  await expect(task.locator('.todo-card-top [data-action="todo-status"]')).toBeVisible();
  const metadata = await task.locator('.todo-card-meta').evaluate((element) => {
    const box = (node: Element) => {
      const rect = node.getBoundingClientRect();
      return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom, height: rect.height };
    };
    return {
      bounds: box(element),
      controls: Array.from(element.querySelectorAll('.project-todo-assign')).map(box),
    };
  });
  expect(metadata.controls).toHaveLength(1);
  for (const control of metadata.controls) {
    expect(control.height).toBeGreaterThan(0);
    expect(control.x).toBeGreaterThanOrEqual(metadata.bounds.x - 1);
    expect(control.right).toBeLessThanOrEqual(metadata.bounds.right + 1);
    expect(control.y).toBeGreaterThanOrEqual(metadata.bounds.y - 1);
    expect(control.bottom).toBeLessThanOrEqual(metadata.bounds.bottom + 1);
  }
  expect(metadata.bounds.height).toBeLessThanOrEqual(3 * Math.max(...metadata.controls.map(control => control.height)) + 24);
  for (let index = 1; index < metadata.controls.length; index++) {
    const previous = metadata.controls[index - 1], current = metadata.controls[index];
    if (Math.abs(current.y - previous.y) < 4) expect(current.x).toBeGreaterThanOrEqual(previous.right);
    else expect(current.y).toBeGreaterThanOrEqual(previous.bottom);
  }
  const globalCard = content.locator(`.project-todo-item[data-tid="${globalTask.id}"]`);
  await expect(globalCard).toHaveAttribute('data-todo-scope', 'global');
  await expect(globalCard.locator('span.todo-card-project')).toHaveText('全局');
  await expect(globalCard.locator('.todo-card-project-icon')).toHaveCount(1);
  await expect(globalCard.locator('button.todo-card-project')).toHaveCount(0);
  await task.hover();
  await task.locator('[data-action="todo-status"]').click();
  const selectedStatusOption = page.locator('.context-menu-item', { hasText: '待确认' });
  const selectedStatusCheck = selectedStatusOption.locator('.context-menu-trailing-icon');
  await expect(selectedStatusOption.locator('.context-menu-icon')).toHaveCount(0);
  await expect(selectedStatusCheck).toHaveCount(1);
  const [selectedStatusLabelBox, selectedStatusCheckBox] = await Promise.all([
    selectedStatusOption.locator('.context-menu-label').boundingBox(),
    selectedStatusCheck.boundingBox(),
  ]);
  expect(selectedStatusLabelBox).not.toBeNull();
  expect(selectedStatusCheckBox).not.toBeNull();
  expect(selectedStatusLabelBox!.x).toBeLessThan(selectedStatusCheckBox!.x);
  expect(await selectedStatusCheck.evaluate((element) => getComputedStyle(element).color))
    .toBe(selectedAgentColors.primary);
  await page.locator('.context-menu-item', { hasText: '处理中' }).click();
  await expect(content.locator('.todo-column.is-progress').getByText('完善价格页', { exact: true })).toBeVisible();
  // The global completed group starts collapsed independently of project grouping.
  await expect(content.locator('.todo-column.is-done .todo-collapse')).toHaveAttribute('aria-expanded', 'false');
  await expect(content.getByText('处理依赖阻塞', { exact: true })).toBeVisible();
  await content.locator('.todo-column.is-done .todo-collapse').click();
  await expect(content.getByText('确认旧版页面', { exact: true })).toBeVisible();
  // A write from another entry point must reach the open page via the normal
  // tasks-changed push, without revisiting the tab or manually reloading.
  const pushed = await orkas.invoke<{ task: { id: string } }>('projects.tasks.create', {
    projectId: b, content: '后台同步待办', status: 'todo',
  });
  await expect(content.getByText('后台同步待办', { exact: true })).toBeVisible();
  await orkas.invoke('projects.tasks.delete', { projectId: b, taskId: pushed.task.id });
  await expect(content.getByText('后台同步待办', { exact: true })).toHaveCount(0);

  // Enable auto-advance from the global board once the project has no actionable tasks.
  const beforeDriver = await orkas.invoke<{ tasks: Array<{ id: string; status: string }> }>('projects.tasks.list', { projectId: b });
  const actionable = beforeDriver.tasks.filter((item) => item.status === 'todo' || item.status === 'blocked');
  for (const item of actionable) {
    await orkas.invoke('projects.tasks.update', { projectId: b, taskId: item.id, status: 'review' });
  }
  for (const item of actionable) {
    await expect(content.locator(`.todo-column.is-review .project-todo-item[data-tid="${item.id}"]`)).toBeVisible();
  }
  const autoAdvance = content.locator(`.todo-driver-bar .todo-scope-driver-toggle[data-pid="${b}"]`);
  await expect(autoAdvance).toHaveAttribute('aria-pressed', 'false');
  await autoAdvance.click();
  await expect(autoAdvance).toHaveAttribute('aria-pressed', 'true');
  const driver = await orkas.invoke<{ config: { enabled: boolean } }>('projects.driver.get', { projectId: b });
  expect(driver.config.enabled).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath('global-todos.png') });
  const globalCardStyle = await task.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      padding: style.padding,
      borderRadius: style.borderRadius,
      backgroundColor: style.backgroundColor,
      boxShadow: style.boxShadow,
    };
  });
  await task.locator('.todo-card-project').click();
  await expect(page.locator('#project-detail-title')).toHaveText('官网改版');
  const todoTabCount = page.locator('[data-project-tab="todo"] .project-detail-tab-count');
  await expect(todoTabCount).toHaveText('4');
  await expect(page.locator('#project-chat-input')).toBeVisible();
  await expect(page.locator('.project-detail-side')).toBeVisible();
  await expect(page.locator('#project-todo-owner-filter')).toHaveCount(0);
  await expect(page.locator('#project-todo-add-btn')).toHaveText('+创建');
  await expect(page.locator('#project-todo-add-btn')).not.toHaveClass(/btn-primary/);
  await expect(page.locator('#project-driver-toggle')).toBeVisible();
  await expect(page.locator('#project-driver-toggle')).toHaveAttribute('aria-pressed', 'true');
  const projectList = page.locator('#project-todo-list');
  const projectBoard = projectList.locator(':scope > .todo-board');
  const [listBox, boardBox] = await Promise.all([projectList.boundingBox(), projectBoard.boundingBox()]);
  expect(listBox).not.toBeNull();
  expect(boardBox).not.toBeNull();
  expect(boardBox!.x).toBeGreaterThanOrEqual(listBox!.x - 1);
  expect(boardBox!.x + boardBox!.width).toBeLessThanOrEqual(listBox!.x + listBox!.width + 1);
  // Status groups span the list and remain in workflow order when folded.
  const projectLanes = await projectBoard.evaluate((board) => Array.from(board.children).map((lane) => {
    const box = lane.getBoundingClientRect();
    return { status: (lane as HTMLElement).dataset.status, top: Math.round(box.top), width: Math.round(box.width) };
  }));
  expect(projectLanes.map((lane) => lane.status)).toEqual(['todo', 'progress', 'review', 'done']);
  expect(new Set(projectLanes.map((lane) => lane.top)).size).toBe(4);
  expect(Math.min(...projectLanes.map((lane) => lane.width))).toBeGreaterThanOrEqual(240);
  const projectCard = projectList.locator(`.project-todo-item[data-tid="${created.id}"]`);
  await expect(projectList.locator('.todo-column.is-progress').getByText('完善价格页', { exact: true })).toBeVisible();
  await expect(projectList.getByText('设计项目看板', { exact: true })).toHaveCount(0);
  const projectCardStyle = await projectCard.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      padding: style.padding,
      borderRadius: style.borderRadius,
      backgroundColor: style.backgroundColor,
      boxShadow: style.boxShadow,
    };
  });
  expect(projectCardStyle).toEqual(globalCardStyle);
  await page.setViewportSize({ width: 1024, height: 768 });
  const narrowGeometry = await projectBoard.evaluate((board) => {
    const list = board.parentElement!;
    const last = board.lastElementChild!;
    board.scrollLeft = board.scrollWidth;
    return {
      listRight: list.getBoundingClientRect().right,
      boardRight: board.getBoundingClientRect().right,
      lastRight: last.getBoundingClientRect().right,
      rows: new Set(Array.from(board.children).map((lane) => Math.round(lane.getBoundingClientRect().top))).size,
      boardOverflow: board.scrollWidth - board.clientWidth,
    };
  });
  expect(narrowGeometry.boardRight).toBeLessThanOrEqual(narrowGeometry.listRight + 1);
  expect(narrowGeometry.lastRight).toBeLessThanOrEqual(narrowGeometry.boardRight + 1);
  expect(narrowGeometry.rows).toBe(4);
  expect(narrowGeometry.boardOverflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  // Counts include completed/legacy tasks and reconcile external writes even
  // while the user is on a different project tab.
  await page.locator('[data-project-tab="tasks"]').click();
  const counted = await orkas.invoke<{ task: { id: string } }>('projects.tasks.create', {
    projectId: b, content: '核对待办总数', status: 'review',
  });
  await expect(todoTabCount).toHaveText('5');
  await orkas.invoke('projects.tasks.update', { projectId: b, taskId: counted.task.id, status: 'done' });
  await expect(todoTabCount).toHaveText('5');
  await orkas.invoke('projects.tasks.delete', { projectId: b, taskId: counted.task.id });
  await expect(todoTabCount).toHaveText('4');
  await page.locator('[data-project-tab="todo"]').click();
  await page.screenshot({ path: testInfo.outputPath('project-todos.png') });
  const editedCard = projectList.locator('.project-todo-item', { hasText: '完善价格页' });
  await editedCard.hover();
  await editedCard.locator('[data-action="todo-menu"]').click();
  await page.locator('.context-menu-item', { hasText: '编辑' }).click();
  await page.locator('#project-todo-input').fill('完善价格页与导航');
  await page.locator('#project-todo-save').click();
  await openSidebarEntry(page, '#todos-btn');
  await expect(content.getByText('完善价格页与导航', { exact: true })).toBeVisible();

  // Reopening the app reads persisted tasks and restores default disclosure states.
  const reloaded = await orkas.relaunch();
  await openSidebarEntry(reloaded, '#todos-btn');
  await expect(reloaded.locator('[data-todo-group="status"]')).toHaveAttribute('aria-pressed', 'true');
  // Grouping is remembered; choose Project before using its scope chips.
  await expect(reloaded.locator('#todos-content').getByText('全局跟进发票', { exact: true })).toBeVisible();
  await reloaded.locator('[data-todo-group="project"]').click();
  await expect(reloaded.locator('[data-todo-group="project"]')).toHaveAttribute('aria-pressed', 'true');
  await reloaded.locator(`#todos-content .todo-scope-chip[data-pid="${b}"]`).click();
  await expect(reloaded.locator('#todos-content').getByText('完善价格页与导航', { exact: true })).toBeVisible();
  await expect(reloaded.locator('#todos-content .todo-column.is-done .todo-collapse').first()).toHaveAttribute('aria-expanded', 'false');
  await expect(reloaded.locator('#todos-project-filter')).toHaveCount(0);
  await expect(reloaded.locator('#todos-content').getByText('空项目', { exact: true })).toHaveCount(0);
  const removed = reloaded.locator(`#todos-content .project-todo-item[data-tid="${created.id}"]`);
  await orkas.invoke('projects.tasks.delete', { projectId: b, taskId: created.id });
  await expect(removed).toHaveCount(0);
  const final = await orkas.invoke<{ tasks: Array<{ id: string }> }>('projects.tasks.list', { projectId: b });
  expect(final.tasks.some((item) => item.id === created.id)).toBe(false);
});

test('keeps healthy to-dos visible when another project cannot load and retries only that project', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('en'));
  await page.setViewportSize({ width: 1440, height: 900 });
  const { project: healthy } = await orkas.invoke<any>('projects.create', { name: 'Available project' });
  const { project: unavailable } = await orkas.invoke<any>('projects.create', { name: 'Temporarily unavailable project' });
  const { task: first } = await orkas.invoke<any>('projects.tasks.create', { projectId: healthy.project_id, content: 'Review the available draft' });
  const { task: second } = await orkas.invoke<any>('projects.tasks.create', { projectId: unavailable.project_id, content: 'Check the other draft' });
  await orkas.electronApp!.evaluate(({ ipcMain }, failedId) => {
    const channel = 'orkas.invoke';
    const original = (ipcMain as any)._invokeHandlers.get(channel);
    if (typeof original !== 'function') throw new Error('Native invoke transport is unavailable');
    const probe = { fail: true, reads: [] as string[], restore() { ipcMain.removeHandler(channel); ipcMain.handle(channel, original); } };
    (globalThis as any).todoReadProbe = probe;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, request) => {
      if (request?.channel === 'projects.tasks.list') {
        const pid = request.payload?.projectId || '';
        probe.reads.push(pid);
        if (pid === failedId && probe.fail) return { ok: false, error: 'load_failed' };
      }
      return original(event, request);
    });
  }, unavailable.project_id);
  try {
    await openSidebarEntry(page, '#todos-btn');
    const host = page.locator('#todos-content');
    const error = page.locator('#todos-error');
    const availableCard = host.locator(`.project-todo-item[data-tid="${first.id}"]`);
    const unavailableCard = host.locator(`.project-todo-item[data-tid="${second.id}"]`);
    await expect(error).toBeVisible();
    await expect(error).toContainText(unavailable.name);
    await expect(availableCard).toBeVisible();
    await expect(unavailableCard).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('partial-backlog-en.png') });
    await page.setViewportSize({ width: 1024, height: 720 });
    await page.evaluate(() => (window as any).setLang('zh'));
    await expect(error).toContainText(unavailable.name);
    await expect(page.locator('#todos-retry')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('partial-backlog-zh.png') });
    await orkas.electronApp!.evaluate(() => {
      const probe = (globalThis as any).todoReadProbe;
      probe.fail = false;
      probe.reads.length = 0;
    });
    await page.locator('#todos-retry').click();
    await expect(error).toBeHidden();
    await expect(availableCard).toBeVisible();
    await host.locator(`.todo-scope-chip[data-pid="${unavailable.project_id}"]`).click();
    await expect(unavailableCard).toBeVisible();
    expect(await orkas.electronApp!.evaluate(() => (globalThis as any).todoReadProbe.reads)).toEqual([unavailable.project_id]);
  } finally {
    await orkas.electronApp!.evaluate(() => (globalThis as any).todoReadProbe.restore());
  }
});

test('starts two independent to-dos and keeps the latest selection after a late start receipt', async ({ modelOrkas: orkas }) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('en'));
  const { agent } = await orkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
    name: 'BoardAssistant', category: 'general',
  });
  const createTodo = async (content: string) => (await orkas.invoke<{ task: { id: string } }>('projects.tasks.create', {
    content, owner_agent_id: agent.agent_id,
  })).task.id;
  const first = await createTodo('Check the release checklist');
  const second = await createTodo('Summarize customer feedback');
  await openSidebarEntry(page, '#todos-btn');
  await expect(page.locator(`#todos-content .project-todo-item[data-tid="${first}"]`)).toBeVisible();
  await page.evaluate(() => {
    const w = window as any;
    const run = w._runTodoTask;
    w.settledTodoStarts = [];
    w._runTodoTask = async (id: string, context: unknown) => {
      try { await run(id, context); }
      finally { w.settledTodoStarts.push(id); }
    };
  });
  // Hold only A's real reply. Both starts still use production admission and persistence.
  await orkas.electronApp!.evaluate(({ ipcMain }, firstId) => {
    const channel = 'orkas.invoke';
    const original = (ipcMain as any)._invokeHandlers.get(channel);
    if (typeof original !== 'function') throw new Error('Native invoke transport is unavailable');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const state = { calls: [] as string[], release,
      restore() { release(); ipcMain.removeHandler(channel); ipcMain.handle(channel, original); },
    };
    (globalThis as any).todoStartsProbe = state;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, request) => {
      if (request?.channel !== 'projects.tasks.run') return original(event, request);
      state.calls.push(request.payload.taskId);
      const response = await original(event, request);
      if (request.payload.taskId === firstId && response?.ok) {
        await gate;
      }
      return response;
    });
  }, first);
  try {
    const readTodos = async () => (await orkas.invoke<{
      tasks: Array<{ id: string; status: string; origin_cid: string }>;
    }>('projects.tasks.list')).tasks;
    const openAction = async (taskId: string) => {
      const card = page.locator(`#todos-content .project-todo-item[data-tid="${taskId}"]`);
      await card.hover();
      await card.locator('[data-action="todo-menu"]').click();
      return page.locator('.context-menu-item').filter({ hasText: /^Process now$/ });
    };
    await (await openAction(first)).click();
    await expect.poll(async () => (await readTodos()).find(task => task.id === first)).toMatchObject({
      status: 'progress', origin_cid: expect.any(String),
    });
    const repeated = await openAction(first);
    const duplicateDisabled = await repeated.isDisabled();
    await page.keyboard.press('Escape');
    await (await openAction(second)).click();
    await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);

    const tasks = await readTodos();
    const firstRun = tasks.find(task => task.id === first)!;
    const secondRun = tasks.find(task => task.id === second)!;
    expect(firstRun).toMatchObject({ status: 'progress', origin_cid: expect.any(String) });
    expect(secondRun).toMatchObject({ status: 'progress', origin_cid: expect.any(String) });
    expect(secondRun.origin_cid).not.toBe(firstRun.origin_cid);
    expect(duplicateDisabled).toBe(true);
    const selected = page.locator('#conversation-list .conv-item.active');
    await expect(selected).toHaveAttribute('data-cid', secondRun.origin_cid);
    await orkas.electronApp!.evaluate(() => (globalThis as any).todoStartsProbe.release());
    await expect.poll(() => page.evaluate(() => (window as any).settledTodoStarts)).toEqual([second, first]);
    await expect(selected).toHaveAttribute('data-cid', secondRun.origin_cid);
    expect(await orkas.electronApp!.evaluate(() => (globalThis as any).todoStartsProbe.calls)).toEqual([first, second]);
    const reply = 'Hello from the local E2E model.';
    await expect.poll(() => Promise.all([firstRun, secondRun].map(async run => {
      const { history } = await orkas.invoke<{ history: Array<{ from: string; text: string }> }>(
        'conversations.history', { cid: run.origin_cid, limit: 10 },
      );
      return history.some(message => message.from === agent.agent_id && message.text.includes(reply));
    }))).toEqual([true, true]);
    await expect(page.locator('#chat-history').getByText(reply, { exact: true })).toBeVisible();
  } finally {
    await orkas.electronApp!.evaluate(() => (globalThis as any).todoStartsProbe.restore());
  }
});

test('processes an assigned Codex todo from card and detail with one execution and no Commander panel', async ({ cliOrkas: orkas }) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('en'));
  const { agent } = await orkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
    name: 'AssignedCodex', category: 'general', runtime: { kind: 'cli', cli: 'codex' },
  });
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Codex assignment' });
  const pid = project.project_id;
  await orkas.invoke('projects.bindings.add', { projectId: pid, kind: 'agent', id: agent.agent_id });

  for (const running of [false, true]) {
    // The existing CLI fixture holds this second turn open until stopped,
    // allowing us to inspect the panel while execution is actually running.
    const content = running ? 'E2E_CODEX_SEND_NOW_ACTIVE assigned todo' : 'Inspect the assigned project';
    const { task } = await orkas.invoke<{ task: { id: string } }>('projects.tasks.create', {
      projectId: pid, content, owner_agent_id: agent.agent_id,
    });
    await openSidebarEntry(page, '#todos-btn');
    const card = page.locator('#todos-content .project-todo-item', { hasText: content });
    await expect(card.locator('[data-action="todo-conversation"]')).toHaveCount(0);
    if (running) {
      await card.hover();
      await card.locator('[data-action="todo-menu"]').click();
      await page.locator('.context-menu-item', { hasText: 'Process now' }).click();
    } else {
      await card.locator('.project-todo-title').click();
      await page.locator('#todo-detail-overlay [data-action="todo-run"]').click();
    }
    await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
    await expect.poll(() => orkas.readCliState().invocations.filter((item) => item.prompt.includes(content)).length).toBe(1);
    const { tasks } = await orkas.invoke<{ tasks: Array<{ id: string; origin_cid?: string; status: string }> }>('projects.tasks.list', { projectId: pid });
    const started = tasks.find((item) => item.id === task.id)!;
    expect(started.status).toBe('progress');
    expect(started.origin_cid).toBeTruthy();
    const cid = started.origin_cid!;
    const execution = await orkas.invoke<{ tasks: Array<{ assignee: string; created_by: string; status: string; parent_task_id?: string }> }>('groupChat.tasks.list', { cid });
    expect(execution.tasks).toHaveLength(1);
    expect(execution.tasks[0]).toMatchObject({ assignee: agent.agent_id, created_by: 'user' });
    expect(execution.tasks[0].parent_task_id).toBeFalsy();
    await expect(page.locator('#chat-task-board')).toBeHidden();
    const invocation = orkas.readCliState().invocations.find((item) => item.prompt.includes(content))!;
    expect(invocation.cli).toBe('codex');
    expect(invocation.prompt).toContain('Complete and verify the work');
    expect(invocation.prompt).not.toContain('Act as the project Commander');
    if (running) {
      expect(execution.tasks[0].status).toBe('running');
      await orkas.invoke('groupChat.abort', { cid });
      await expect.poll(async () => {
        const current = await orkas.invoke<{ tasks: Array<{ status: string }> }>('groupChat.tasks.list', { cid });
        return current.tasks.every((item) => item.status !== 'running' && item.status !== 'queued');
      }).toBe(true);
    } else {
      await expect(page.locator('#chat-history')).toContainText('E2E_CODEX_DEFAULT_OK');
    }
    const history = await orkas.invoke<{ history: Array<{ from: string; to?: string[] }> }>('conversations.history', { cid, limit: 20 });
    expect(history.history.find((message) => message.from === 'user')?.to).toEqual([agent.agent_id]);
    expect(history.history.some((message) => message.from === 'commander')).toBe(false);
    await openSidebarEntry(page, '#todos-btn');
    await card.locator('.project-todo-title').click();
    await page.locator('#todo-detail-overlay [data-action="todo-conversation"]').click();
    await expect(page.locator('#chat-history')).toContainText(content);
    expect(orkas.readCliState().invocations.filter((item) => item.prompt.includes(content))).toHaveLength(1);
  }
});

test('assigns global and project todos in the editor and keeps cards and saved owners in sync', async ({ modelOrkas: orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  const { agents } = await orkas.invoke<{ agents: Array<{ agent_id: string; name: string; enabled: boolean }> }>('agents.list', { summary: true });
  const agent = agents.find((a) => a.enabled !== false)!;
  expect(agent).toBeDefined();
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Assignment project' });
  const pid = project.project_id;
  await orkas.invoke('projects.bindings.add', { projectId: pid, kind: 'agent', id: agent.agent_id });
  await openSidebarEntry(page, '#todos-btn');
  const agentControl = page.locator('#project-todo-agent');
  const chooseAgent = async (value: string) => {
    await expect(agentControl.locator('.ai-select-trigger')).toBeEnabled();
    await agentControl.locator('.ai-select-trigger').click();
    await page.locator(`#project-todo-agent-listbox .ai-select-item[data-value="${value}"]`).click();
  };
  for (const scope of ['', pid]) {
    await page.locator('#todos-add-btn').click();
    if (scope) {
      await page.locator('#project-todo-project .ai-select-trigger').click();
      await page.locator(`#project-todo-project-listbox .ai-select-item[data-value="${scope}"]`).click();
    }
    await chooseAgent(agent.agent_id);
    const title = scope ? 'Project assigned task' : 'Global assigned task';
    await page.locator('#project-todo-input').fill(title);
    if (!scope) await page.screenshot({ path: testInfo.outputPath('todo-agent-editor.png') });
    await page.locator('#project-todo-save').click();
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/open/);
    // The by-project view paints one scope at a time; focus the one just written to.
    await page.locator(`#todos-content .todo-scope-chip[data-pid="${scope}"]`).click();
    const card = page.locator('#todos-content .project-todo-item', { hasText: title });
    await expect(card.locator('.project-todo-assign')).toContainText(agent.name);
    let tasks = await orkas.invoke<{ tasks: any[] }>('projects.tasks.list', { projectId: scope });
    expect(tasks.tasks.find((t) => t.content === title)).toMatchObject({ owner_agent_id: agent.agent_id, owner_agent: agent.name });
    await card.hover();
    await card.locator('[data-action="todo-menu"]').click();
    await page.locator('.context-menu-item', { hasText: '编辑' }).click();
    await expect(agentControl).toHaveAttribute('data-value', agent.agent_id);
    await chooseAgent('');
    await page.locator('#project-todo-save').click();
    await expect(card.locator('.project-todo-assign')).toHaveClass(/is-empty/);
    tasks = await orkas.invoke<{ tasks: any[] }>('projects.tasks.list', { projectId: scope });
    expect(tasks.tasks.find((t) => t.content === title)).not.toHaveProperty('owner_agent_id');
    {
      await card.locator('.project-todo-assign').click();
      await page.getByRole('option', { name: agent.name, exact: true }).click();
      await expect(card.locator('.project-todo-assign')).toContainText(agent.name);
      const assigned = await orkas.invoke<{ tasks: any[] }>('projects.tasks.list', { projectId: scope });
      const task = assigned.tasks.find((t) => t.content === title);
      orkas.setModelTextReplies(['Assignment received']);
      const result = await orkas.invoke<{ ok: boolean; cid: string }>('projects.tasks.run', { projectId: scope, taskId: task.id });
      expect(result.ok).toBe(true);
      const history = await orkas.invoke<{ history: any[] }>('conversations.history', { cid: result.cid, limit: 20 });
      expect(history.history.find((message) => message.from === 'user')?.to).toEqual([agent.agent_id]);
      await expect.poll(async () => {
        const messages = await orkas.invoke<{ history: any[] }>('conversations.history', { cid: result.cid, limit: 20 });
        return messages.history.some((message) => message.from === agent.agent_id && message.text.includes('Assignment received'));
      }).toBe(true);
      const finished = await orkas.invoke<{ history: any[] }>('conversations.history', { cid: result.cid, limit: 20 });
      expect(finished.history.some((message) => message.from === 'commander')).toBe(false);
      await expect.poll(async () => (await orkas.invoke<{ processing: boolean }>(
        'groupChat.runtimeStatus', { cid: result.cid },
      )).processing).toBe(false);

      // Clear the designated Agent and process the existing to-do through the
      // board. The old conversation and reply survive, but the next user turn
      // goes to Commander rather than the previous Agent.
      await openSidebarEntry(page, '#todos-btn');
      await page.locator(`#todos-content .todo-scope-chip[data-pid="${scope}"]`).click();
      await card.hover();
      await card.locator('[data-action="todo-menu"]').click();
      await page.locator('.context-menu-item', { hasText: '编辑' }).click();
      await chooseAgent('');
      await page.locator('#project-todo-save').click();
      await expect(card.locator('.project-todo-assign')).toHaveClass(/is-empty/);
      orkas.setModelTextReplies(['Commander received the task']);
      await card.hover();
      await card.locator('[data-action="todo-menu"]').click();
      await page.locator('.context-menu-item', { hasText: '立即处理' }).click();
      await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
      await expect.poll(async () => {
        const { history } = await orkas.invoke<{ history: any[] }>('conversations.history', { cid: result.cid, limit: 20 });
        return history.filter(message => message.from === 'user').map(message => message.to);
      }).toEqual([[agent.agent_id], ['commander']]);
      await expect(page.locator('#chat-history')).toContainText('Commander received the task');
      const restored = await orkas.invoke<{ tasks: any[] }>('projects.tasks.list', { projectId: scope });
      const resumed = restored.tasks.find(item => item.id === task.id);
      expect(resumed.origin_cid).toBe(result.cid);
      expect(resumed).not.toHaveProperty('owner_agent_id');
      const { history: resumedHistory } = await orkas.invoke<{ history: any[] }>('conversations.history', { cid: result.cid, limit: 20 });
      expect(resumedHistory.some(message => message.from === agent.agent_id && message.text.includes('Assignment received'))).toBe(true);
      expect(resumedHistory.some(message => message.from === 'commander' && message.text.includes('Commander received the task'))).toBe(true);
      await openSidebarEntry(page, '#todos-btn');
    }
  }
});

// A status column can hold more to-dos than the board is tall. The board is a
// flex child of the scrolling panel, so such a column is shrunk to the panel
// instead of overflowing it, and without a scroller of its own it simply clipped
// the rest of the cards away with no way to reach them. The single card in a
// column that cannot overflow is the oracle for "kept its own height": a body
// that fits by squashing its cards would scroll too, and would be just as
// unusable.
test('searches grouped todo Agents and limits quick assignment to the project', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  await page.setViewportSize({ width: 1024, height: 720 });
  const { agents } = await orkas.invoke<{ agents: Array<{ agent_id: string; name: string; source: string; enabled: boolean }> }>(
    'agents.list', { summary: true },
  );
  const platform = agents.find(agent => agent.source !== 'custom' && agent.enabled !== false)!;
  expect(platform).toBeDefined();
  const ids: Record<string, string> = {};
  for (const name of ['ReportDesk', 'DailyReport', 'Report', '日报整理']) {
    const { agent } = await orkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
      name, description: 'Review progress', category: 'general',
    });
    ids[name] = agent.agent_id;
  }
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Agent scope' });
  const pid = project.project_id;
  for (const id of [ids.Report, platform.agent_id]) {
    await orkas.invoke('projects.bindings.add', { projectId: pid, kind: 'agent', id });
  }
  const { task } = await orkas.invoke<{ task: { id: string } }>('projects.tasks.create', { projectId: pid, content: 'Review release' });
  const getTask = async () => (await orkas.invoke<{ tasks: Array<{ id: string; owner_agent_id?: string }> }>(
    'projects.tasks.list', { projectId: pid },
  )).tasks.find(item => item.id === task.id);
  await openSidebarEntry(page, '#todos-btn');
  await page.locator('#todos-add-btn').click();
  const modal = page.locator('#todo-editor-modal');
  await modal.locator('#project-todo-project .ai-select-trigger').click();
  await page.locator('#project-todo-project-listbox .ai-select-item[data-value=""]').click();
  const agentTrigger = modal.locator('#project-todo-agent .ai-select-trigger');
  await expect(agentTrigger).toBeEnabled();
  await agentTrigger.click();
  const search = page.getByRole('combobox', { name: '搜索智能体...', exact: true });
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS('font-size', '13px');
  expect(await search.evaluate(el => getComputedStyle(el, '::placeholder').fontSize)).toBe('13px');
  const list = page.getByRole('listbox', { name: '智能体', exact: true });
  const custom = list.getByRole('group', { name: '自定义', exact: true });
  await expect(list.getByRole('group').first()).toHaveAttribute('aria-label', '自定义');
  await expect(custom.getByRole('option')).toHaveText(['DailyReport', '日报整理', 'Report', 'ReportDesk']);
  await expect(list.getByRole('group', { name: '平台', exact: true }).getByRole('option', { name: platform.name, exact: true })).toBeVisible();
  await expect(list.getByRole('option').first()).toHaveText('未指定');
  await expect(list.getByRole('option').nth(1)).toHaveText('指挥官');
  await page.screenshot({ path: testInfo.outputPath('todo-agent-picker-editor-zh.png') });
  await search.fill(' rEPORT ');
  await expect(custom.getByRole('option')).toHaveText(['Report', 'ReportDesk', 'DailyReport']);
  await expect(list.getByRole('group', { name: '平台', exact: true })).toBeHidden();
  await search.fill('No matches');
  await expect(page.getByText('无匹配智能体', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('todo-agent-picker-empty-zh.png') });
  await search.press('Enter');
  await expect(search).toBeFocused();
  await page.getByRole('button', { name: '清空', exact: true }).click();
  await expect(custom.getByRole('option')).toHaveCount(4);
  await search.press('Escape');
  await expect(agentTrigger).toBeFocused();
  await expect(agentTrigger).toHaveText('未指定');
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: '取消', exact: true }).click();

  await page.evaluate(() => (window as any).setLang('en'));
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = page.locator(`#todos-content .project-todo-item[data-tid="${task.id}"]`);
  const quick = card.locator('[data-action="todo-assign"]');
  await quick.click();
  const quickSearch = page.getByRole('combobox', { name: 'Search agents...', exact: true });
  await expect(quickSearch).toBeFocused();
  await expect(quickSearch).toHaveCSS('font-size', '13px');
  expect(await quickSearch.evaluate(el => getComputedStyle(el, '::placeholder').fontSize)).toBe('13px');
  await quickSearch.fill('report');
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText(['Report']);
  await page.screenshot({ path: testInfo.outputPath('todo-agent-picker-card-en.png') });
  expect((await getTask())?.owner_agent_id).toBeUndefined();
  await quickSearch.press('ArrowDown');
  await quickSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(quickSearch).toBeFocused();
  expect((await getTask())?.owner_agent_id).toBeUndefined();
  await quickSearch.press('Enter');
  await expect(quick).toHaveText('Report');
  expect((await getTask())?.owner_agent_id).toBe(ids.Report);
});

test('reaches every to-do and keeps reading positions through background refreshes', async ({ connectorOrkas: orkas }, testInfo) => {
  const page = orkas.page!;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => (window as any).setLang('zh'));
  const created = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: '滚动验证' });
  const pid = created.project.project_id;
  const detail = '一段足够长的说明文字，用来让卡片高度接近真实情况，从而让这一列超出看板高度。';
  for (let index = 1; index <= 15; index += 1) {
    await orkas.invoke('projects.tasks.create', { projectId: pid, title: `待办 ${index}`, status: 'todo', detail });
  }
  const referenceTask = await orkas.invoke<any>('projects.tasks.create', { projectId: pid, title: '对照待办', status: 'progress', detail });
  const measure = (sel: string, viewSel: string) => page.evaluate(({ sel, viewSel }) => {
    const column = document.querySelector(`${sel} .todo-column.is-todo`) as HTMLElement;
    const body = column.querySelector('.todo-column-body') as HTMLElement;
    const head = column.querySelector('.todo-column-head') as HTMLElement;
    const cards = Array.from(column.querySelectorAll('.project-todo-item')) as HTMLElement[];
    const reference = document.querySelector(`${sel} .todo-column.is-progress .project-todo-item`) as HTMLElement;
    const last = cards[cards.length - 1].getBoundingClientRect();
    const view = (document.querySelector(viewSel) as HTMLElement).getBoundingClientRect();
    return {
      cards: cards.length,
      cardHeight: Math.round(last.height),
      referenceHeight: Math.round(reference.getBoundingClientRect().height),
      hiddenInBody: body.scrollHeight - body.clientHeight,
      headTop: Math.round(head.getBoundingClientRect().top),
      lastVisible: last.bottom <= view.bottom + 1 && last.top >= view.top - 1,
    };
  }, { sel, viewSel });

  // The global page scrolls as one list, so a column there must not turn into a
  // second scroller nested inside it.
  await openSidebarEntry(page, '#todos-btn');
  await page.locator('[data-todo-group="status"]').click();
  await expect(page.locator('#todos-content .todo-column.is-todo .project-todo-item')).toHaveCount(15);
  const globalBefore = await measure('#todos-content', '#todos-content');
  expect(globalBefore.hiddenInBody).toBeLessThanOrEqual(2);
  expect(globalBefore.cardHeight).toBeGreaterThanOrEqual(globalBefore.referenceHeight - 2);
  await page.locator('#todos-content .is-todo .project-todo-item').last().scrollIntoViewIfNeeded();
  expect((await measure('#todos-content', '#todos-content')).lastVisible).toBe(true);
  const globalList = page.locator('#todos-content');
  const globalTop = await globalList.evaluate(element => element.scrollTop);
  expect(globalTop).toBeGreaterThan(100);
  // A sync reload and a real task-change push both update data while the
  // reader stays at the same place in the account-wide list.
  await page.evaluate(async () => (window as any)._refreshGlobalTodos());
  expect(await globalList.evaluate(element => element.scrollTop)).toBeCloseTo(globalTop, 0);
  await orkas.invoke('projects.tasks.update', {
    projectId: pid, taskId: referenceTask.task.id, content: '同步后的对照待办\n' + detail,
  });
  await expect(globalList.locator('.todo-column.is-progress .project-todo-title')).toContainText('同步后的对照待办');
  expect(await globalList.evaluate(element => element.scrollTop)).toBeCloseTo(globalTop, 0);

  // The project entry shares the same single vertical list as the account page.
  await page.locator('#todos-content .project-todo-item').first().locator('.todo-card-project').click();
  await expect(page.locator('#project-detail-title')).toHaveText('滚动验证');
  await page.locator('[data-project-tab="todo"]').click();
  const body = page.locator('#project-todo-list .todo-column.is-todo .todo-column-body');
  await expect(page.locator('#project-todo-list .todo-column.is-todo .project-todo-item')).toHaveCount(15);
  // Expanding another group must not create sideways navigation or nested scrolling.
  await page.locator('#project-todo-list .todo-column.is-done .todo-collapse').click();
  const before = await measure('#project-todo-list', '#project-todo-list');
  expect(before.cards).toBe(15);
  expect(before.cardHeight).toBeGreaterThanOrEqual(before.referenceHeight - 2);
  expect(before.hiddenInBody).toBeLessThanOrEqual(2);
  expect(before.lastVisible).toBe(false);
  const projectList = page.locator('#project-todo-list');
  await projectList.evaluate(element => { element.scrollTop = 0; });
  const box = (await projectList.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 600);
  await expect.poll(async () => projectList.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await body.locator('.project-todo-item').last().scrollIntoViewIfNeeded();
  const after = await measure('#project-todo-list', '#project-todo-list');
  expect(after.lastVisible).toBe(true);
  expect(after.cardHeight).toBeGreaterThanOrEqual(after.referenceHeight - 2);
  const projectTop = await projectList.evaluate(element => element.scrollTop);
  const board = page.locator('#project-todo-list .todo-board');
  await board.evaluate(element => { element.scrollLeft = 60; });
  const boardLeft = await board.evaluate(element => element.scrollLeft);
  expect(boardLeft).toBe(0);
  await orkas.invoke('projects.tasks.update', {
    projectId: pid, taskId: referenceTask.task.id, content: '再次更新的对照待办\n' + detail,
  });
  await expect(page.locator('#project-todo-list .todo-column.is-progress .project-todo-title')).toContainText('再次更新的对照待办');
  expect(await projectList.evaluate(element => element.scrollTop)).toBeCloseTo(projectTop, 0);
  expect(await board.evaluate(element => element.scrollLeft)).toBeCloseTo(boardLeft, 0);
  await page.evaluate(async id => (window as any)._loadProjectTodos(id), pid);
  expect(await projectList.evaluate(element => element.scrollTop)).toBeCloseTo(projectTop, 0);
  expect(await board.evaluate(element => element.scrollLeft)).toBeCloseTo(boardLeft, 0);
  await page.screenshot({ path: testInfo.outputPath('todo-column-scroll.png') });
});

for (const scope of ['global', 'project'] as const) {
  test(`preserves unchanged ${scope} todos through IPC and editor saves, then persists a real edit`, async ({ orkas }) => {
    let page = orkas.page!;
    await page.evaluate(() => (window as any).setLang('en'));
    const project = scope === 'project' ? await orkas.invoke<any>('projects.create', { name: 'Unchanged task' }) : null;
    const projectId = project?.project.project_id || '';
    const { task } = await orkas.invoke<any>('projects.tasks.create', { projectId, content: 'Preserve this requirement' });
    const taskId = task.id;
    const uid = JSON.parse(readFileSync(path.join(orkas.workspaceRoot, 'open-users.json'), 'utf8')).open_current_user_id;
    const file = path.join(orkas.workspaceRoot, uid, 'cloud', ...(projectId ? ['projects', projectId] : []), 'tasks', taskId + '.json');
    const bytes = readFileSync(file, 'utf8');
    const before = statSync(file);
    const repeated = await orkas.invoke<any>('projects.tasks.update', { projectId, taskId, status: 'todo' });
    expect(repeated).toMatchObject({ ok: true, task });
    await openSidebarEntry(page, '#todos-btn');
    if (projectId) await page.locator(`#todos-content .todo-scope-chip[data-pid="${projectId}"]`).click();
    const edit = async () => {
      const card = page.locator(`#todos-content .project-todo-item[data-tid="${taskId}"]`);
      await card.hover();
      await card.locator('[data-action="todo-menu"]').click();
      await page.locator('.context-menu-item').filter({ hasText: /^Edit$/ }).click();
      await expect(page.locator('#project-todo-input')).toHaveValue('Preserve this requirement');
    };
    await edit();
    await page.locator('#project-todo-save').click();
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/open/);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
    expect(statSync(file).ino).toBe(before.ino);
    await edit();
    await page.locator('#project-todo-input').fill('Authorized revised requirement');
    await page.locator('#project-todo-save').click();
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/open/);
    await expect(page.locator(`#todos-content .project-todo-item[data-tid="${taskId}"]`)).toContainText('Authorized revised requirement');
    page = await orkas.relaunch();
    const { tasks } = await orkas.invoke<any>('projects.tasks.list', { projectId });
    expect(tasks.find((item: any) => item.id === taskId)).toMatchObject({ content: 'Authorized revised requirement', status: 'todo' });
    await openSidebarEntry(page, '#todos-btn');
    if (projectId) await page.locator(`#todos-content .todo-scope-chip[data-pid="${projectId}"]`).click();
    await expect(page.locator(`#todos-content .project-todo-item[data-tid="${taskId}"]`)).toContainText('Authorized revised requirement');
  });
}

test('keeps the to-do Agent label clear of the remove action on both boards', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const agentName = 'ReleaseReviewAnalyst';
  const { agent } = await orkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
    name: agentName, description: 'Review progress', category: 'general',
  });
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', {
    name: 'Release checklist',
  });
  const pid = project.project_id;
  await orkas.invoke('projects.bindings.add', { projectId: pid, kind: 'agent', id: agent.agent_id });
  const { task } = await orkas.invoke<{ task: { id: string } }>('projects.tasks.create', {
    projectId: pid, content: 'Confirm release ownership', owner_agent_id: agent.agent_id,
  });

  for (const [scope, lang, width, height] of [
    ['account', 'en', 1440, 900],
    ['project', 'zh', 1024, 650],
    ['project', 'ar', 1024, 650],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(locale => (window as any).setLang(locale), lang);
    if (lang === 'ar') await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    if (scope === 'account') {
      await openSidebarEntry(page, '#todos-btn');
      await page.locator(`#todos-content .todo-scope-chip[data-pid="${pid}"]`).click();
    } else {
      await page.evaluate(async id => (window as any).setView('project', id), pid);
      await page.locator('[data-project-tab="todo"]').click();
    }
    const host = scope === 'account' ? '#todos-content' : '#project-todo-list';
    const card = page.locator(`${host} [data-tid="${task.id}"]`);
    const chip = card.locator('.project-todo-assignee');
    const label = chip.locator('.project-todo-assign-name');
    const clear = chip.locator('[data-action="todo-unassign"]');
    await expect(label).toHaveText(agentName);
    const assign = chip.locator('[data-action="todo-assign"]');
    await expect(assign).toHaveAttribute('aria-label', new RegExp(agentName));
    await expect(assign).toHaveAttribute('title', new RegExp(agentName));
    await chip.hover();
    await expect(clear).toHaveCSS('opacity', '1');
    await clear.focus();
    await expect(clear).toBeFocused();
    const layout = await chip.evaluate(element => {
      const name = element.querySelector<HTMLElement>('.project-todo-assign-name')!;
      const icon = element.querySelector('.project-todo-agent-icon')!.getBoundingClientRect();
      const remove = element.querySelector('[data-action="todo-unassign"]')!.getBoundingClientRect();
      const label = name.getBoundingClientRect();
      const ltr = getComputedStyle(name).direction === 'ltr';
      return {
        clipped: name.scrollWidth > name.clientWidth + 1,
        overlaps: ltr ? label.right > remove.left + 1 : label.left < remove.right - 1,
        gap: ltr ? label.left - icon.right : icon.left - label.right,
        visibleLabelWidth: name.clientWidth,
      };
    });
    await card.screenshot({ path: testInfo.outputPath(`todo-assignee-${scope}-${lang}.png`) });
    expect(layout.overlaps).toBe(false);
    // Narrow project cards may ellipsize; the complete name stays available on the control.
    if (width >= 1440) expect(layout.clipped).toBe(false);
    expect(layout.visibleLabelWidth).toBeGreaterThan(24);
    expect(layout.gap).toBeGreaterThanOrEqual(0);
    expect(layout.gap).toBeLessThanOrEqual(8);
    if (lang === 'ar') {
      await clear.press('Enter');
      await expect(chip).not.toHaveClass(/is-assigned/);
      const { tasks } = await orkas.invoke<{ tasks: Array<{ id: string; owner_agent_id?: string }> }>(
        'projects.tasks.list', { projectId: pid },
      );
      expect(tasks.find(item => item.id === task.id)?.owner_agent_id).toBeFalsy();
    }
  }
});

test('stages a to-do in the chosen conversation and retains it across reopening without sending', async ({ orkas }) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  const { project } = await orkas.invoke<any>('projects.create', { name: '素材核对' });
  const { task } = await orkas.invoke<any>('projects.tasks.create', {
    projectId: project.project_id, content: '核对海报尺寸', status: 'todo',
  });
  const { conversation } = await orkas.invoke<any>('conversations.create', { title: '交付讨论' });
  await page.evaluate(async () => {
    await (window as any).loadProjects(true);
    await (window as any).loadConversations();
  });
  await openSidebarEntry(page, '#todos-btn');
  const board = page.locator('#todos-content');
  const card = board.locator(`.project-todo-item[data-tid="${task.id}"]`);
  await card.hover();
  await card.locator('[data-action="todo-menu"]').click();
  await page.getByText('转发到任务对话', { exact: true }).click();
  const picker = page.locator('#chat-reference-target-overlay');
  await expect(picker).toBeVisible();
  await expect(picker.locator('.chat-reference-current-task')).toHaveCount(0);
  await picker.locator(`[data-target-cid="${conversation.conversation_id}"]`).click();
  const quote = page.locator('#chat-quote-preview .chat-todo-card');
  await expect(quote).toContainText('核对海报尺寸');
  await expect(page.locator('#chat-history .chat-todo-card')).toHaveCount(0);
  const reopened = await orkas.relaunch();
  await reopened.evaluate(cid => (window as any).setView('conversation', cid), conversation.conversation_id);
  await expect(reopened.locator('#chat-quote-preview .chat-todo-card')).toContainText('核对海报尺寸');
  await expect(reopened.locator('#chat-history .chat-todo-card')).toHaveCount(0);
});
