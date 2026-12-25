import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test, type OrkasTestApp } from './fixtures/orkas';

import { holdInvokeResponse } from './fixtures/held-invoke-response';

// Project goal edits and read-only current work in the native desktop.
/** The isolated local identity seeded by the public native fixture. */
const UID = 'account-e2e';

/** Optional screenshots for visual acceptance; nothing is written without it. */
const SHOTS = process.env.ORKAS_GOAL_TAB_SHOTS || '';

async function shot(orkas: OrkasTestApp, name: string, selector = '.project-side-context'): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await orkas.page!.locator(selector).screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

type Work = [content: string, status: string, note?: string, kind?: string];

const NEWS: Work[] = [
  ['Q4 新品清单', 'review', '清单在资料库 q4-list.xlsx，共 38 款，其中 6 款缺主图', 'result'],
  ['店铺后台数据导出', 'progress', '需要店铺后台的登录授权', 'blocker'],
  ['竞品价格对比', 'done', '对比表在资料库 price.xlsx', 'result'],
];

/** Work done in another of the project's conversations, as an Agent leaves it,
 *  before the user comes back: a digest covers the whole seconds before it. */
async function seedNews(orkas: OrkasTestApp, projectId: string, elsewhere: string, items: Work[] = NEWS): Promise<void> {
  await orkas.electronApp!.evaluate(async (_electron, { uid, pid, cid, items }) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    const tasks = req('./src/main/features/project_tasks.ts');
    for (const [content, status, note, kind] of items) {
      const created = await tasks.createTask(uid, pid, { content, created_by: 'agent' });
      if (!created.ok) throw new Error(created.error);
      await tasks.recordTaskExecution(uid, pid, created.task.id, cid);
      const moved = await tasks.updateTask(uid, pid, created.task.id, { status, ...(note ? { note, note_kind: kind } : {}) });
      if (!moved.ok) throw new Error(moved.error);
    }
  }, { uid: UID, pid: projectId, cid: elsewhere, items });
  await new Promise((resolve) => setTimeout(resolve, 1020 - (Date.now() % 1000)));
}

async function openProject(orkas: OrkasTestApp, projectId: string): Promise<void> {
  const page = orkas.page!;
  // Projects made over IPC reach the sidebar on its next list load.
  await page.evaluate(async () => { await (window as any).loadProjects(true); });
  await page.locator(`#projects-list .project-row[data-pid="${projectId}"]`).click();
  await expect(page.locator('#project-detail-title')).toBeVisible();
}

function hasRecapState(orkas: OrkasTestApp, projectId: string): boolean {
  return existsSync(path.join(orkas.workspaceRoot, UID, 'local', 'projects', projectId, 'recap-state.json'));
}

test.describe('project goal tab', () => {
  test('keeps an existing goal and the editor draft when the stored goal becomes unreadable', async ({ orkas }) => {
    const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Goal recovery' });
    const pid = project.project_id;
    await orkas.invoke('projects.goal.set', {
      projectId: pid, goal: 'Original target', success_criteria: ['Keep this criterion'], status: 'achieved',
    });
    const file = path.join(orkas.workspaceRoot, UID, 'cloud', 'projects', pid, 'goal.json');
    const original = readFileSync(file, 'utf8');
    await openProject(orkas, pid);
    const page = orkas.page!;
    await page.evaluate(async () => { await (window as any).setLang('en'); });
    await page.locator('#project-goal-edit-btn').click();
    const editor = page.locator('#project-goal-modal');
    await editor.locator('#project-goal-input').fill('Revised target');

    const unreadable = '{"goal":"interrupted';
    writeFileSync(file, unreadable);
    expect(await orkas.invoke('projects.goal.get', { projectId: pid })).toMatchObject({ ok: false });
    await editor.locator('#project-goal-save-btn').click();
    const alert = page.locator('.ui-dialog-overlay.open').filter({ hasText: "Couldn't save the goal" });
    await expect(alert).toBeVisible();
    expect(readFileSync(file, 'utf8')).toBe(unreadable);
    await expect(editor.locator('#project-goal-input')).toHaveValue('Revised target');
    await alert.locator('.btn-primary').click();

    writeFileSync(file, original);
    await editor.locator('#project-goal-save-btn').click();
    await expect(editor).not.toHaveClass(/open/);
    await expect(page.locator('#project-goal-text')).toHaveText('Revised target');
    expect(await orkas.invoke('projects.goal.get', { projectId: pid })).toMatchObject({
      ok: true, goal: { goal: 'Revised target', success_criteria: ['Keep this criterion'],
        status: 'achieved', achieved_at: JSON.parse(original).achieved_at },
    });
  });

  test('never saves an open goal editor into a different project after navigation', async ({ orkas }) => {
    const { project: first } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'First goal owner' });
    const { project: second } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Second goal owner' });
    await orkas.invoke('projects.goal.set', { projectId: first.project_id, goal: 'First original' });
    await orkas.invoke('projects.goal.set', { projectId: second.project_id, goal: 'Second original' });
    await openProject(orkas, first.project_id);
    const page = orkas.page!;
    await page.locator('#project-goal-edit-btn').click();
    await page.locator('#project-goal-input').fill('First project draft');
    // An external navigation can arrive while a form is open. The form still
    // belongs to the project from which it was opened.
    await page.evaluate((pid) => (window as any).setView('project', pid), second.project_id);
    await expect(page.locator('#project-detail-title')).toHaveText('Second goal owner');
    await expect(page.locator('#project-goal-text')).toHaveText('Second original');
    await page.locator('#project-goal-save-btn').click();
    await page.waitForFunction(() => !document.getElementById('project-goal-modal')?.classList.contains('open')
      || !!document.querySelector('.ui-dialog-overlay.open:not(#project-goal-modal)'));
    const read = (pid: string) => orkas.invoke<{ goal: { goal: string } }>('projects.goal.get', { projectId: pid });
    expect((await read(second.project_id)).goal.goal).toBe('Second original');
    expect((await read(first.project_id)).goal.goal).toBe('First original');
  });

  test("opens What's new without recording a view and edits the goal with optional criteria", async ({ orkas }) => {
    const page = orkas.page!;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(async () => { await (window as any).setLang('zh'); });
    const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Q4 店铺上新' });
    const pid = project.project_id;
    const elsewhere = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', { title: '清单', projectId: pid })
      .then((result) => result.conversation.conversation_id);
    await orkas.invoke('projects.goal.set', {
      projectId: pid, goal: '三个月内把店铺月销做到 10 万', success_criteria: ['月销连续两个月不低于 10 万', '退货率不高于 5%'],
    });
    // A project opens on What's new even before it has any activity.
    const whatsNew = page.locator('#project-recap-tab');
    await openProject(orkas, pid);
    await expect(whatsNew).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-project-panel="recap"]')).toContainText('暂无动态');
    await page.locator('[data-project-tab="todo"]').click();
    await seedNews(orkas, pid, elsewhere);
    await page.evaluate(() => (window as any).setView('new-chat'));
    const home = page.locator('#home-work');
    await expect(page.locator('#panel-new-chat').getByRole('tab', { name: '动态' })).toHaveAttribute('aria-selected', 'true');
    await expect(home).toContainText('需我关注');
    await expect(home).toContainText('近期进展');
    await expect(home).toContainText('Q4 店铺上新');

    await openProject(orkas, pid);
    // What's new is the first workspace tab, selected, with the change count.
    await expect(page.locator('.project-detail-tab-group', { has: whatsNew }).locator('.project-detail-tab:not([hidden])'))
      .toHaveText(['动态 3', /任务/, /自动化/, /待办/]);
    await expect(whatsNew).toHaveClass(/is-active/);
    const panel = page.locator('[data-project-panel="recap"]');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.home-row-title')).toHaveText([/店铺后台数据导出|Q4 新品清单/, /店铺后台数据导出|Q4 新品清单/, '竞品价格对比']);
    await expect(panel).toContainText('受阻');
    await expect(panel).toContainText('待确认');
    await expect(panel).toContainText('已完成');
    expect(await orkas.invoke('projects.recap.get', { projectId: pid }))
      .toMatchObject({ counts: { stuck: 1, review: 1, done: 1 } });
    expect(hasRecapState(orkas, pid)).toBe(false);
    await shot(orkas, 'whats-new-zh', '.project-detail-main');
    // In a narrow project pane, both status and type survive long row content.
    await page.setViewportSize({ width: 1024, height: 760 });
    const newsRow = panel.getByRole('button', { name: /Q4 新品清单/ });
    const statusIcon = newsRow.locator('.updates-row-status-icon.is-todo-review');
    await expect(statusIcon).toHaveCSS('width', '18px');
    const label = newsRow.locator('.updates-row-status-label');
    await expect(label).toHaveText('待确认');
    const type = newsRow.locator('.updates-row-kind');
    await expect(type).toHaveText('待办');
    const iconBox = (await statusIcon.boundingBox())!;
    const labelBox = (await label.boundingBox())!;
    expect(iconBox.y + iconBox.height / 2).toBeLessThan(labelBox.y);
    expect(iconBox.x + iconBox.width / 2).toBeCloseTo(labelBox.x + labelBox.width / 2, 0);
    expect(await type.evaluate(element => element.getBoundingClientRect().right
      <= element.closest('button')!.getBoundingClientRect().right)).toBe(true);
    await shot(orkas, 'whats-new-narrow-zh', '[data-project-panel="recap"]');
    await page.setViewportSize({ width: 1440, height: 900 });

    // The Goal tab holds the goal only.
    const tab = page.locator('[data-project-side-tab="goal"]');
    await expect(tab).toHaveClass(/is-active/);
    const goalPanel = page.locator('[data-project-side-panel="goal"]');
    await expect(goalPanel.locator('#project-goal-status')).toHaveText('进行中');
    await expect(goalPanel.locator('#project-goal-text')).toHaveText('三个月内把店铺月销做到 10 万');
    await expect(goalPanel.locator('#project-goal-criteria li')).toHaveText(['月销连续两个月不低于 10 万', '退货率不高于 5%']);
    await expect(page.locator('[data-project-side-tab="instructions"]')).toHaveText(/规则/);
    await shot(orkas, 'goal-tab-zh');

    // Opening an update reveals its card even if its column was collapsed.
    const todoTab = page.locator('[data-project-tab="todo"]');
    const reviewColumn = page.locator('#project-todo-list .todo-column.is-review');
    const card = reviewColumn.locator('.project-todo-item').filter({ hasText: 'Q4 新品清单' });
    const activityReviewGlyph = await statusIcon.innerHTML();
    await todoTab.click();
    const boardReviewIcon = reviewColumn.locator('.todo-status-icon.is-todo-review');
    await expect(boardReviewIcon).toHaveCSS('width', '16px');
    expect(await boardReviewIcon.innerHTML()).toBe(activityReviewGlyph);
    await expect(card).toBeVisible();
    await reviewColumn.locator('.todo-collapse').click();
    await expect(card).toBeHidden();
    await whatsNew.click();
    await panel.getByRole('button', { name: /Q4 新品清单/ }).click();
    await expect(todoTab).toHaveClass(/is-active/);
    await expect(card).toBeVisible();
    await expect(card).toHaveClass(/is-highlighted/);
    await expect(page.locator('#todo-editor-modal')).not.toHaveClass(/open/);

    // The editor: blank criteria rows are left out, and the goal saves.
    await goalPanel.locator('#project-goal-edit-btn').click();
    const dialog = page.locator('#project-goal-modal');
    await expect(dialog).toHaveClass(/open/);
    await expect(dialog.locator('#project-goal-save-btn')).toBeDisabled();
    await dialog.locator('#project-goal-criteria-add').click();
    await expect(dialog.locator('.project-goal-criterion-input')).toHaveCount(3);
    await expect(dialog.locator('#project-goal-save-btn')).toBeDisabled();
    await dialog.locator('.project-goal-criterion-input').nth(2).fill('好评率不低于 98%');
    await expect(dialog.locator('#project-goal-save-btn')).toBeEnabled();
    await shot(orkas, 'goal-editor-zh', '#project-goal-modal .modal');
    await dialog.locator('#project-goal-save-btn').click();
    await expect(dialog).not.toHaveClass(/open/);
    await expect(goalPanel.locator('#project-goal-criteria li')).toHaveCount(3);
    expect((await orkas.invoke<{ goal: { success_criteria: string[] } }>('projects.goal.get', { projectId: pid })).goal.success_criteria)
      .toEqual(['月销连续两个月不低于 10 万', '退货率不高于 5%', '好评率不低于 98%']);

    // Marking it achieved, then clearing it through the menu.
    await goalPanel.locator('#project-goal-menu-btn').click();
    await page.locator('.context-menu-item', { hasText: '标记为已达成' }).click();
    await expect(goalPanel.locator('#project-goal-status')).toHaveText('已达成');
    await shot(orkas, 'goal-achieved-zh');
    await goalPanel.locator('#project-goal-menu-btn').click();
    await page.locator('.context-menu-item', { hasText: '清除目标' }).click();
    await page.locator('.ui-dialog-overlay.open .btn-primary, .ui-dialog-overlay.open .btn-danger').last().click();
    await expect(goalPanel.locator('#project-goal-setup-btn')).toBeVisible();
    expect((await orkas.invoke<{ goal: unknown }>('projects.goal.get', { projectId: pid })).goal).toBeNull();
    await shot(orkas, 'goal-empty-zh');

    // A regular visit starts on What's new again.
    await page.evaluate(() => (window as any).setView('new-chat'));
    await openProject(orkas, pid);
    await expect(whatsNew).toHaveAttribute('aria-selected', 'true');

    // The to-do's project link opens the To-dos tab even with recent updates.
    await page.evaluate(() => (window as any).setView('todos'));
    await seedNews(orkas, pid, elsewhere, [['整理库存', 'review', '库存表在资料库 stock.xlsx', 'result']]);
    // Cards name their project when grouped by status.
    await page.locator('#panel-todos [data-todo-group="status"]').click();
    await page.locator(`#panel-todos .project-todo-item[data-pid="${pid}"] [data-action="todo-project"]`).first().click();
    await expect(page.locator('#project-detail-title')).toBeVisible();
    await expect(whatsNew).toBeVisible();
    await expect(whatsNew).toHaveText('动态 4');
    await expect(page.locator('[data-project-tab="todo"]')).toHaveClass(/is-active/);
    await whatsNew.click();
    await expect(page.locator('[data-project-panel="recap"] .home-row-title').first()).toHaveText('整理库存');
    expect(hasRecapState(orkas, pid)).toBe(false);
  });

  test("defaults to What's new and Goal for empty projects and fits long text in narrow windows", async ({ orkas }) => {
    const page = orkas.page!;
    await page.evaluate(async () => { await (window as any).setLang('en'); });
    await page.setViewportSize({ width: 1024, height: 700 });
    const { project: plain } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Client files' });
    await openProject(orkas, plain.project_id);
    const panel = page.locator('#panel-project');
    await expect(panel.getByRole('tab', { name: "What's new", selected: true })).toBeVisible();
    await expect(panel.getByRole('tab', { name: 'Goal', selected: true })).toBeVisible();
    const recap = page.locator('[data-project-panel="recap"]');
    await expect(recap).toBeVisible();
    await expect(recap).toContainText('No updates yet');
    await expect(page.locator('#project-recap-tab .project-tab-private')).toBeHidden();
    await expect(page.locator('#project-goal-setup-btn')).toBeVisible();
    await shot(orkas, 'project-default-tabs-empty-en', '#panel-project');

    const tasksTab = page.locator('[data-project-tab="tasks"]');
    const rulesTab = page.locator('[data-project-side-tab="instructions"]');
    await tasksTab.click();
    await rulesTab.click();
    await page.evaluate(pid => (window as any).loadProjectDetail(pid, { recordVisit: false }), plain.project_id);
    await expect(tasksTab).toHaveAttribute('aria-selected', 'true');
    await expect(rulesTab).toHaveAttribute('aria-selected', 'true');

    const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Launch' });
    const pid = project.project_id;
    const elsewhere = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', { title: 'List', projectId: pid })
      .then((result) => result.conversation.conversation_id);
    await orkas.invoke('projects.goal.set', {
      projectId: pid,
      goal: 'Prepare every Q4 product for launch: final images, product copy, prices and stock levels checked against the warehouse export, so the store can list all of them in the first week of December without manual fixes.',
      success_criteria: ['All 38 Q4 products are listed with final images and copy', 'Returns stay under 5% for the first month after launch'],
    });
    await seedNews(orkas, pid, elsewhere);
    await openProject(orkas, pid);
    await expect(page.locator('[data-project-side-tab="goal"]')).toHaveClass(/is-active/);
    await expect(page.locator('#project-goal-status')).toHaveText('In progress');
    await expect(page.locator('#project-recap-tab')).toHaveClass(/is-active/);
    await expect(page.locator('#project-recap-tab')).toHaveText(/What's new\s*3/);
    // The tab row keeps one line, and long titles and notes stay on one line
    // each instead of widening the column.
    const main = await page.locator('.project-detail-main').boundingBox();
    const firstTab = await page.locator('#project-recap-tab').boundingBox();
    const lastTab = await page.locator('[data-project-tab="todo"]').boundingBox();
    expect(Math.abs(firstTab!.y - lastTab!.y)).toBeLessThan(4);
    expect(lastTab!.x + lastTab!.width).toBeLessThanOrEqual(main!.x + main!.width + 1);
    const row = await page.locator('.project-recap-row').first().boundingBox();
    expect(row!.width).toBeLessThanOrEqual(main!.width);
    const overflow = await page.locator('.project-detail-main').evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(overflow).toBe(false);
    await shot(orkas, 'whats-new-en-narrow', '.project-detail-main');
    await shot(orkas, 'goal-tab-en-narrow');

    // To-do's tools do not fit beside four tabs here: they take their own line
    // under the tab line, and no tab label wraps.
    const strip = page.locator('.project-detail-tab-group', { has: page.locator('#project-recap-tab') });
    await page.locator('[data-project-tab="todo"]').click();
    const stripBox = await strip.boundingBox();
    const tools = await page.locator('[data-project-tools="todo"]').boundingBox();
    expect(tools!.y).toBeGreaterThanOrEqual(stripBox!.y + stripBox!.height - 1);
    const labelHeights = await strip.locator('.project-detail-tab:not([hidden]) > span:first-child')
      .evaluateAll((labels) => labels.map((label) => label.getBoundingClientRect().height));
    for (const height of labelHeights) expect(height).toBeLessThan(24);
    await shot(orkas, 'todo-tools-en-narrow', '.project-detail-main');

    // Narrower still, the strip scrolls sideways and keeps the selected tab in view.
    await page.setViewportSize({ width: 990, height: 700 });
    await page.locator('[data-project-tab="tasks"]').evaluate((tab) => (tab as HTMLElement).click());
    await page.locator('[data-project-tab="todo"]').evaluate((tab) => (tab as HTMLElement).click());
    const { measurements, ...inStrip } = await page.locator('[data-project-tab="todo"]').evaluate((tab) => {
      const box = tab.getBoundingClientRect();
      const stripRect = tab.parentElement!.getBoundingClientRect();
      const strip = tab.parentElement!;
      const measurements = { tabLeft: box.left, tabRight: box.right, stripLeft: stripRect.left, stripRight: stripRect.right, scrollLeft: strip.scrollLeft, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth, dpr: devicePixelRatio };
      return { measurements, scrolls: strip.scrollWidth > strip.clientWidth, inside: box.left >= stripRect.left - 0.5 && box.right <= stripRect.right + 0.5 };
    });
    await test.info().attach('goal-strip-measurements', { body: JSON.stringify(measurements), contentType: 'application/json' });
    expect(inStrip).toEqual({ scrolls: true, inside: true });
    await page.locator('[data-project-tab="todo"]').press('ArrowRight');
    await expect(page.locator('#project-recap-tab')).toHaveClass(/is-active/);
    await page.locator('#project-recap-tab').press('ArrowLeft');
    await expect(page.locator('[data-project-tab="todo"]')).toBeFocused();
    await shot(orkas, 'todo-strip-en-990-keyboard', '.project-detail-main');
  });

  // The changed tab strip and editor depend on text width and direction. Keep the
  // existing Chinese/English journeys, and cover the actual RTL renderer too.
  test('keeps long Arabic goal text and editor actions inside a narrow RTL window', async ({ orkas }) => {
    const page = orkas.page!;
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.evaluate(async () => { await (window as any).setLang('ar'); });
    const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'إطلاق منتجات الربع الرابع' });
    const goal = 'تجهيز جميع منتجات الربع الرابع للإطلاق مع الصور النهائية والنصوص والأسعار والمخزون، ومراجعتها قبل بداية ديسمبر.';
    expect(await orkas.invoke('projects.goal.set', { projectId: project.project_id, goal, success_criteria: ['نشر جميع المنتجات مع الصور النهائية', 'مراجعة الأسعار والمخزون مع المستودع'] })).toMatchObject({ ok: true, goal: { goal } });
    await openProject(orkas, project.project_id);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const panel = page.locator('[data-project-side-panel="goal"]');
    await expect(panel).toBeVisible();
    await expect(panel.locator('#project-goal-text')).toHaveText(goal);
    await expect(panel.locator('#project-goal-criteria li')).toHaveCount(2);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await shot(orkas, 'goal-tab-ar-narrow');
    await panel.locator('#project-goal-edit-btn').click();
    const dialog = page.locator('#project-goal-modal');
    await expect(dialog).toHaveClass(/open/);
    await expect(dialog.locator('#project-goal-input')).toHaveValue(goal);
    for (const id of ['project-goal-cancel-btn', 'project-goal-save-btn']) {
      const box = await dialog.locator(`#${id}`).boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(1024);
      expect(box!.y + box!.height).toBeLessThanOrEqual(700);
    }
    await shot(orkas, 'goal-editor-ar-narrow', '#project-goal-modal .modal');
    await page.keyboard.press('Escape');
    await expect(dialog).not.toHaveClass(/open/);
    await expect(panel.locator('#project-goal-edit-btn')).toBeFocused();
    expect((await orkas.invoke<{ goal: { goal: string } }>('projects.goal.get', { projectId: project.project_id })).goal.goal).toBe(goal);
  });
});

const projectName = '海岸新品发布 · 动态预览';
const review = '确认新品发布清单';
const question = '选择新品首发渠道';
const automationResult = '每周店铺表现简报';
async function seedLocalUpdates(orkas: OrkasTestApp) {
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: projectName });
  const pid = project.project_id;
  await orkas.invoke('projects.goal.set', { projectId: pid, goal: '在本月完成海岸系列新品的首发准备。' });
  const unread = await orkas.electronApp!.evaluate(async (_electron, { pid, review, question, automationResult }) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = load('./src/main/features/users.ts').getActiveUserId();
    const todos = load('./src/main/features/project_tasks.ts') as typeof import('../../src/main/features/project_tasks');
    const chats = load('./src/main/features/chats.ts') as typeof import('../../src/main/features/chats');
    const automations = load('./src/main/features/auto_tasks.ts') as typeof import('../../src/main/features/auto_tasks');
    const updates = load('./src/main/features/project_updates.ts') as typeof import('../../src/main/features/project_updates');
    const { appendJsonl, localIsoAt } = load('./src/main/storage.ts') as typeof import('../../src/main/storage');
    const { conversationMessageFile } = load('./src/main/util/project-layout.ts') as typeof import('../../src/main/util/project-layout');
    const now = Date.now();
    for (const [content, status, note, noteKind] of [
      [review, 'review', '发布清单已整理，共 12 款商品，其中 2 款需要确认定价。', 'result'],
      ['获取店铺后台的库存数据', 'progress', '库存表尚未共享，拿到查看权限后即可继续核对。', 'blocker'],
      ['补齐首发商品的英文卖点', 'todo'],
      ['整理竞品价格与促销方案', 'done', '已核对 8 家店铺，推荐以双件组合作为首周优惠。', 'result'],
      ['归档渠道会议纪要', 'done', '已汇总三个渠道的负责人和交付时间。', 'result'],
    ] as const) {
      const result = await todos.createTask(uid, pid, { content, status, created_by: 'agent' });
      if (result.ok === false) throw new Error(`Could not seed a to-do: ${result.error}`);
      if (note) {
        const updated = await todos.updateTask(uid, pid, result.task.id, { note, note_kind: noteKind });
        if (updated.ok === false) throw new Error(`Could not seed a to-do note: ${updated.error}`);
      }
    }

    const unread: Array<{ cid: string; at: number }> = [];
    const runs = [
      ['task', 'waiting_input', question, '首发预算已经核算好。你希望优先在哪个渠道上线？'],
      ['task', 'failed', '导出商品库存明细', '示例库存文件缺少 SKU 列。补齐该列后即可重新执行。'],
      ['task', 'completed', '完成新品主图规格核对', '已核对全部 12 张主图，尺寸和留白均符合发布要求。'],
      ['automation', 'waiting_input', '每日广告预算巡检', '发现两个计划接近预算上限。请确认优先检查哪个渠道。'],
      ['automation', 'failed', '同步渠道销售日报', '示例数据源暂时不可用，本次日报未更新。'],
      ['automation', 'completed', automationResult, '本周共售出 128 件商品，转化率比上周提高 0.4 个百分点。'],
    ] as const;
    for (const [index, [kind, status, title, body]] of runs.entries()) {
      const at = now - (index + 2) * 60_000;
      const startedAt = at - 10_000;
      const { conversation_id: cid } = await chats.createConversation(uid, { title, projectId: pid });
      const form = status === 'waiting_input' ? { form_id: `preview_${index}`, agent_id: 'commander', submitted: false,
        fields: [{ id: 'channel', label: '发布渠道', type: 'select', required: true,
          options: [{ value: 'store', label: '品牌独立站' }, { value: 'marketplace', label: '平台旗舰店' }] }] } : undefined;
      await appendJsonl(conversationMessageFile(uid, cid, pid), {
        id: `preview_message_${index}`, from: 'commander', to: ['user'], text: body, ts: localIsoAt(at), ...(form ? { form } : {}),
      });
      if (kind === 'automation') {
        const automation = await automations.createTask(uid, { title, content: body, project_id: pid, enabled: false,
          schedule: { type: 'daily', hour: 9, minute: 0 } });
        if (automation.ok === false) throw new Error(`Could not seed an automation: ${automation.error}`);
        await automations.recordRunStart(uid, automation.task.id, cid, new Date(startedAt).toISOString());
        await automations.recordRunTerminal(uid, automation.task.id, cid, status, new Date(at).toISOString());
      } else {
        await updates.recordUpdateTerminal({ user_id: uid, conversation_id: cid, kind: 'task',
          status, started_at_ms: startedAt, finished_at_ms: at, run_id: `preview_run_${index}` });
      }
      if (status === 'completed') unread.push({ cid, at });
    }

    return unread;
  }, { pid, review, question, automationResult });

  await orkas.page!.evaluate(async unread => {
    const app = window as any;
    await app.setLang('zh');
    for (const { cid, at } of unread) app._handleTaskTerminalUnread({ type: 'terminal', conversation_id: cid,
      status: 'completed', kind: 'task', finished_at_ms: at });
    await app.loadProjects(true);
    app.homeRefresh();
  }, unread);
  return pid;
}
test('opens local task, automation and to-do updates from their real desktop destinations', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const pid = await seedLocalUpdates(orkas);
  const home = page.locator('#home-work');
  const project = page.locator('#project-recap-list');
  const openProject = () => page.locator(`#projects-list .project-row[data-pid="${pid}"]`).click();
  const activityTab = page.getByRole('tab', { name: '动态' });
  await activityTab.click();
  await expect(home.getByRole('button', { name: new RegExp(review) })).toBeVisible();
  await expect(activityTab).toHaveAttribute('aria-selected', 'true');

  await openProject();
  const attention = project.locator('.home-group').filter({ hasText: '需我关注' });
  await expect(attention.locator('.updates-row')).toHaveCount(5);
  await expect(attention.locator('.updates-row:nth-child(-n+3) .updates-row-status-label'))
    .toHaveText(['待确认', '待回复', '待回复']);
  const statusLabels = attention.locator('.updates-row-status-label');
  await holdInvokeResponse(orkas.electronApp!, 'projects.updates.list');
  try {
    await attention.getByRole('button', { name: '展开其余 2 条' }).press('Enter');
    await expect.poll(() => orkas.electronApp!.evaluate(() => (globalThis as any).__heldInvokeResponse.ready)).toBe(true);
    await page.evaluate(pid => (window as any).loadProjectRecap(pid), pid);
    await orkas.electronApp!.evaluate(() => (globalThis as any).__heldInvokeResponse.release());
    await expect(statusLabels).toHaveCount(7);
    await expect(attention.getByRole('button', { name: '收起' })).toBeFocused();
  } finally {
    await orkas.electronApp!.evaluate(() => {
      const held = (globalThis as any).__heldInvokeResponse;
      held.release();
      held.restore();
    });
  }
  expect((await statusLabels.allTextContents()).sort()).toEqual([
    '待确认', '受阻', '待处理', '待回复', '已失败', '待回复', '已失败',
  ].sort());
  await expect(project.locator('.task-unread-dot')).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('local-updates-project.png') });
  await openProject();
  await project.getByRole('button', { name: new RegExp(question) }).click();
  await expect(page.locator('#chat-header-title')).toHaveText(question);
  await expect(page.locator('.chat-input-form')).toContainText('发布渠道');
  await openProject();
  await project.getByRole('button', { name: new RegExp(automationResult) }).click();
  await expect(page.locator('#chat-header-title')).toHaveText(automationResult);
  await expect(page.getByText('本周共售出 128 件商品，转化率比上周提高 0.4 个百分点。')).toBeVisible();
  await openProject();
  await project.getByRole('button', { name: new RegExp(review) }).click();
  await expect(page.locator('#project-todo-list .project-todo-item.is-highlighted')).toContainText(review);
});

test('refreshes Home and project to-do updates after an Electron relaunch', async ({ orkas }) => {
  const pid = await seedLocalUpdates(orkas);
  const reopened = await orkas.relaunch();
  const reopenedHome = reopened.locator('#home-work');
  await reopened.locator('#home-tab-activity').click();
  await expect(reopenedHome.getByRole('button', { name: new RegExp(review) })).toBeVisible();
  const addReview = (content: string) => orkas.invoke('projects.tasks.create', { projectId: pid, content, status: 'review' });
  const homeReview = '确认最终交付日期';
  await addReview(homeReview);
  await expect(reopenedHome.getByRole('button', { name: homeReview })).toBeVisible();
  await reopened.locator(`#projects-list .project-row[data-pid="${pid}"]`).click();
  const reopenedProject = reopened.locator('#project-recap-list');
  await expect(reopenedProject.getByRole('button', { name: homeReview })).toBeVisible();
  const projectReview = '复核新品上架资料';
  await addReview(projectReview);
  await expect(reopenedProject.getByRole('button', { name: projectReview })).toBeVisible();
});

test('shows verified failures and stopped runs and opens a live blocked queue', async ({ orkas }, testInfo) => {
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: '桌面运行状态' });
  const pid = project.project_id;
  const { cid, taskId } = await orkas.electronApp!.evaluate(async (_electron, projectId) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid: string = load('./src/main/features/users.ts').getActiveUserId();
    const chats = load('./src/main/features/chats.ts') as typeof import('../../src/main/features/chats');
    const board = load('./src/main/features/group_chat/task_board.ts') as typeof import('../../src/main/features/group_chat/task_board');
    const updates = load('./src/main/features/project_updates.ts') as typeof import('../../src/main/features/project_updates');
    const { conversation_id: cid } = await chats.createConversation(uid, { title: '发布报价表', projectId });
    const prior = await board.createTask(uid, cid, { assignee: 'commander', instruction: '生成报价表', createdBy: 'user' });
    await board.finishTask(uid, cid, prior.task_id, 'failed');
    const task = await board.createTask(uid, cid, { assignee: 'commander', instruction: '上传报价表',
      createdBy: 'user', after: [prior.task_id] });
    const at = Date.now() - 1000;
    for (const [title, status] of [['汇总供应商报价', 'stopped'], ['导出库存', 'failed']] as const) {
      const run = await chats.createConversation(uid, { title, projectId });
      await updates.recordUpdateTerminal({ user_id: uid, conversation_id: run.conversation_id, run_id: status,
        kind: 'task', status, started_at_ms: at - 500, finished_at_ms: at,
        ...(status === 'failed' ? { failure: { failure_kind: 'model', failure_reason: 'model_error',
          error_code: 'provider_network' } } : {}) });
    }
    return { cid, taskId: task.task_id };
  }, pid);
  const page = orkas.page!;
  await page.evaluate(async projectId => {
    const app = window as any;
    await app.setLang('zh');
    await app.loadProjects(true);
    app.setView('project', projectId);
  }, pid);
  await page.locator('#project-recap-tab').click();
  const feed = page.locator('#project-recap-list');
  const blocked = feed.getByRole('button', { name: /发布报价表/ });
  await expect(feed.getByRole('button', { name: /汇总供应商报价/ })).toContainText('已停止');
  await expect(feed.getByRole('button', { name: /导出库存/ })).toContainText('网络连接异常');
  await expect(blocked).toHaveCount(0);
  const setBlocked = (shouldBlock: boolean) => orkas.electronApp!.evaluate(async (_electron, input) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid: string = load('./src/main/features/users.ts').getActiveUserId();
    const board = load('./src/main/features/group_chat/task_board.ts') as typeof import('../../src/main/features/group_chat/task_board');
    await (input.shouldBlock ? board.markBlocked : board.requeueBlocked)(uid, input.cid, input.taskId);
  }, { cid, taskId, shouldBlock });
  await setBlocked(true);
  await expect(blocked).toContainText('受阻');
  await expect(blocked).toContainText('上传报价表');
  await feed.screenshot({ path: testInfo.outputPath('updates-run-states.png') });
  await blocked.click();
  const queueRow = page.locator(`#chat-task-board [data-task-id="${taskId}"]`);
  await expect(queueRow.getByRole('button', { name: '直接开始' })).toBeVisible();
  await expect(queueRow.getByRole('button', { name: '取消' })).toBeVisible();
  await page.evaluate(projectId => (window as any).setView('project', projectId), pid);
  await expect(blocked).toBeVisible();
  await setBlocked(false);
  await expect(blocked).toHaveCount(0);
});

test('shows healthy activity and a retry when ordinary task receipts are unreadable', async ({ orkas }, info) => {
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Release readiness' });
  const pid = project.project_id;
  const fixture = await orkas.electronApp!.evaluate(async (_electron, projectId) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = load('./src/main/features/users.ts').getActiveUserId();
    const tasks = load('./src/main/features/project_tasks.ts') as typeof import('../../src/main/features/project_tasks');
    const chats = load('./src/main/features/chats.ts') as typeof import('../../src/main/features/chats');
    const updates = load('./src/main/features/project_updates.ts') as typeof import('../../src/main/features/project_updates');
    const auto = load('./src/main/features/auto_tasks.ts') as typeof import('../../src/main/features/auto_tasks');
    const fs = load('node:fs') as typeof import('node:fs');
    await tasks.createTask(uid, projectId, { content: 'Review the contract', status: 'review' });
    const ordinary = await chats.createConversation(uid, { title: 'Ordinary task result', projectId });
    const report = await chats.createConversation(uid, { title: 'Scheduled report', projectId });
    const automation = await auto.createTask(uid, { project_id: projectId, title: 'Scheduled report', content: 'Prepare report',
      enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 } });
    if (!automation.ok) throw new Error('automation fixture unavailable');
    const at = Date.now();
    await auto.recordRunStart(uid, automation.task.id, report.conversation_id, new Date(at - 1000).toISOString());
    await auto.recordRunTerminal(uid, automation.task.id, report.conversation_id, 'failed', new Date(at).toISOString());
    await updates.recordUpdateTerminal({ user_id: uid, conversation_id: ordinary.conversation_id, kind: 'task',
      run_id: 'regular', status: 'failed', started_at_ms: at - 1000, finished_at_ms: at });
    const file = load('./src/main/paths.ts').userUpdateTerminalsFile(uid);
    const original = fs.readFileSync(file, 'base64');
    fs.writeFileSync(file, '{"history":');
    return { file, original };
  }, pid);
  const page = orkas.page!;
  const projectFeed = page.locator('#project-recap-list');
  const homeFeed = page.locator('#home-groups');
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(async id => {
      const app = window as any;
      await app.setLang('zh');
      await app.loadProjects(true);
      await app.setView('project', id);
    }, pid);
    await page.locator('#project-recap-tab').click();
    await expect(projectFeed).toContainText('Review the contract');
    await expect(projectFeed).toContainText('Scheduled report');
    await expect(projectFeed).not.toContainText('Ordinary task result');
    await expect(projectFeed).toContainText('部分动态暂时无法加载。');
    await expect(projectFeed.locator('[data-update-retry]')).toBeVisible();
    await expect(page.locator('#project-recap-count')).toHaveText('');
    await page.screenshot({ path: info.outputPath('partial-project-zh.png') });

    await page.setViewportSize({ width: 1024, height: 720 });
    await page.evaluate(async () => { const app = window as any; await app.setLang('en'); await app.setView('new-chat'); });
    await page.getByRole('tab', { name: 'Activity', exact: true }).click();
    await expect(homeFeed).toContainText('Review the contract');
    await expect(homeFeed).toContainText('Scheduled report');
    await expect(homeFeed).not.toContainText('Ordinary task result');
    await expect(homeFeed).toContainText('Some updates are temporarily unavailable.');
    await expect(homeFeed.locator('[data-update-retry]')).toBeVisible();
    await page.screenshot({ path: info.outputPath('partial-home-en.png') });

    await orkas.electronApp!.evaluate((_electron, file) => {
      const fs = (process as any).mainModule.require('node:fs');
      if (fs.readFileSync(file, 'utf8') !== '{"history":') throw new Error('read mutated unavailable receipt');
    }, fixture.file);
  } finally {
    await orkas.electronApp!.evaluate((_electron, input) => {
      (process as any).mainModule.require('node:fs').writeFileSync(input.file, Buffer.from(input.original, 'base64'));
    }, fixture);
  }
  await homeFeed.locator('[data-update-retry]').click();
  await expect(homeFeed).toContainText('Ordinary task result');
  await expect(homeFeed.locator('[data-update-retry]')).toHaveCount(0);
  await expect(homeFeed).toContainText('Review the contract');
});

test('aligns Activity subtitles and shows one line of the public error before opening its task', async ({ orkas }, info) => {
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create',
    { name: 'GTM · 海岸新品发布与渠道运营项目' });
  const message = '服务拒绝了请求 <preview>\n' + '请检查项目配置后重新提交。'.repeat(10);
  await orkas.electronApp!.evaluate(async (_electron, { projectId, message }) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = load('./src/main/features/users.ts').getActiveUserId();
    const chats = load('./src/main/features/chats.ts') as typeof import('../../src/main/features/chats');
    const updates = load('./src/main/features/project_updates.ts') as typeof import('../../src/main/features/project_updates');
    const { conversation_id } = await chats.createConversation(uid, { title: '发布库存', projectId });
    const failures = load('./src/main/features/task_update_failure.ts') as typeof import('../../src/main/features/task_update_failure');
    const event: Parameters<typeof updates.recordUpdateTerminal>[0] = { user_id: uid, conversation_id, run_id: 'publish',
      kind: 'task', status: 'failed', started_at_ms: Date.now() - 1000, finished_at_ms: Date.now(),
      failure: { failure_kind: 'model', failure_reason: 'model_error', error_code: 'custom_error' } };
    failures.setActivityFailure(event, { messageId: 'failed_reply', note: message });
    await updates.recordUpdateTerminal(event);
  }, { projectId: project.project_id, message });
  const page = orkas.page!;
  const row = page.locator('#home-groups .updates-row').filter({ hasText: '发布库存' });
  for (const [lang, width] of [['zh', 1440], ['en', 900], ['ar', 1024]] as const) {
    await page.setViewportSize({ width, height: 740 });
    await page.evaluate(async language => {
      const app = window as any;
      await app.setLang(language);
      await app.loadProjects(true);
      await app.setView('new-chat');
    }, lang);
    await page.locator('#home-tab-activity').click();
    await expect(row).toBeVisible();
    await expect(row.locator('.home-row-source')).toContainText('GTM');
    await row.screenshot({ path: info.outputPath(`activity-failure-${lang}.png`) });
    await expect(row.locator('.updates-row-note')).toHaveText('· ' + message.replace('\n', ' '));
    const layout = await row.evaluate(el => {
      const meta = el.querySelector('.home-row-meta')!;
      const note = el.querySelector('.updates-row-note')!;
      const centers = Array.from(meta.children, child => {
        const range = document.createRange();
        range.selectNodeContents(child.lastChild!);
        const bounds = range.getBoundingClientRect();
        return bounds.top + bounds.height / 2;
      });
      return { difference: Math.max(...centers) - Math.min(...centers), width: note.clientWidth,
        clipped: note.scrollWidth > note.clientWidth && getComputedStyle(note).textOverflow === 'ellipsis',
        lines: meta.clientHeight / parseFloat(getComputedStyle(meta).lineHeight), overflow: el.scrollWidth > el.clientWidth };
    });
    expect(layout.difference).toBeLessThanOrEqual(1);
    expect(layout.width).toBeGreaterThan(40);
    expect(layout).toMatchObject({ clipped: true, lines: 1, overflow: false });
  }
  await row.click();
  await expect(page.locator('#chat-header-title')).toHaveText('发布库存');
});
