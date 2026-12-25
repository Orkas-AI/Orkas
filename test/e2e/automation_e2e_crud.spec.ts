import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { openSidebarEntry, expect, OrkasTestApp, test as base } from './fixtures/orkas';

const { collectLogFiles } = require('./fixtures/electron-log-files.cjs') as { collectLogFiles: (root: string) => string };

const test = base.extend<{ cliModelOrkas: OrkasTestApp }>({
  cliModelOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { cliStub: true, modelStub: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
});

type AutoTask = {
  id: string;
  content: string;
  title?: string;
  enabled?: boolean;
  project_id?: string;
  schedule?: {
    type: string;
    interval_hours?: number;
    weekday?: number;
    day?: number;
    hour?: number;
    minute?: number;
    at?: string;
  };
  end_condition?:
    | { type: 'date'; date: string }
    | { type: 'count'; max_runs: number };
  scheduled_run_count?: number;
  last_run_at?: string;
};

async function openAutomation(page: Page): Promise<void> {
  await openSidebarEntry(page, '#auto-btn');
  await expect(page.locator('#panel-auto')).toHaveClass(/\bactive\b/);
  await expect(page.locator('#auto-add-btn')).toBeVisible();
}

async function selectAiOption(page: Page, mountId: string, label: string): Promise<void> {
  await page.locator(`${mountId} .ai-select-trigger`).click();
  const popover = page.locator('body > .ai-select-popover:not([hidden])');
  await expect(popover).toBeVisible();
  await popover.locator('.ai-select-item').filter({ hasText: label }).click();
}

test.describe('automation', () => {
  // Persistence and schedule-transition cases cross multiple complete
  // Electron lifecycles. Windows cold relaunches can exceed the ordinary
  // one-lifecycle budget even when each user-visible assertion is prompt.
  test.describe.configure({
    timeout: process.platform === 'win32' ? 120_000 : 60_000,
  });

  test('keeps the task form compact and its controls reachable in short windows', async ({ orkas }, testInfo) => {
    const project = await orkas.invoke<{ project: { project_id: string } }>('projects.create', {
      name: 'Release readiness and recurring maintenance project',
    });
    const page = await orkas.relaunch();
    await openAutomation(page);
    await page.locator('#auto-add-btn').click();
    await expect(page.locator('#auto-row-run-device')).toBeHidden();
    await page.locator('#auto-dialog-cancel-btn').click();

    // A remote task exposes both destination selectors; no task is executed or saved.
    await page.evaluate(projectId => (window as any).openAutoTaskDialog({ task: {
      id: 'compact-layout-preview', project_id: projectId,
      title: 'Review recurring release readiness and update the maintenance checklist',
      content: 'Review the release checklist and summarize outstanding maintenance work.',
      enabled: true, schedule: { type: 'daily', hour: 8, minute: 0 },
      device_id: 'other-device', device_name: 'Release-review-Mac-mini-with-a-long-device-name',
    } }), project.project.project_id);
    await expect(page.locator('#auto-row-run-device')).toBeVisible();

    for (const lang of ['en', 'zh']) {
      await page.evaluate(value => (window as any).setLang(value), lang);
      await page.setViewportSize({ width: 1280, height: 800 });
      const rect = (selector: string) => page.locator(selector).boundingBox();
      const [frequency, end, projectBox, device, dialog] = await Promise.all([
        rect('#auto-freq-select'), rect('#auto-end-select'), rect('#auto-row-project'),
        rect('#auto-row-run-device'), rect('.auto-task-dialog'),
      ]);
      expect(Math.abs(frequency!.y - end!.y)).toBeLessThan(2);
      expect(Math.abs(projectBox!.y - device!.y)).toBeLessThan(2);
      expect(device!.x).toBeGreaterThanOrEqual(projectBox!.x + projectBox!.width);
      expect(dialog!.height).toBeLessThan(560);
      await page.locator('#auto-task-dialog-overlay').screenshot({ path: testInfo.outputPath(`compact-form-${lang}.png`) });

      await page.setViewportSize({ width: 800, height: 600 });
      await selectAiOption(page, '#auto-freq-select', lang === 'zh' ? '每月' : 'Monthly');
      await page.locator('#auto-end-select .ai-select-trigger').click();
      await page.locator('#auto-end-select-listbox [data-value="date"]').click();
      await page.locator('#auto-end-date-input').fill('2099-12-31');
      await expect(page.locator('#auto-row-end-date')).toBeVisible();
      const overflow = await page.locator('.auto-task-dialog').evaluate(el => el.scrollWidth > el.clientWidth);
      expect(overflow).toBe(false);
      await page.locator('#auto-submit-btn').scrollIntoViewIfNeeded();
      await expect(page.locator('#auto-submit-btn')).toBeInViewport();
      await page.locator('#auto-task-dialog-overlay').screenshot({ path: testInfo.outputPath(`compact-form-short-${lang}.png`) });
      await page.locator('#auto-freq-select .ai-select-trigger').click();
      await page.locator('#auto-freq-select-listbox [data-value="daily"]').click();
      await page.locator('#auto-end-select .ai-select-trigger').click();
      await page.locator('#auto-end-select-listbox [data-value="none"]').click();
    }
    await page.locator('#auto-dialog-cancel-btn').click();
    await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
    expect((await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list')).tasks).toHaveLength(0);
  });

  test.describe('personal project Agent persistence', () => {
    test('saves and edits a selected personal project Agent across relaunch', async ({ orkas }) => {
      const project = await orkas.invoke<{ project: { project_id: string } }>('projects.create', {
        name: 'Personal automation project',
      });
      const agent = await orkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
        name: 'PersonalAutomationReviewer', description: 'Review project status', category: 'general',
      });
      // The open build keeps local project Agent bindings without hosted
      // shared-to-private conversion or its private-roster implementation.
      const bound = await orkas.invoke<{ bindings: { agents: string[] } }>('projects.bindings.add', {
        projectId: project.project.project_id, kind: 'agent', id: agent.agent.agent_id,
      });
      expect(bound.bindings.agents).toContain(agent.agent.agent_id);
      let page = await orkas.relaunch();
      await openAutomation(page);
      await page.locator('#auto-add-btn').click();
      await selectAiOption(page, '#auto-project-select', 'Personal automation project');
      await page.locator('#auto-recipient-chip').click();
      const picker = page.locator('#agent-picker');
      await expect(picker).toBeVisible();
      await picker.locator(`.skill-picker-item[data-id="${agent.agent.agent_id}"]`).click();
      await expect(page.locator('#auto-recipient-name')).toHaveText('PersonalAutomationReviewer');
      await page.locator('#auto-task-input').fill('Review personal project status');
      await page.locator('#auto-title-input').fill('Personal Agent automation');
      await page.locator('#auto-enabled-input').uncheck();
      await page.locator('#auto-submit-btn').click();
      await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
      const listed = await orkas.invoke<{ tasks: Array<AutoTask & { recipient: { id: string } }> }>(
        'autoTasks.list', { projectId: project.project.project_id },
      );
      expect(listed.tasks).toHaveLength(1);
      expect(listed.tasks[0]).toMatchObject({
        content: 'Review personal project status', enabled: false,
        recipient: { kind: 'agent', id: agent.agent.agent_id },
      });
      page = await orkas.relaunch();
      await openAutomation(page);
      await page.locator(`#auto-list .todo-scope-chip[data-project-id="${project.project.project_id}"]`).click();
      const row = page.locator(`.auto-row[data-task-id="${listed.tasks[0].id}"]`);
      await expect(row).toBeVisible();
      await row.hover();
      await row.locator('.auto-row-more').click();
      await page.locator('.auto-row-menu [data-action="edit"]').click();
      await expect(page.locator('#auto-recipient-name')).toHaveText('PersonalAutomationReviewer');
      await page.locator('#auto-task-input').fill('Review edited personal project status');
      await page.locator('#auto-submit-btn').click();
      await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
      expect((await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', {
        projectId: project.project.project_id,
      })).tasks).toEqual([expect.objectContaining({
        id: listed.tasks[0].id, content: 'Review edited personal project status',
        recipient: expect.objectContaining({ id: agent.agent.agent_id }),
      })]);
    });
  });

  test('refreshes bound Agent names in automation cards and an open editor', async ({ orkas }, testInfo) => {
    const oldName = 'OriginalAutomationReviewer';
    const newName = '自动化发布审核助手';
    const { agent } = await orkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
      name: oldName, description: 'Review release status', category: 'general',
    });
    const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', {
      name: 'Automation rename project',
    });
    await orkas.invoke('projects.bindings.add', { projectId: project.project_id, kind: 'agent', id: agent.agent_id });
    const input = {
      content: 'Review the release status', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
      recipient: { kind: 'agent', id: agent.agent_id, name: oldName },
    };
    const { task: globalTask } = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      ...input, title: 'Global release review',
    });
    const { task: projectTask } = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      ...input, title: 'Project release review', project_id: project.project_id,
    });
    const page = await orkas.relaunch();
    await openAutomation(page);
    const globalChip = page.locator(`#auto-list [data-task-id="${globalTask.id}"] .is-agent`);
    await expect(globalChip).toHaveText(oldName);

    await openSidebarEntry(page, '#agents-btn');
    await page.locator(`.agent-card[data-id="${agent.agent_id}"]`).click();
    await page.locator('#agent-edit-btn').click();
    await page.locator('#agents-detail-name-input').fill(newName);
    await page.locator('#agent-edit-btn').click();
    await expect(page.locator('#agents-detail-name')).toHaveText(newName);
    await openAutomation(page);
    await expect(globalChip).toHaveText(newName);
    await expect(globalChip).toHaveAttribute('title', newName);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: testInfo.outputPath('automation-renamed-global.png') });

    await page.locator(`#projects-list .project-row[data-pid="${project.project_id}"]`).click();
    await page.locator('[data-project-tab="auto"]').click();
    const projectRow = page.locator(`#project-auto-list [data-task-id="${projectTask.id}"]`);
    const projectChip = projectRow.locator('.is-agent');
    await expect(projectChip).toHaveText(newName);
    await projectRow.hover();
    await projectRow.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu [data-action="edit"]').click();
    await expect(page.locator('#auto-recipient-name')).toHaveText(newName);
    const draft = page.locator('#auto-task-input');
    await draft.fill('Review the release status and remaining checks');

    // Refresh the Agent catalog while an edit is in progress, as after a sync pull.
    const nextName = 'ReleaseReviewAutomationLongName';
    await orkas.invoke('agents.update', { agent_id: agent.agent_id, updates: { name: nextName } });
    await page.evaluate(() => (window as any).loadAgents(true, { summary: true }));
    await expect(projectChip).toHaveText(nextName);
    await expect(page.locator('#auto-recipient-name')).toHaveText(nextName);
    await expect(draft).toHaveText('Review the release status and remaining checks');
    await expect(draft).toBeFocused();
    await page.setViewportSize({ width: 800, height: 600 });
    await page.evaluate(() => (window as any).setLang('zh'));
    await page.screenshot({ path: testInfo.outputPath('automation-renamed-editor-narrow.png') });
    await page.locator('#auto-dialog-cancel-btn').click();

    const { tasks } = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(tasks).toEqual(expect.arrayContaining([globalTask, projectTask].map(task => expect.objectContaining({
      id: task.id, content: input.content, recipient: input.recipient,
    }))));
  });

  test('keeps the automation project on rename when the sidebar list is stale', async ({ orkas }, testInfo) => {
    const page = orkas.page!;
    await openAutomation(page);
    // Populate the automation list before the sidebar learns of the new project.
    await page.evaluate(() => (window as any).loadAutoList(true));
    const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Release' });
    const projectId = project.project_id;
    const { task } = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      title: 'Original', content: 'Check the release plan', project_id: projectId,
      schedule: { type: 'daily', hour: 9, minute: 0 }, enabled: false,
    });
    await page.evaluate(() => (window as any).loadAutoList(true));
    const scope = page.locator(`#auto-list .todo-scope-chip[data-project-id="${projectId}"]`);
    await expect(scope).toContainText('Project unavailable');
    await scope.click();
    const row = page.locator(`#auto-list .auto-row[data-task-id="${task.id}"]`);
    const edit = async () => {
      await row.hover();
      await row.locator('.auto-row-more').click();
      await page.locator('.auto-row-menu [data-action="edit"]').click();
    };
    const save = async () => {
      await page.locator('#auto-submit-btn').click();
      await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
    };
    await edit();
    const title = 'Review release readiness and update the project checklist';
    await page.locator('#auto-title-input').fill(title);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('.auto-task-dialog').screenshot({ path: testInfo.outputPath('missing-project-en.png') });
    await save();
    const listed = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId });
    expect(listed.tasks).toEqual([expect.objectContaining({ id: task.id, project_id: projectId, title, enabled: false })]);

    await edit();
    const trigger = page.locator('#auto-project-select .ai-select-trigger');
    await expect(trigger).toContainText('Project unavailable');
    await trigger.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('#auto-project-select-listbox')).toBeHidden();
    await page.evaluate(() => (window as any).setLang('zh'));
    await page.setViewportSize({ width: 800, height: 600 });
    await expect(page.locator('#auto-project-select')).toContainText('项目不可用');
    await page.locator('.auto-task-dialog').screenshot({ path: testInfo.outputPath('missing-project-zh.png') });
    await selectAiOption(page, '#auto-project-select', '全局');
    await save();
    const global = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId: null });
    expect(global.tasks.map(item => item.id)).toEqual([task.id]);
    expect(global.tasks[0].project_id).toBeUndefined();
  });

  test('switches automation projects and keeps the selected scope through project renames', async ({ orkas }, testInfo) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const project10 = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Automation 10' });
    const project2 = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Automation 2' });
    const at = '2099-12-31T09:00:00.000Z';
    const task10 = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      title: 'Release checks', content: 'Check the release plan',
      project_id: project10.project.project_id, schedule: { type: 'one_time', at },
    });
    const longContent = `Summarize project work. ${'Include the relevant details. '.repeat(10)}End of the complete instruction.`;
    const task2 = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      title: 'Project summary', content: longContent,
      project_id: project2.project.project_id, schedule: { type: 'one_time', at },
    });
    await orkas.invoke('autoTasks.create', {
      title: 'Global summary', content: 'Review work across projects', schedule: { type: 'one_time', at },
      recipient: { kind: 'agent', id: 'e2e-release-reviewer', name: 'Release reviewer' },
    });
    const page = await orkas.relaunch();
    await openAutomation(page);
    const scopeNames = page.locator('#auto-list .todo-scope-chip-name');
    await expect(scopeNames).toHaveText(['Global', 'Automation 2', 'Automation 10']);
    await expect(page.locator('#projects-list .project-name')).toHaveText(['Automation 2', 'Automation 10']);
    const globalScope = page.locator('#auto-list .todo-scope-chip[data-project-id=""]');
    const project2Scope = page.locator(`#auto-list .todo-scope-chip[data-project-id="${project2.project.project_id}"]`);
    const project10Scope = page.locator(`#auto-list .todo-scope-chip[data-project-id="${project10.project.project_id}"]`);
    await expect(globalScope).toHaveAttribute('aria-pressed', 'true');
    const globalGroup = page.locator('#auto-list .auto-scope-group[data-project-id=""]');
    await expect(globalGroup.locator('.auto-row-title')).toHaveText('Global summary');
    await expect(globalGroup.locator('.auto-row-chip.is-agent')).toHaveText('Release reviewer');
    await expect(globalGroup.locator('.auto-row-chip.is-device')).toHaveText('This device');
    await project2Scope.click();
    const group2 = page.locator(`#auto-list .auto-scope-group[data-project-id="${project2.project.project_id}"]`);
    const row2 = group2.locator(`.auto-row[data-task-id="${task2.task.id}"]`);
    await expect(row2.locator('.auto-row-chip.is-agent')).toHaveText('Commander');
    await expect(row2.locator('.auto-row-expand, .auto-row-expand-icon')).toHaveCount(0);
    await expect(page.locator('#auto-list .auto-group-head')).toHaveCount(0);
    await row2.click();
    await expect(row2.locator('.auto-row-content')).toHaveText(longContent);
    await expect(row2.locator('.auto-row-convs')).toBeVisible();
    await project10Scope.click();
    const group10 = page.locator(`#auto-list .auto-scope-group[data-project-id="${project10.project.project_id}"]`);
    await expect(group10.locator(`.auto-row[data-task-id="${task10.task.id}"]`)).toBeVisible();
    await expect(group2).toHaveCount(0);

    // Rename through the actual sidebar while Automation remains visible.
    const sidebar10 = page.locator(`#projects-list .project-row[data-pid="${project10.project.project_id}"]`);
    await sidebar10.hover();
    await sidebar10.locator('[data-project-menu]').click();
    await page.locator('#project-row-menu [data-action="rename"]').click();
    const rename = page.locator('input.project-rename-input');
    await rename.fill('Automation 1');
    await rename.press('Enter');
    await expect(scopeNames).toHaveText(['Global', 'Automation 1', 'Automation 2']);
    await expect(page.locator('#projects-list .project-name')).toHaveText(['Automation 1', 'Automation 2']);
    await expect(project10Scope).toHaveAttribute('aria-pressed', 'true');
    await expect(group10.locator(`.auto-row[data-task-id="${task10.task.id}"]`)).toBeVisible();

    // Page-level creation starts in the visible scope, with an editable picker.
    await expect(page.locator('#auto-list .auto-scope-add')).toHaveCount(0);
    await page.locator('#auto-add-btn').click();
    await expect(page.locator('#auto-project-select')).toHaveAttribute('data-value', project10.project.project_id);
    await expect(page.locator('#auto-row-project')).toBeVisible();
    await selectAiOption(page, '#auto-project-select', 'Automation 2');
    await page.locator('#auto-task-input').fill('Cancelled draft');
    await page.evaluate(async () => (window as any).loadAutoList(true));
    await expect(page.locator('#auto-project-select')).toHaveAttribute('data-value', project2.project.project_id);
    await expect(page.locator('#auto-task-input')).toHaveText('Cancelled draft');
    await page.locator('#auto-dialog-cancel-btn').click();
    await page.locator('#auto-add-btn').click();
    await expect(page.locator('#auto-project-select')).toHaveAttribute('data-value', project10.project.project_id);
    await expect(page.locator('#auto-task-input')).toHaveText('');
    await page.locator('#auto-task-dialog-overlay').screenshot({ path: testInfo.outputPath('automation-default-project-en.png') });
    await page.locator('#auto-dialog-cancel-btn').click();

    // The default itself reaches storage without manually selecting a project.
    await project2Scope.click();
    await page.locator('#auto-add-btn').click();
    await expect(page.locator('#auto-project-select')).toHaveAttribute('data-value', project2.project.project_id);
    await page.locator('#auto-task-input').fill('Prepare a project follow-up');
    await page.locator('#auto-title-input').fill('Project follow-up');
    await page.locator('#auto-enabled-input').uncheck();
    await page.locator('#auto-submit-btn').click();
    await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
    await expect(group2.locator('.auto-row-title')).toContainText(['Project follow-up', 'Project summary']);
    const listed = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId: project2.project.project_id });
    expect(listed.tasks.find(task => task.title === 'Project follow-up')).toMatchObject({
      project_id: project2.project.project_id, enabled: false,
    });
    await expect(row2.locator('.auto-row-convs')).toBeVisible();
    const cards = group2.locator('.auto-row');
    await expect(cards).toHaveCount(2);
    const [first, second] = await Promise.all([cards.nth(0).boundingBox(), cards.nth(1).boundingBox()]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.x).toBeCloseTo(second!.x, 0);
    expect(first!.width).toBeCloseTo(second!.width, 0);
    expect(Math.abs(first!.y - second!.y)).toBeGreaterThanOrEqual(Math.min(first!.height, second!.height));
    await globalScope.click();
    await page.locator('#auto-add-btn').click();
    await expect(page.locator('#auto-project-select')).toHaveAttribute('data-value', '');
    await page.locator('#auto-dialog-cancel-btn').click();
    await page.evaluate(async () => (window as any).setLang('zh'));
    await expect(scopeNames).toHaveText(['全局', 'Automation 1', 'Automation 2']);
    await project10Scope.click();
    await expect(group10.locator(`.auto-row[data-task-id="${task10.task.id}"]`)).toBeVisible();
    await page.locator('#auto-add-btn').click();
    await expect(page.locator('#auto-project-select')).toHaveAttribute('data-value', project10.project.project_id);
    await selectAiOption(page, '#auto-project-select', '全局');
    await page.locator('#auto-task-input').fill('Explicit global follow-up');
    await page.locator('#auto-enabled-input').uncheck();
    await page.setViewportSize({ width: 800, height: 850 });
    await page.locator('#auto-task-dialog-overlay').screenshot({ path: testInfo.outputPath('automation-project-override-zh.png') });
    await page.locator('#auto-submit-btn').click();
    await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();
    const globalTasks = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId: null });
    expect(globalTasks.tasks.find(task => task.content === 'Explicit global follow-up')).toMatchObject({ enabled: false });
    expect(globalTasks.tasks.find(task => task.content === 'Explicit global follow-up')?.project_id).toBeUndefined();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: testInfo.outputPath('automation-project-groups.png') });
    await page.setViewportSize({ width: 800, height: 850 });
    await expect(group10.locator(`.auto-row[data-task-id="${task10.task.id}"]`)).toBeVisible();
    const overflow = await page.locator('#auto-list').evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(overflow).toBe(false);
    await page.screenshot({ path: testInfo.outputPath('automation-project-groups-narrow.png') });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(`#projects-list .project-row[data-pid="${project2.project.project_id}"]`).click();
    await page.locator('[data-project-tab="auto"]').click();
    const projectCards = page.locator('#project-auto-list > .auto-row');
    await expect(projectCards).toHaveCount(2);
    const [projectFirst, projectSecond] = await Promise.all([
      projectCards.nth(0).boundingBox(), projectCards.nth(1).boundingBox(),
    ]);
    expect(projectFirst).not.toBeNull();
    expect(projectSecond).not.toBeNull();
    expect(projectSecond!.y - (projectFirst!.y + projectFirst!.height)).toBeGreaterThanOrEqual(10);

    // The project panel must retire both the cards and their menu
    // before the next project's automation tab is even opened.
    await projectCards.first().hover();
    await projectCards.first().locator('.auto-row-more').click();
    const menu = page.locator('#auto-row-menu-popover');
    await expect(menu).toBeVisible();
    await sidebar10.click();
    await expect(menu).toBeHidden();
    await expect(projectCards).toHaveCount(0);
    await page.locator('[data-project-tab="auto"]').click();
    await expect(projectCards).toHaveCount(1);
    await expect(projectCards).toHaveAttribute('data-task-id', task10.task.id);
    await page.setViewportSize({ width: 800, height: 720 });
    await projectCards.focus();
    await projectCards.locator('.auto-row-more').press('Enter');
    await expect(menu).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('project-automation-menu-zh.png') });
    await menu.locator('[data-action="toggle-enabled"]').click();
    await expect(projectCards).toHaveClass(/is-disabled/);
    const saved = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', {});
    expect(saved.tasks.find(task => task.id === task10.task.id)?.enabled).toBe(false);
    expect(saved.tasks.find(task => task.id === task2.task.id)?.enabled).toBe(true);
  });

  test('leaves retired container markup inert and keeps a saved automation across relaunch', async ({ modelOrkas }) => {
    // `<auto-task>` was retired on 2026-09-13 (review P3-2): the `auto_tasks`
    // tool is the only writer, so markup in a reply — including markup quoted
    // from a page — must create nothing, while the request still advertises the
    // tool. Tool-driven creation is covered in `auto_tasks_tool.test.ts`; this
    // case owns the app-level inertness and the persistence of a saved task.
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    let page = modelOrkas.page;
    modelOrkas.setModelTextReplies([[
      '<auto-task>',
      '<action>create</action>',
      '<title>E2E Daily Wrap-up</title>',
      '<content>Review unfinished work and choose tomorrow’s first task.</content>',
      '<schedule>{"type":"daily","hour":19,"minute":45}</schedule>',
      '<recipient>{"kind":"commander"}</recipient>',
      '</auto-task>',
      '将创建每日收尾提醒。',
    ].join('\n')]);

    await page.locator('#new-chat-btn').click();
    await page.locator('#new-chat-input').fill('每天晚上 7:45 提醒我复盘未完成事项，并选出明天第一件事。');
    await page.locator('#new-chat-send-btn').click();

    const final = page.locator('#chat-history .chat-message.assistant [data-role="final"]').last();
    await expect(final).toContainText('将创建每日收尾提醒', { timeout: 20_000 });
    await expect(final).not.toContainText('<auto-task>');
    await expect(final).not.toContainText('Automation created');
    expect(modelOrkas.modelRequests).toHaveLength(1);
    const requestText = JSON.stringify(modelOrkas.modelRequests[0]);
    expect(requestText).toContain('auto_tasks');
    expect(requestText).not.toContain('**auto-tasks**');
    expect((await modelOrkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list')).tasks).toHaveLength(0);

    const saved = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      title: 'E2E Daily Wrap-up',
      content: 'Review unfinished work and choose tomorrow’s first task.',
      schedule: { type: 'daily', hour: 19, minute: 45 },
    });
    expect(saved.task.enabled).toBe(true);

    page = await modelOrkas.relaunch();
    await openAutomation(page);
    await expect(page.locator('.auto-row', { hasText: 'E2E Daily Wrap-up' })).toBeVisible();
    const listed = await modelOrkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(listed.tasks).toHaveLength(1);
    expect(listed.tasks[0]).toMatchObject({
      title: 'E2E Daily Wrap-up',
      content: 'Review unfinished work and choose tomorrow’s first task.',
      enabled: true,
      schedule: { type: 'daily', hour: 19, minute: 45 },
    });
    expect(modelOrkas.modelRequests).toHaveLength(1);
  });

  test('shows a scheduled run as running before opening its conversation', async ({ modelOrkas }, testInfo) => {
    const page = modelOrkas.page!;
    modelOrkas.setModelMode('controlled-slow');
    // This case owns a running scheduled task after the boot subscription is
    // connected, rather than a fire during the deliberately deferred warmup.
    await page.waitForFunction('typeof _autoEventsHandle !== "undefined" && _autoEventsHandle !== null');
    const created = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Summarize the release checks',
      title: 'Scheduled status check',
      schedule: { type: 'one_time', at: new Date(Date.now() + 1_500).toISOString() },
    });
    let cid = '';
    await expect.poll(async () => {
      const result = await modelOrkas.invoke<{
        conversations: Array<{ conversation_id: string; origin_auto_task_id?: string }>;
      }>('conversations.list');
      cid = result.conversations.find(item => item.origin_auto_task_id === created.task.id)?.conversation_id || '';
      return cid;
    }, { timeout: 30_000 }).not.toBe('');
    await expect.poll(() => modelOrkas.modelRequests.length).toBe(1);
    const row = page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`);
    await expect(row).toBeVisible();
    await expect(row.locator('.conv-status-badge.is-streaming')).toBeVisible();
    await expect(page.locator('#panel-new-chat')).toHaveClass(/\bactive\b/);
    await page.screenshot({ path: testInfo.outputPath('scheduled-running-status.png') });
    modelOrkas.releaseControlledModelChunk();
    modelOrkas.finishControlledModelStream();
    await expect(row.locator('.conv-status-badge.is-streaming')).toHaveCount(0);
    expect(modelOrkas.modelRequests).toHaveLength(1);
  });

  test('fires while the runnable app is locked or idle', async ({ modelOrkas }) => {
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = modelOrkas.page;

    await modelOrkas.setSystemIdleStateForTest('locked');
    const locked = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Run while the screen is locked but the app remains runnable',
      title: 'E2E Locked Automation',
      schedule: { type: 'one_time', at: new Date(Date.now() + 1_500).toISOString() },
    });

    let conversations = await modelOrkas.invoke<{
      conversations: Array<{ conversation_id: string; origin_auto_task_id?: string }>;
    }>('conversations.list');
    await expect.poll(async () => {
      conversations = await modelOrkas.invoke<{
        conversations: Array<{ conversation_id: string; origin_auto_task_id?: string }>;
      }>('conversations.list');
      return conversations.conversations.filter(
        (item) => item.origin_auto_task_id === locked.task.id,
      ).length;
    }, { timeout: 30_000 }).toBe(1);

    let listed = await modelOrkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(listed.tasks.find((task) => task.id === locked.task.id)).toMatchObject({
      enabled: false,
      last_run_at: expect.any(String),
    });

    await modelOrkas.setSystemIdleStateForTest('idle');
    const idle = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Run while the system is idle but awake',
      title: 'E2E Idle Automation',
      schedule: { type: 'one_time', at: new Date(Date.now() + 1_500).toISOString() },
    });

    await expect.poll(async () => {
      conversations = await modelOrkas.invoke<{
        conversations: Array<{ conversation_id: string; origin_auto_task_id?: string }>;
      }>('conversations.list');
      return conversations.conversations.filter(
        (item) => item.origin_auto_task_id === idle.task.id,
      ).length;
    }, { timeout: 30_000 }).toBe(1);
    const idleConversationId = conversations.conversations.find(
      (item) => item.origin_auto_task_id === idle.task.id,
    )?.conversation_id;
    expect(idleConversationId).toBeTruthy();
    await expect(page.locator(
      `#conversation-list .conv-item[data-cid="${idleConversationId}"]`,
    )).toBeVisible();

    listed = await modelOrkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(listed.tasks.find((task) => task.id === idle.task.id)).toMatchObject({
      enabled: false,
      last_run_at: expect.any(String),
    });
    expect(conversations.conversations.filter(
      (item) => item.origin_auto_task_id === locked.task.id,
    )).toHaveLength(1);
  });

  test('runs from the row menu, opens the conversation, and preserves the next scheduled run', async ({ modelOrkas }) => {
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = modelOrkas.page;
    const created = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Run this automation on demand',
      title: 'E2E Manual Run',
      enabled: false,
      schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
    });
    const taskId = created.task.id;

    await openAutomation(page);
    const row = page.locator('.auto-row', { hasText: 'Run this automation on demand' });
    await expect(row).toHaveClass(/\bis-disabled\b/);
    const more = row.locator('.auto-row-more');
    await page.locator('#auto-add-btn').hover();
    await expect(more).toHaveCSS('opacity', '0');
    await row.hover();
    await expect(more).toHaveCSS('opacity', '1');
    const [rowBox, moreBox] = await Promise.all([
      row.boundingBox(),
      more.boundingBox(),
    ]);
    expect(rowBox).not.toBeNull();
    expect(moreBox).not.toBeNull();
    expect(moreBox!.width).toBeLessThanOrEqual(22);
    expect(moreBox!.y - rowBox!.y).toBeLessThanOrEqual(18);
    expect((rowBox!.x + rowBox!.width) - (moreBox!.x + moreBox!.width)).toBeLessThanOrEqual(18);
    // Schedule information follows the preview and uses the whole card width.
    const scheduleBox = await row.locator('.auto-row-schedule').boundingBox();
    const contentBox = await row.locator('.auto-row-content').boundingBox();
    expect(scheduleBox!.y).toBeGreaterThanOrEqual(contentBox!.y + contentBox!.height + 8);
    expect(scheduleBox!.width).toBeGreaterThanOrEqual(rowBox!.width - 36);
    const titleBox = await row.locator('.auto-row-title').boundingBox();
    expect(titleBox!.y - rowBox!.y).toBeLessThanOrEqual(18);
    await expect(row.locator('.auto-row-lastrun')).toHaveCount(0);
    await more.click();
    const runItem = page.locator('.auto-row-menu .auto-row-menu-item[data-action="run-now"]');
    await expect(runItem).toHaveText('Run now');
    await runItem.click();

    await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
    await expect(page.locator('#chat-history .chat-message.user')).toContainText(
      'Run this automation on demand',
    );

    await expect.poll(async () => {
      const result = await modelOrkas.invoke<{
        conversations: Array<{ origin_auto_task_id?: string }>;
      }>('conversations.list');
      return result.conversations.filter((item) => item.origin_auto_task_id === taskId).length;
    }).toBe(1);

    const listed = await modelOrkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(listed.tasks[0]).toMatchObject({
      id: taskId,
      enabled: false,
      schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
    });
    expect(listed.tasks[0].last_run_at).toBeUndefined();
  });

  test.describe('attachment availability', () => {
    test('keeps new automation inputs staged and clears local files on cancel', async ({ modelOrkas: app }) => {
      const page = app.page!;
      await openAutomation(page);
      await page.locator('#auto-add-btn').click();
      await page.evaluate(async () => {
        await (window as any)._autoUploadFilesFromComposer([new File(['input'], 'private.txt')], 'paste');
      });
      await expect(page.locator('#auto-task-attachments [data-name="private.txt"]:not(.is-uploading)')).toBeVisible();
      const root = path.join(app.workspaceRoot, 'account-e2e');
      const hasInput = (dir: string) => existsSync(dir) &&
        readdirSync(dir, { recursive: true }).some(file => path.basename(String(file)) === 'private.txt');
      const committed = path.join(root, 'cloud', 'auto_tasks');
      const local = path.join(root, 'local', 'automation-attachment-edits');
      expect(hasInput(committed)).toBe(false);
      expect(hasInput(local)).toBe(true);
      await page.locator('#auto-dialog-cancel-btn').click();
      await expect.poll(() => hasInput(local)).toBe(false);
      expect(hasInput(committed)).toBe(false);
      expect(await app.invoke('autoTasks.list')).toMatchObject({ tasks: [] });
    });

    test('waits for overlapping drops and delivers both files on the first run', async ({ modelOrkas: app }, info) => {
      const page = app.page!;
      await page.evaluate(async () => { await (window as any).setLang('en'); });
      await openAutomation(page);
      await page.locator('#auto-add-btn').click();
      const input = page.locator('#auto-task-input');
      await input.fill('Compare both inputs');
      await page.locator('#auto-enabled-input').uncheck();
      await input.evaluate(el => {
        // Hold only the first read, before its upload chip exists.
        const read = File.prototype.arrayBuffer;
        File.prototype.arrayBuffer = async function () {
          if (this.name === 'first.txt') {
            File.prototype.arrayBuffer = read;
            await new Promise<void>(resolve => { (window as any).releaseFirstRead = resolve; });
          }
          return read.call(this);
        };
        for (const name of ['first.txt', 'second.txt']) {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(new File(['Contents of ' + name], name, { type: 'text/plain' }));
          el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
        }
      });
      await page.waitForFunction(() => typeof (window as any).releaseFirstRead === 'function');
      await expect(page.locator('#auto-task-attachments [data-name="second.txt"]:not(.is-uploading)')).toBeVisible();
      const list = async () => (await app.invoke<{ tasks: Array<{ id: string; attachments: string[] }> }>('autoTasks.list')).tasks;
      const save = page.locator('#auto-submit-btn');
      await save.click();
      const alert = page.getByRole('alertdialog');
      await expect(alert).toContainText(/attachments.*uploading/i);
      expect(await list()).toEqual([]);
      await page.screenshot({ path: info.outputPath('attachment-pending.png') });
      await alert.locator('[data-act="ok"]').click();
      await page.evaluate(() => (window as any).releaseFirstRead());
      await expect(page.locator('#auto-task-attachments .chat-attach-chip:not(.is-uploading)')).toHaveCount(2);
      await save.click();
      await expect(input).toBeHidden();
      const tasks = await list();
      expect(tasks).toHaveLength(1);
      const [{ id, attachments }] = tasks;
      expect(attachments).toEqual(['first.txt', 'second.txt']);
      for (const name of attachments) {
        const file = path.join(app.workspaceRoot, 'account-e2e', 'cloud', 'auto_tasks', id, 'attachments', name);
        expect(readFileSync(file, 'utf8')).toBe('Contents of ' + name);
      }
      app.setModelTextReplies(['Received both inputs.']);
      const row = page.locator(`.auto-row[data-task-id="${id}"]`);
      await row.hover();
      await row.locator('.auto-row-more').click();
      await page.locator('.auto-row-menu [data-action="run-now"]').click();
      await expect(page.locator('#chat-history .chat-message.assistant[data-finalized="1"]')).toContainText('Received both inputs.');
      expect(app.modelRequests).toHaveLength(1);
      for (const name of attachments) expect(JSON.stringify(app.modelRequests[0])).toContain(name);
    });

    test('delivers both same-name files from a single drop in selection order', async ({ modelOrkas: app }) => {
      const page = app.page!;
      await openAutomation(page);
      await page.locator('#auto-add-btn').click();
      const input = page.locator('#auto-task-input');
      await input.fill('Compare the two reports');
      await page.locator('#auto-enabled-input').uncheck();
      await input.evaluate(el => {
        const dataTransfer = new DataTransfer();
        for (const body of ['first', 'second']) {
          dataTransfer.items.add(new File([body], 'report.txt', { type: 'text/plain' }));
        }
        el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
      });
      const names = ['report.txt', 'report (2).txt'];
      const chips = page.locator('#auto-task-attachments .chat-attach-chip:not(.is-uploading)');
      await expect(chips).toHaveCount(2);
      expect(await chips.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-name')))).toEqual(names);
      await page.locator('#auto-submit-btn').click();
      await expect(input).toBeHidden();
      const list = async () => (await app.invoke<{ tasks: Array<{ id: string; attachments: string[]; conversation_id: string }> }>('autoTasks.list')).tasks;
      const [saved] = await list();
      expect(saved.attachments).toEqual(names);
      app.setModelTextReplies(['Compared both reports.']);
      const row = page.locator(`.auto-row[data-task-id="${saved.id}"]`);
      await row.hover();
      await row.locator('.auto-row-more').click();
      await page.locator('.auto-row-menu [data-action="run-now"]').click();
      await expect(page.locator('#chat-history .chat-message.assistant[data-finalized="1"]')).toContainText('Compared both reports.');
      const [run] = await list();
      const dir = path.join(app.workspaceRoot, 'account-e2e', 'cloud', 'chat_attachments', run.conversation_id);
      expect(names.map(name => readFileSync(path.join(dir, name), 'utf8'))).toEqual(['first', 'second']);
    });

    test('keeps saved automation files until a replacement and a removal are submitted together', async ({ modelOrkas: app }) => {
      const page = app.page!;
      const { id } = await app.invoke<{ id: string }>('autoTasks.allocateDraftId');
      const attachments = ['report.txt', 'notes.txt'];
      for (const name of attachments) {
        await app.invoke('autoTasks.attachments.upload', { taskId: id, name, dataBase64: Buffer.from('original').toString('base64') });
      }
      await app.invoke('autoTasks.create', {
        id, content: 'Review both inputs', attachments, enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
      });
      const file = (name: string) => path.join(app.workspaceRoot, 'account-e2e', 'cloud', 'auto_tasks', id, 'attachments', name);
      const draftRoot = path.join(app.workspaceRoot, 'account-e2e', 'local', 'automation-attachment-edits', id);
      const saved = async () => (await app.invoke<{ tasks: Array<{ id: string; attachments: string[] }> }>('autoTasks.list'))
        .tasks.find(task => task.id === id)?.attachments;
      const edit = async () => {
        const row = page.locator(`.auto-row[data-task-id="${id}"]`);
        await row.hover();
        await row.locator('.auto-row-more').click();
        await page.locator('.auto-row-menu [data-action="edit"]').click();
        await page.locator('#auto-task-attachments [data-name="notes.txt"] .chat-attach-remove').click();
        await expect(page.locator('#auto-task-attachments .chat-attach-chip')).toHaveCount(1);
        await page.evaluate(async () => {
          await (window as any)._autoUploadFilesFromComposer([new File(['revised'], 'report.txt')], 'paste');
        });
      };
      await openAutomation(page);
      await edit();
      expect(existsSync(draftRoot)).toBe(true);
      await page.locator('#auto-dialog-cancel-btn').click();
      await expect.poll(() => existsSync(draftRoot)).toBe(false);
      expect(await saved()).toEqual(attachments);
      for (const name of attachments) expect(readFileSync(file(name), 'utf8')).toBe('original');
      await edit();
      await page.locator('#auto-task-input').fill('x'.repeat(8001));
      await page.locator('#auto-submit-btn').click();
      await page.getByRole('alertdialog').locator('[data-act="ok"]').click();
      for (const name of attachments) expect(readFileSync(file(name), 'utf8')).toBe('original');
      const input = page.locator('#auto-task-input');
      await input.press('ControlOrMeta+a');
      await input.press('Backspace');
      await page.keyboard.insertText('Read the revised report');
      await expect(input).toHaveText('Read the revised report');
      await page.locator('#auto-submit-btn').click();
      await expect(page.locator('#auto-task-input')).toBeHidden();
      expect(await saved()).toEqual(['report.txt']);
      expect(readFileSync(file('report.txt'), 'utf8')).toBe('revised');
      expect(existsSync(file('notes.txt'))).toBe(false);
      expect(existsSync(draftRoot)).toBe(false);
    });

    for (const source of ['manual', 'scheduled'] as const) {
      test(`reports a missing input at ${source} trigger and can run after the input returns`, async ({ modelOrkas }, info) => {
        const page = modelOrkas.page!;
        await page.evaluate(async () => { await (window as any).setLang('en'); });
        const { id } = await modelOrkas.invoke<{ id: string }>('autoTasks.allocateDraftId');
        // This case exercises an on-time trigger. Deferred boot can otherwise
        // start after the deadline and schedule a separate one-minute catch-up.
        if (source === 'scheduled') await modelOrkas.electronApp!.evaluate(() => {
          const auto = (process as any).mainModule.require('./src/main/features/auto_tasks.ts');
          auto.startScheduler();
        });
        const names = ['current.md', 'baseline.md'];
        const upload = (name: string) => modelOrkas.invoke('autoTasks.attachments.upload', {
          taskId: id, name, dataBase64: Buffer.from(`Fixture input for ${name}`).toString('base64'),
        });
        for (const name of names) expect(await upload(name)).toMatchObject({ ok: true, name });
        await modelOrkas.invoke('autoTasks.create', {
          id, title: 'Compare inputs', content: 'Compare both source documents.',
          attachments: names, enabled: source === 'scheduled',
          schedule: { type: 'one_time', at: new Date(Date.now() + 3_000).toISOString() },
        });
        unlinkSync(path.join(modelOrkas.workspaceRoot, 'account-e2e', 'cloud', 'auto_tasks', id, 'attachments', names[1]));
        expect(await modelOrkas.invoke('autoTasks.attachments.list', { taskId: id })).toMatchObject({ items: [names[0]] });
        await openAutomation(page);
        const row = page.locator(`.auto-row[data-task-id="${id}"]`);
        const runFromMenu = async () => {
          await row.hover();
          await row.locator('.auto-row-more').click();
          await page.locator('.auto-row-menu [data-action="run-now"]').click();
        };
        if (source === 'manual') await runFromMenu();
        const toast = page.locator('.ui-toast.is-error', { hasText: 'Some attachments could not be read. Upload them again and retry.' });
        await expect(toast).toHaveCount(1);
        await expect(toast).toBeVisible();
        await page.screenshot({ path: info.outputPath(`attachments-unavailable-${source}.png`) });
        await expect(page.locator('#panel-auto')).toHaveClass(/\bactive\b/);
        await expect(page.locator('.ui-dialog-overlay:visible')).toHaveCount(0);
        expect(modelOrkas.modelRequests).toHaveLength(0);
        const conversations = await modelOrkas.invoke<{ conversations: Array<{ origin_auto_task_id?: string }> }>('conversations.list');
        expect(conversations.conversations.filter(item => item.origin_auto_task_id === id)).toHaveLength(0);

        const launchReminders = async () => {
          const feed = await modelOrkas.invoke<{ attention: Array<{ id: string; launchFailure?: string }> }>('projects.updates.list');
          return feed.attention.filter(item => item.id === id && item.launchFailure);
        };
        expect(await launchReminders()).toHaveLength(source === 'scheduled' ? 1 : 0);
        expect(await upload(names[1])).toMatchObject({ ok: true, name: names[1] });
        modelOrkas.setModelTextReplies(['Received both inputs.']);
        await runFromMenu();
        await expect(page.locator('#chat-history .chat-message.assistant[data-finalized="1"]')).toContainText('Received both inputs.');
        const delivered = page.locator('#chat-history .chat-message.user .chat-msg-attach');
        await expect(delivered).toHaveCount(2);
        for (const name of names) await expect(delivered.filter({ hasText: name })).toBeVisible();
        expect(modelOrkas.modelRequests).toHaveLength(1);
        for (const name of names) expect(JSON.stringify(modelOrkas.modelRequests[0])).toContain(name);
        expect(await launchReminders()).toEqual([]);
        await openAutomation(page);
        await row.click();
        await expect(row.locator('.auto-launch-failure')).toHaveCount(source === 'scheduled' ? 1 : 0);
        await expect(row.locator('.auto-row-convs-head')).toHaveText(source === 'scheduled' ? 'Runs (2)' : 'Runs (1)');
        await expect(row.locator('.conv-item')).toHaveCount(1);
      });
    }
  });

  test('admits two concurrent first launches to one conversation before model completion', async ({ modelOrkas }) => {
    const app = modelOrkas;
    const { task } = await app.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Check the report.', title: 'Concurrent launches', enabled: false,
      schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
    });
    app.setModelMode('controlled-slow');
    try {
      const launch = () => app.invoke<{ ok: boolean; cid: string }>('autoTasks.runNow', { taskId: task.id });
      const [first, second] = await Promise.all([launch(), launch()]);
      expect(first).toMatchObject({ ok: true, cid: expect.any(String) });
      expect(second).toMatchObject({ ok: true, cid: first.cid });
      const { conversations } = await app.invoke<{
        conversations: Array<{ conversation_id: string; origin_auto_task_id?: string }>;
      }>('conversations.list');
      expect(conversations.filter(row => row.origin_auto_task_id === task.id))
        .toMatchObject([{ conversation_id: first.cid }]);
      const { tasks } = await app.invoke<{ tasks: Array<AutoTask & { conversation_id?: string; run_count?: number }> }>(
        'autoTasks.list',
      );
      expect(tasks.find(row => row.id === task.id)).toMatchObject({
        conversation_id: first.cid, run_count: 2, enabled: false,
      });
      await expect.poll(() => app.modelRequests.length).toBe(1);
    } finally {
      app.releaseControlledModelChunk();
      app.finishControlledModelStream();
    }
    await expect.poll(() => app.modelRequests.length, { timeout: 20_000 }).toBe(2);
  });

  test.describe('queued automation run facts', () => {

    async function startReport(app: OrkasTestApp) {
      const { task } = await app.invoke<{ task: AutoTask }>('autoTasks.create', {
        title: 'Weekly report', content: 'Compare orders with the previous week.', enabled: false,
        schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
      });
      const launch = () => app.invoke<{ cid: string }>('autoTasks.runNow', { taskId: task.id });
      app.setModelMode('controlled-slow');
      const { cid } = await launch();
      await expect.poll(() => app.modelRequests.length).toBe(1);
      type Row = { task_id: string; status: string; turn_id: string; absorbed_into_turn_id?: string };
      const board = async () => (await app.invoke<{ tasks: Row[] }>('groupChat.tasks.list', { cid })).tasks;
      return { task, cid, launch, board };
    }

    function finishReport(app: OrkasTestApp) {
      app.setModelMode('success');
      app.releaseControlledModelChunk();
      app.finishControlledModelStream();
    }

    test('keeps a live correction in the report and its handoff note out of an independent queued question', async ({ modelOrkas: app }) => {
      const { task, cid, board } = await startReport(app);
      const correction = 'Include the new shipping totals.';
      const question = 'Separately check the support desk hours.';
      const marker = 'Weekly orders reference 738103';
      try {
        expect(JSON.stringify(app.modelRequests[0])).toContain('## This automation run');
        await app.electronApp!.evaluate((_, { task, marker }) => {
          const load = (process as any).mainModule.require.bind((process as any).mainModule);
          const uid = load('./src/main/features/users.ts').getActiveUserId();
          const note = load('./src/main/features/auto_tasks.ts').handoffNotePath(uid, task);
          load('node:fs').writeFileSync(note, marker);
        }, { task, marker });
        expect(await app.invoke('groupChat.send', { cid, content: correction })).toMatchObject({ ok: true });
        const queued = (await board()).find(row => row.status === 'queued')!;
        expect(await app.invoke('groupChat.tasks.sendNow', { cid, task_id: queued.task_id })).toMatchObject({ ok: true });
        expect(await app.invoke('groupChat.send', { cid, content: question })).toMatchObject({ ok: true });
      } finally {
        finishReport(app);
      }
      await expect.poll(async () => (await board()).filter(row => row.status === 'done').length).toBe(3);
      const rows = await board();
      expect(rows[1].absorbed_into_turn_id).toBe(rows[0].turn_id);
      expect(rows[2].absorbed_into_turn_id).toBeUndefined();
      const requests = app.modelRequests.map(request => JSON.stringify(request));
      expect(requests[1]).toContain(correction);
      expect(requests[1]).not.toContain(question);
      const independent = requests.at(-1)!;
      expect(independent).toContain(question);
      expect(independent).not.toContain(marker);
      expect(independent).not.toContain('## This automation run');
    });

    test('keeps a completed report when an independent queued question fails', async ({ modelOrkas: app }) => {
      const { task, cid, launch, board } = await startReport(app);
      try {
        expect(await app.invoke('groupChat.send', { cid, content: 'How many vowels are in spring?' })).toMatchObject({ ok: true });
      } finally {
        app.setModelMode('http-error');
        app.releaseControlledModelChunk();
        app.finishControlledModelStream();
      }
      await expect.poll(async () => (await board()).map(row => row.status), { timeout: 45000 }).toEqual(['done', 'failed']);
      const count = app.modelRequests.length;
      expect(count).toBeGreaterThan(1);
      for (let i = 1; i < count; i++) app.expectApiFailure('POST', '/api/v1/chat/completions', 500);
      type Facts = AutoTask & { last_run?: { status: string } };
      const saved = async () => (await app.invoke<{ tasks: Facts[] }>('autoTasks.list')).tasks.find(row => row.id === task.id);
      await expect.poll(saved).toMatchObject({ last_run: { status: 'completed' } });
      app.setModelMode('success');
      await launch();
      await expect.poll(() => app.modelRequests.length).toBeGreaterThan(count);
      expect(JSON.stringify(app.modelRequests[count])).toContain('ended with status completed.');
      await expect.poll(saved).toMatchObject({ last_run: { status: 'completed' } });
    });

    test('records cancellation of a queued run even when the running report succeeds', async ({ modelOrkas: app }) => {
      const { task, cid, launch, board } = await startReport(app);
      try {
        expect(await launch()).toMatchObject({ ok: true, cid });
        const queued = (await board()).find(row => row.status === 'queued')!;
        expect(await app.invoke('groupChat.tasks.cancel', { cid, task_id: queued.task_id }))
          .toMatchObject({ ok: true, scope: 'queued' });
      } finally {
        finishReport(app);
      }
      await expect.poll(async () => (await board()).map(row => row.status)).toEqual(['done', 'cancelled']);
      type Facts = AutoTask & { previous_run?: { status: string }; last_run?: { status: string } };
      const saved = async () => (await app.invoke<{ tasks: Facts[] }>('autoTasks.list')).tasks.find(row => row.id === task.id);
      await expect.poll(saved).toMatchObject({ previous_run: { status: 'completed' }, last_run: { status: 'cancelled' } });
      expect(app.modelRequests).toHaveLength(1);
      expect(await launch()).toMatchObject({ ok: true, cid });
      await expect.poll(() => app.modelRequests.length).toBe(2);
      expect(JSON.stringify(app.modelRequests[1])).toContain('ended with status cancelled.');
      await expect.poll(saved).toMatchObject({ last_run: { status: 'completed' } });
    });

    test('gives the next run the prior run’s own completed result while continuing in the same conversation', async ({ modelOrkas: app }) => {
      const { task } = await app.invoke<{ task: AutoTask }>('autoTasks.create', {
        title: 'Review the report', content: 'Review the report.', enabled: false,
        schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
      });
      const launch = () => app.invoke<{ cid: string }>('autoTasks.runNow', { taskId: task.id });
      type Run = { cid: string; started_at: string; ended_at?: string; status: string };
      type Facts = AutoTask & { run_count?: number; previous_run?: Run; last_run?: Run };
      const saved = async () => (await app.invoke<{ tasks: Facts[] }>('autoTasks.list'))
        .tasks.find(row => row.id === task.id);
      app.setModelMode('controlled-slow');
      let first: { cid: string };
      let firstStarted: string | undefined;
      try {
        first = await launch();
        await expect.poll(() => app.modelRequests.length).toBe(1);
        firstStarted = (await saved())?.last_run?.started_at;
        expect(firstStarted).toBeTruthy();
        expect(await launch()).toMatchObject({ ok: true, cid: first.cid });
        expect(await saved()).toMatchObject({
          run_count: 2, previous_run: { cid: first.cid, started_at: firstStarted, status: 'running' },
        });
        expect(app.modelRequests).toHaveLength(1);
        app.setModelMode('success');
      } finally {
        app.releaseControlledModelChunk();
        app.finishControlledModelStream();
      }
      await expect.poll(() => app.modelRequests.length).toBe(2);
      expect(JSON.stringify(app.modelRequests[1])).toContain(
        `The previous run started ${firstStarted} in this conversation and ended with status completed.`,
      );
      await expect.poll(saved).toMatchObject({
        run_count: 2, last_run: { cid: first.cid, status: 'completed' },
        previous_run: { cid: first.cid, started_at: firstStarted, status: 'completed', ended_at: expect.any(String) },
      });
      const unread = () => app.page!.evaluate(cid => (window as any).TaskUnread.list()
        .find((row: { cid: string }) => row.cid === cid)?.finishedAt as number | undefined, first.cid);
      await expect.poll(unread).toBeGreaterThan(0);
      const at = (await unread())!;
      const recent = async (time: number) => (await app.invoke<{ recent: Array<{ id: string }> }>(
        'projects.updates.list', { unreadRuns: [[first.cid, time]] },
      )).recent.filter(row => row.id === first.cid);
      expect(await recent(at)).toEqual([expect.objectContaining({ kind: 'automation', status: 'completed', at })]);
      expect(await recent(at - 1)).toEqual([]);
      expect(app.modelRequests).toHaveLength(2);
    });
  });

  test.describe('bound conversation lookup', () => {

    test('reuses the bound conversation after a read fault and replaces it only after deletion', async ({ modelOrkas: app }) => {
      const uid = 'account-e2e';
      const { task } = await app.invoke<{ task: AutoTask }>('autoTasks.create', {
        title: 'Continue the same report', content: 'Read the report.', enabled: false,
        schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
      });
      const launch = () => app.invoke<{ cid: string }>('autoTasks.runNow', { taskId: task.id });
      type RunFacts = AutoTask & { conversation_id?: string; run_count?: number; last_run?: { status: string } };
      const saved = async () => (await app.invoke<{ tasks: RunFacts[] }>('autoTasks.list'))
        .tasks.find(row => row.id === task.id);
      const liveConversationIds = async () => (await app.invoke<{
        conversations: Array<{ conversation_id: string; origin_auto_task_id?: string }>;
      }>('conversations.list')).conversations.filter(row => row.origin_auto_task_id === task.id)
        .map(row => row.conversation_id);
      const waitForRun = async (count: number, cid: string) => {
        await expect.poll(saved).toMatchObject({ conversation_id: cid, run_count: count, last_run: { status: 'completed' } });
        expect(app.modelRequests).toHaveLength(count);
        expect(await liveConversationIds()).toEqual([cid]);
      };
      const failIndexReads = async (failures: number, code: 'EIO' | 'ENOENT' | 'bad_index' = 'EIO') => {
        await app.electronApp!.evaluate(({ ipcMain }, input) => {
          const req = (process as any).mainModule.require.bind((process as any).mainModule);
          const fs = req('node:fs/promises');
          const { AsyncLocalStorage } = req('node:async_hooks');
          const runScope = new AsyncLocalStorage();
          const sync = req('node:module').syncBuiltinESMExports;
          const original = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
          ipcMain.removeHandler('orkas.invoke');
          ipcMain.handle('orkas.invoke', async (event, packet) => {
            if (packet.channel !== 'autoTasks.runNow') return original(event, packet);
            ipcMain.removeHandler('orkas.invoke');
            ipcMain.handle('orkas.invoke', original);
            req(input.chats).invalidateConversationCaches(input.uid);
            const read = fs.readFile;
            let hits = 0;
            fs.readFile = async (file: unknown, ...args: unknown[]) => {
              if (!runScope.getStore() || file !== input.index || hits >= input.failures) return read(file, ...args);
              hits++;
              if (input.code === 'bad_index') return '{}';
              throw Object.assign(new Error('Controlled conversation index read failure'), { code: input.code });
            };
            sync();
            try { return await runScope.run(true, () => original(event, packet)); }
            finally {
              fs.readFile = read;
              sync();
              (globalThis as any).__automationIndexFaultHits = hits;
            }
          });
        }, { uid, code, failures, chats: path.resolve(__dirname, '../../src/main/features/chats.ts'),
          index: path.join(app.workspaceRoot, uid, 'cloud', 'chats', '_index.json') });
      };
      const faultHits = () => app.electronApp!.evaluate(() => (globalThis as any).__automationIndexFaultHits);

      const first = await launch();
      await waitForRun(1, first.cid);
      await failIndexReads(1);
      const second = await launch();
      expect(await faultHits()).toBe(1);
      expect(second.cid).toBe(first.cid);
      await waitForRun(2, first.cid);

      const before = await saved();
      for (const [code, expected] of [['EIO', 2], ['bad_index', 1], ['ENOENT', 1]] as const) {
        await failIndexReads(10, code);
        expect(await launch()).toMatchObject({ ok: false, error: 'send_not_ok' });
        expect(await faultHits()).toBe(expected);
        expect(await saved()).toEqual(before);
        expect(await liveConversationIds()).toEqual([first.cid]);
        expect(app.modelRequests).toHaveLength(2);
      }
      expect((await launch()).cid).toBe(first.cid);
      await waitForRun(3, first.cid);
      await app.acknowledgeInvokeFailures('autoTasks.runNow', 3);

      expect(await app.invoke('conversations.delete', { cid: first.cid })).toMatchObject({ ok: true, deleted: true });
      const replacement = await launch();
      expect(replacement.cid).not.toBe(first.cid);
      await waitForRun(4, replacement.cid);
    });
  });

  test('keeps a later Run now in the conversation the first run opened', async ({ modelOrkas }) => {
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = modelOrkas.page;
    const created = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Collect the overnight replies',
      title: 'E2E Continued Run',
      enabled: false,
      schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
    });
    const taskId = created.task.id;
    type RunFacts = AutoTask & { run_count?: number; last_run?: { cid: string; status: string } };
    const saved = async () => (await modelOrkas.invoke<{ tasks: RunFacts[] }>('autoTasks.list'))
      .tasks.find((task) => task.id === taskId);
    const runFromMenu = async () => {
      await openAutomation(page);
      const row = page.locator('.auto-row', { hasText: 'Collect the overnight replies' });
      await row.hover();
      await row.locator('.auto-row-more').click();
      await page.locator('.auto-row-menu .auto-row-menu-item[data-action="run-now"]').click();
      await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
    };

    await runFromMenu();
    const userMessages = page.locator('#chat-history .chat-message.user', { hasText: 'Collect the overnight replies' });
    await expect(userMessages).toHaveCount(1);
    const cid = (await saved())?.last_run?.cid || '';
    expect(cid).not.toBe('');
    await expect.poll(async () => (await saved())?.last_run?.status, { timeout: 30_000 }).not.toBe('running');

    await runFromMenu();
    await expect(userMessages).toHaveCount(2);
    expect(await saved()).toMatchObject({ run_count: 2, last_run: { cid } });
    const listed = await modelOrkas.invoke<{ conversations: Array<{ origin_auto_task_id?: string }> }>('conversations.list');
    expect(listed.conversations.filter((item) => item.origin_auto_task_id === taskId)).toHaveLength(1);

    // Its runs list shows that one conversation.
    await openAutomation(page);
    const row = page.locator('.auto-row', { hasText: 'Collect the overnight replies' });
    await row.click();
    await expect(row.locator('.auto-row-convs-head')).toHaveText('Runs (1)');
    await expect(row.locator(`.conv-item[data-cid="${cid}"]`)).toHaveCount(1);
  });

  test('keeps the first-message @Agent target through follow-ups, relaunch, and an explicit Commander reset', async ({ cliModelOrkas: cliOrkas }) => {
    // This case intentionally crosses two Electron lifecycles. Leave bounded
    // headroom for the fixture to close both processes after the assertions.
    test.setTimeout(120_000);
    if (!cliOrkas.page) throw new Error('Orkas renderer is unavailable');
    let page = cliOrkas.page;
    const agentName = 'AutomationStickyAgentE2E';
    const createdAgent = await cliOrkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
      name: agentName,
      description: 'Deterministic automation recipient.',
      category: 'general',
      runtime: { kind: 'cli', cli: 'opencode' },
    });
    const created = await cliOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'E2E automation stays with its selected agent',
      title: 'E2E Sticky Automation Agent',
      enabled: false,
      recipient: {
        kind: 'agent',
        id: createdAgent.agent.agent_id,
        name: agentName,
      },
      schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
    });

    const fired = await cliOrkas.invoke<{ cid: string }>('autoTasks.runNow', {
      taskId: created.task.id,
    });
    await page.evaluate(async () => (window as any).loadConversations());
    await page.locator(`#conversation-list .conv-item[data-cid="${fired.cid}"]`).click();

    await expect(page.locator('#chat-history .chat-message.user').first()).toContainText(
      `@${agentName}`,
    );
    await expect(page.locator('#chat-history .chat-message.assistant', {
      hasText: 'E2E_CLI_DEFAULT_OK',
    }).last()).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await cliOrkas.invoke<{ processing: boolean }>(
      'groupChat.runtimeStatus', { cid: fired.cid },
    )).processing, { timeout: 30_000 }).toBe(false);
    await expect(page.locator('#chat-recipient-name')).toHaveText(agentName);
    await expect.poll(async () => {
      const runtime = await cliOrkas.invoke<{ active_recipient?: string }>('groupChat.runtimeStatus', {
        cid: fired.cid,
      });
      return runtime.active_recipient;
    }).toBe(createdAgent.agent.agent_id);

    let cliState = cliOrkas.readCliState();
    expect(cliState.invocations).toHaveLength(1);
    expect(cliState.invocations[0].prompt).toContain('E2E automation stays with its selected agent');
    expect(cliState.invocations[0].prompt).not.toContain('## Return control to commander');

    await page.locator('#chat-input').fill('E2E automation follow-up without another mention');
    await page.locator('#chat-input').press('Enter');
    await expect.poll(() => cliOrkas.readCliState().invocations.length, {
      timeout: 30_000,
    }).toBe(2);
    await expect.poll(async () => (await cliOrkas.invoke<{ processing: boolean }>(
      'groupChat.runtimeStatus', { cid: fired.cid },
    )).processing, { timeout: 30_000 }).toBe(false);
    await expect(page.locator('#chat-history .chat-message.assistant', {
      hasText: 'E2E_CLI_DEFAULT_OK',
    })).toHaveCount(2);
    await expect(page.locator('#chat-recipient-name')).toHaveText(agentName);

    cliState = cliOrkas.readCliState();
    expect(cliState.invocations[1].prompt).toContain(
      'E2E automation follow-up without another mention',
    );
    expect(cliState.invocations[1].prompt).not.toContain('## Return control to commander');
    const runtime = await cliOrkas.invoke<{ active_recipient?: string }>('groupChat.runtimeStatus', {
      cid: fired.cid,
    });
    expect(runtime.active_recipient).toBe(createdAgent.agent.agent_id);

    page = await cliOrkas.relaunch();
    await page.locator(`#conversation-list .conv-item[data-cid="${fired.cid}"]`).click();
    await expect(page.locator('#chat-history .chat-message.assistant', {
      hasText: 'E2E_CLI_DEFAULT_OK',
    })).toHaveCount(2);
    await expect(page.locator('#chat-recipient-name')).toHaveText(agentName);

    await page.locator('#chat-input').fill('E2E post-relaunch follow-up without a mention');
    await page.locator('#chat-input').press('Enter');
    await expect.poll(() => cliOrkas.readCliState().invocations.length, {
      timeout: 30_000,
    }).toBe(3);
    await expect(page.locator('#chat-history .chat-message.assistant', {
      hasText: 'E2E_CLI_DEFAULT_OK',
    })).toHaveCount(3);
    await expect(page.locator('#chat-recipient-name')).toHaveText(agentName);
    cliState = cliOrkas.readCliState();
    expect(cliState.invocations[2].prompt).toContain(
      'E2E post-relaunch follow-up without a mention',
    );
    expect(cliState.invocations[2].resumeSessionId).toBe(cliState.invocations[0].sessionId);

    await page.locator('#chat-recipient-chip').click();
    const picker = page.locator('#agent-picker');
    await expect(picker).toBeVisible();
    await picker.locator('.skill-picker-item[data-id="__commander__"]').click();
    await expect(page.locator('#chat-recipient-name')).toHaveText('Commander');
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
    const modelRequestsBeforeReset = cliOrkas.modelRequests.length;
    cliOrkas.setModelTextReplies(['E2E Commander resumed this conversation.']);
    await page.locator('#chat-input').fill('@commander E2E explicitly return this conversation to Commander');
    await page.locator('#chat-input').press('Enter');
    await expect.poll(async () => {
      const afterReset = await cliOrkas.invoke<{ active_recipient?: string }>('groupChat.runtimeStatus', {
        cid: fired.cid,
      });
      return afterReset.active_recipient || '';
    }).toBe('');
    await expect(page.locator('#chat-history .chat-message.assistant', {
      hasText: 'E2E Commander resumed this conversation.',
    })).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => {
      const completed = await cliOrkas.invoke<{ processing: boolean }>('groupChat.runtimeStatus', { cid: fired.cid });
      return completed.processing;
    }).toBe(false);
    expect(cliOrkas.modelRequests).toHaveLength(modelRequestsBeforeReset + 1);
    expect(cliOrkas.readCliState().invocations).toHaveLength(3);
  });

  test('routes a real due automation by stable Agent id after the Agent is renamed', async ({ cliOrkas }) => {
    if (!cliOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = cliOrkas.page;
    const oldName = 'ScheduledAgentBeforeRenameE2E';
    const newName = 'ScheduledAgentAfterRenameE2E';
    const createdAgent = await cliOrkas.invoke<{ agent: { agent_id: string } }>('agents.create', {
      name: oldName,
      description: 'Deterministic scheduled automation recipient.',
      category: 'general',
      runtime: { kind: 'cli', cli: 'opencode' },
    });
    const created = await cliOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'E2E real timer routes by the stable Agent id',
      title: 'E2E Renamed Scheduled Agent',
      recipient: {
        kind: 'agent',
        id: createdAgent.agent.agent_id,
        name: oldName,
      },
      schedule: { type: 'one_time', at: new Date(Date.now() + 2_500).toISOString() },
    });
    await cliOrkas.invoke('agents.update', {
      agent_id: createdAgent.agent.agent_id,
      updates: { name: newName },
    });

    let conversationId = '';
    await expect.poll(async () => {
      const result = await cliOrkas.invoke<{
        conversations: Array<{ conversation_id: string; origin_auto_task_id?: string }>;
      }>('conversations.list');
      conversationId = result.conversations.find(
        (item) => item.origin_auto_task_id === created.task.id,
      )?.conversation_id || '';
      return conversationId;
    }, { timeout: 30_000 }).not.toBe('');

    await page.evaluate(async () => (window as any).loadConversations());
    await page.locator(`#conversation-list .conv-item[data-cid="${conversationId}"]`).click();
    await expect(page.locator('#chat-history .chat-message.user').first()).toContainText(
      `@${newName}`,
    );
    await expect(page.locator('#chat-history .chat-message.assistant', {
      hasText: 'E2E_CLI_DEFAULT_OK',
    })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#chat-recipient-name')).toHaveText(newName);
    const runtime = await cliOrkas.invoke<{ active_recipient?: string }>('groupChat.runtimeStatus', {
      cid: conversationId,
    });
    expect(runtime.active_recipient).toBe(createdAgent.agent.agent_id);

    const cliState = cliOrkas.readCliState();
    expect(cliState.invocations).toHaveLength(1);
    expect(cliState.invocations[0].prompt).toContain(
      'E2E real timer routes by the stable Agent id',
    );
    expect(cliState.invocations[0].prompt).not.toContain('## Return control to commander');
  });

  test('supports project-bound hourly, weekly, monthly, and one-time schedules with optional ends', async ({ orkas }, testInfo) => {
    // This journey validates four schedules and persists project/global changes across several relaunches.
    // Budget the whole journey separately; individual UI and operation deadlines stay unchanged.
    test.setTimeout(120_000);
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const createdProject = await orkas.invoke<{ project: { project_id: string; name: string } }>('projects.create', {
      name: 'E2E Scheduled Project',
    });
    let page = await orkas.relaunch();
    const projectId = createdProject.project.project_id;
    await page.locator('.project-row', {
      has: page.locator('.project-name', { hasText: 'E2E Scheduled Project' }),
    }).click();
    await page.locator('[data-project-tab="auto"]').click();
    await expect(page.locator('[data-project-panel="auto"]')).toBeVisible();
    await page.locator('#project-auto-add-btn').click();
    const dialog = page.locator('#auto-task-dialog-overlay');
    await expect(dialog).toBeVisible();
    await expect(page.locator('#auto-row-project')).toBeHidden();

    await page.locator('#auto-task-input').fill('Run the project release review');
    await page.locator('#auto-title-input').fill('E2E Project Schedule');
    await selectAiOption(page, '#auto-freq-select', 'Every x hours');
    await expect(page.locator('#auto-row-hourly-interval')).toBeVisible();
    await expect(page.locator('#auto-row-time')).toBeHidden();
    await page.locator('#auto-hourly-interval-input').fill('6');
    await selectAiOption(page, '#auto-end-select', 'After a number of runs');
    await expect(page.locator('#auto-row-end-count')).toBeVisible();
    await page.locator('#auto-end-count-input').fill('3');
    await expect(page.locator('#auto-row-weekday')).toBeHidden();
    await expect(page.locator('#auto-row-monthly-day')).toBeHidden();
    await page.locator('#auto-submit-btn').click();
    await expect(dialog).toBeHidden();

    let row = page.locator('#project-auto-list .auto-row', { hasText: 'Run the project release review' });
    await expect(row).toBeVisible();
    await expect(page.locator('#project-auto-tab-count')).toHaveText('1');
    await expect(row.locator('.auto-row-lastrun')).toHaveCount(0);
    const projectLayout = await row.evaluate(el => ({
      messageBottom: el.querySelector('.auto-row-content')!.getBoundingClientRect().bottom,
      scheduleTop: el.querySelector('.auto-row-schedule')!.getBoundingClientRect().top,
    }));
    expect(projectLayout.scheduleTop).toBeGreaterThanOrEqual(projectLayout.messageBottom + 8);
    await page.locator('#project-auto-list').screenshot({ path: testInfo.outputPath('project-automation-card.png') });
    let listed = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId });
    expect(listed.tasks[0]).toMatchObject({
      project_id: projectId,
      schedule: { type: 'hourly', interval_hours: 6 },
      end_condition: { type: 'count', max_runs: 3 },
      scheduled_run_count: 0,
    });

    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu .auto-row-menu-item[data-action="edit"]').click();
    await selectAiOption(page, '#auto-freq-select', 'Weekly');
    await expect(page.locator('#auto-row-weekday')).toBeVisible();
    await expect(page.locator('#auto-row-time')).toBeVisible();
    await selectAiOption(page, '#auto-weekday-select', 'Wed');
    await selectAiOption(page, '#auto-hour-select', '14');
    await selectAiOption(page, '#auto-minute-select', '30');
    await page.locator('#auto-submit-btn').click();
    await expect(dialog).toBeHidden();
    listed = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId });
    expect(listed.tasks[0]).toMatchObject({
      schedule: { type: 'weekly', weekday: 3, hour: 14, minute: 30 },
      end_condition: { type: 'count', max_runs: 3 },
      scheduled_run_count: 0,
    });

    row = page.locator('#project-auto-list .auto-row', { hasText: 'Run the project release review' });
    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu .auto-row-menu-item[data-action="edit"]').click();
    await selectAiOption(page, '#auto-freq-select', 'Monthly');
    await expect(page.locator('#auto-row-monthly-day')).toBeVisible();
    await expect(page.locator('#auto-row-weekday')).toBeHidden();
    await selectAiOption(page, '#auto-monthly-day-select', 'Last day');
    await selectAiOption(page, '#auto-end-select', 'On a date');
    await expect(page.locator('#auto-row-end-date')).toBeVisible();
    await page.locator('#auto-end-date-input').fill('2099-12-31');
    await page.locator('#auto-submit-btn').click();
    await expect(dialog).toBeHidden();
    listed = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId });
    expect(listed.tasks[0].schedule).toMatchObject({ type: 'monthly', day: 31, hour: 14, minute: 30 });
    expect(listed.tasks[0].end_condition).toEqual({ type: 'date', date: '2099-12-31' });
    expect(listed.tasks[0].scheduled_run_count).toBeUndefined();

    row = page.locator('#project-auto-list .auto-row', { hasText: 'Run the project release review' });
    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu .auto-row-menu-item[data-action="edit"]').click();
    await selectAiOption(page, '#auto-freq-select', 'Once');
    await expect(page.locator('#auto-row-date')).toBeVisible();
    await expect(page.locator('#auto-row-time')).toBeVisible();
    await expect(page.locator('#auto-row-end')).toBeHidden();
    await page.locator('#auto-date-input').fill('2099-12-31');
    await page.locator('#auto-submit-btn').click();
    await expect(dialog).toBeHidden();
    listed = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId });
    expect(listed.tasks[0].schedule?.type).toBe('one_time');
    expect(listed.tasks[0].schedule?.at).toMatch(/^2099-12-31T/);
    expect(listed.tasks[0].end_condition).toBeUndefined();
    expect(listed.tasks[0].scheduled_run_count).toBeUndefined();

    page = await orkas.relaunch();
    await openAutomation(page);
    await page.locator(`#auto-list .todo-scope-chip[data-project-id="${projectId}"]`).click();
    row = page.locator('.auto-row', { hasText: 'Run the project release review' });
    await expect(row).toBeVisible();
    await expect(page.locator(`#auto-list .todo-scope-chip[data-project-id="${projectId}"]`)).toHaveAttribute('aria-pressed', 'true');

    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu .auto-row-menu-item[data-action="edit"]').click();
    await expect(page.locator('#auto-row-project')).toBeVisible();
    await selectAiOption(page, '#auto-project-select', 'Global');
    await page.locator('#auto-submit-btn').click();
    await expect(page.locator('#auto-task-dialog-overlay')).toBeHidden();

    const projectTasks = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId });
    expect(projectTasks.tasks).toHaveLength(0);
    const globalTasks = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', { projectId: null });
    expect(globalTasks.tasks).toHaveLength(1);
    expect(globalTasks.tasks[0].project_id).toBeUndefined();

    page = await orkas.relaunch();
    await openAutomation(page);
    row = page.locator('.auto-row', { hasText: 'Run the project release review' });
    await expect(row).toBeVisible();
    await expect(page.locator('#auto-list .todo-scope-chip[data-project-id=""]')).toHaveAttribute('aria-pressed', 'true');
    const persistedGlobal = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list', {
      projectId: null,
    });
    expect(persistedGlobal.tasks[0].project_id).toBeUndefined();
  });

  test('enables a paused one-time automation silently without replaying the past date after restart', async ({ modelOrkas }) => {
    const page = modelOrkas.page!;
    const { task } = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Review the report', enabled: false,
      schedule: { type: 'one_time', at: new Date(Date.now() - 3600_000).toISOString() },
    });
    const state = async () => (await modelOrkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list'))
      .tasks.find(item => item.id === task.id);
    await openAutomation(page);
    const row = page.locator(`.auto-row[data-task-id="${task.id}"]`);
    await expect(row).toHaveClass(/\bis-disabled\b/);
    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu [data-action="toggle-enabled"]').click();
    await expect(row).not.toHaveClass(/\bis-disabled\b/);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect.poll(async () => (await state())?.enabled).toBe(true);
    const relaunched = await modelOrkas.relaunch();
    await openAutomation(relaunched);
    const saved = await state();
    expect(saved).toMatchObject({ enabled: true, schedule: task.schedule });
    expect(saved?.last_run_at).toBeUndefined();
    expect(modelOrkas.modelRequests).toHaveLength(0);
  });

  test('enables a paused hourly automation without running the missed intervals', async ({ modelOrkas }) => {
    const { task } = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Review inventory on the next interval', enabled: false,
      schedule: { type: 'hourly', interval_hours: 1 },
      end_condition: { type: 'count', max_runs: 1 },
    });
    const fixture = { main: path.resolve(__dirname, '../../src/main'), taskId: task.id };
    await modelOrkas.electronApp!.evaluate(async (_electron, { main, taskId }) => {
      const require = (process as any).mainModule.require.bind((process as any).mainModule);
      const path = require('node:path');
      const userId = require(path.join(main, 'features/users.ts')).getActiveUserId();
      const configPath = require(path.join(main, 'paths.ts')).autoTaskConfigFile(userId, taskId);
      const { readJson, writeJson } = require(path.join(main, 'storage.ts'));
      const config = await readJson(configPath);
      const old = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
      await writeJson(configPath, { ...config, created_at: old, updated_at: old,
        definition_updated_at: old, scheduled_count_started_at: old, enabled_change: { at: old, enabled: false } });
    }, fixture);
    const scheduleState = () => modelOrkas.electronApp!.evaluate(async (_electron, { main, taskId }) => {
      const require = (process as any).mainModule.require.bind((process as any).mainModule);
      const path = require('node:path');
      const userId = require(path.join(main, 'features/users.ts')).getActiveUserId();
      const auto = require(path.join(main, 'features/auto_tasks.ts'));
      const task = await auto.getTask(userId, taskId);
      return { dueAt: auto.armedDueAtForTest(taskId), enabledAt: Date.parse(task.enabled_change.at),
        count: task.scheduled_run_count, lastRun: task.last_run_at ?? null };
    }, fixture);

    const rowOn = (page: Page) => page.locator(`.auto-row[data-task-id="${task.id}"]`);
    const page = modelOrkas.page!;
    await openAutomation(page);
    const row = rowOn(page);
    await expect(row).toHaveClass(/\bis-disabled\b/);
    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu [data-action="toggle-enabled"]').click();
    await expect(row).not.toHaveClass(/\bis-disabled\b/);
    const enabled = await scheduleState();
    expect(enabled).toMatchObject({ dueAt: enabled.enabledAt + 60 * 60 * 1000, count: 0, lastRun: null });

    const relaunched = await modelOrkas.relaunch();
    await openAutomation(relaunched);
    await expect(rowOn(relaunched)).toBeVisible();
    await expect(rowOn(relaunched)).not.toHaveClass(/\bis-disabled\b/);
    await expect.poll(scheduleState, { timeout: 25_000 }).toEqual(enabled);
    expect(modelOrkas.modelRequests).toHaveLength(0);
  });

  test('preserves the scheduled time when editing a restored hourly task in the dialog', async ({ modelOrkas }) => {
    // Startup catch-up and an explicit restore use different deadlines. Let
    // startup finish before introducing a missed interval for this test.
    await expect.poll(() => collectLogFiles(modelOrkas.root).includes('rescheduler ran timers='), {
      timeout: 30_000,
    }).toBe(true);
    const { task } = await modelOrkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      title: 'Inventory', content: 'Review inventory', schedule: { type: 'hourly', interval_hours: 6 },
    });
    const fixture = { main: path.resolve(__dirname, '../../src/main'), taskId: task.id };
    // Simulate an account returning after the first interval has elapsed.
    const due = await modelOrkas.electronApp!.evaluate(async (_electron, { main, taskId }) => {
      const require = (process as any).mainModule.require.bind((process as any).mainModule);
      const path = require('node:path');
      const uid = require(path.join(main, 'features/users.ts')).getActiveUserId();
      const file = require(path.join(main, 'paths.ts')).autoTaskConfigFile(uid, taskId);
      const { readJson, writeJson } = require(path.join(main, 'storage.ts'));
      const auto = require(path.join(main, 'features/auto_tasks.ts'));
      const old = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
      await writeJson(file, { ...await readJson(file), created_at: old, updated_at: old,
        definition_updated_at: old, enabled_change: { at: old, enabled: true } });
      await auto.rescheduleAllForTest(uid);
      return auto.armedDueAtForTest(taskId);
    }, fixture);
    expect(due).toBeGreaterThan(Date.now() + 5 * 60 * 60 * 1000);

    const page = modelOrkas.page!;
    await openAutomation(page);
    const row = page.locator(`.auto-row[data-task-id="${task.id}"]`);
    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu [data-action="edit"]').click();
    await page.locator('#auto-title-input').fill('Stock check');
    await page.locator('#auto-task-input').fill('Review current stock');
    await page.locator('#auto-submit-btn').click();
    await expect(row).toContainText('Review current stock');
    const saved = await modelOrkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(saved.tasks.find(item => item.id === task.id)).toMatchObject({
      title: 'Stock check', content: 'Review current stock', schedule: task.schedule, enabled: true,
    });
    expect(await modelOrkas.electronApp!.evaluate((_electron, { main, taskId }) => {
      const require = (process as any).mainModule.require.bind((process as any).mainModule);
      return require(require('node:path').join(main, 'features/auto_tasks.ts')).armedDueAtForTest(taskId);
    }, fixture)).toBe(due);
    expect(modelOrkas.modelRequests).toHaveLength(0);
  });

  test('keeps overlong instructions editable and saves only the corrected create and update', async ({ orkas }, info) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const page = orkas.page;
    await openAutomation(page);
    const editor = page.locator('#auto-task-input');
    const submit = page.locator('#auto-submit-btn');
    const list = async () => (await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list')).tasks;
    const draft = 'x'.repeat(7999) + '📌';
    const checkRejection = async (lang: 'en' | 'zh') => {
      await editor.fill(draft);
      await submit.click();
      const alert = page.getByRole('alertdialog');
      await expect(alert).toBeVisible();
      await expect(alert).toContainText(lang === 'zh' ? /8000 个字符/ : /8000 characters/);
      await expect(alert.locator('[data-act="ok"]')).toBeFocused();
      await page.screenshot({ path: info.outputPath(`overlong-${lang}.png`) });
      await page.keyboard.press('Enter');
      await expect(alert).toBeHidden();
      await expect(editor).toBeFocused();
      await expect(editor).toHaveText(draft);
      await expect(submit).toBeEnabled();
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => (window as any).setLang('en'));
    await page.locator('#auto-add-btn').click();
    await page.locator('#auto-enabled-input').uncheck();
    await checkRejection('en');
    expect(await list()).toEqual([]);
    await editor.fill('Original instructions');
    await submit.click();
    await expect(editor).toBeHidden();
    const before = await list();
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ content: 'Original instructions', enabled: false });

    await page.setViewportSize({ width: 800, height: 600 });
    await page.evaluate(() => (window as any).setLang('zh'));
    const row = page.locator(`.auto-row[data-task-id="${before[0].id}"]`);
    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu [data-action="edit"]').click();
    await checkRejection('zh');
    expect(await list()).toEqual(before);
    const corrected = draft.slice(1);
    await editor.fill(corrected);
    await submit.click();
    await expect(editor).toBeHidden();
    expect(await list()).toEqual([expect.objectContaining({ id: before[0].id, content: corrected })]);
  });

  test('keeps an uncertain manual launch and incomplete project deletion actionable', async ({ orkas }, info) => {
    const page = orkas.page!;
    const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: '月报' });
    const { task } = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      project_id: project.project_id, content: '汇总上月数据', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    await page.evaluate(async () => { await (window as any).setLang('zh'); await (window as any).loadProjects(true); });
    await openAutomation(page);
    await page.locator('#auto-list .todo-scope-chip[data-project-id="' + project.project_id + '"]').click();
    const row = page.locator('#auto-list .auto-row[data-task-id="' + task.id + '"]');
    await row.hover();
    await row.locator('.auto-row-more').click();
    await orkas.electronApp!.evaluate(({ ipcMain }, projectId) => {
      const original = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
      ipcMain.removeHandler('orkas.invoke');
      ipcMain.handle('orkas.invoke', async (event, packet) => {
        if (packet.channel === 'autoTasks.runNow') return { ok: false, reason: 'unconfirmed' };
        if (packet.channel === 'autoTasks.list' && packet.payload?.projectId === projectId) {
          return { ok: true, tasks: [], partial: true };
        }
        return original(event, packet);
      });
    }, project.project_id);
    await page.locator('.auto-row-menu [data-action="run-now"]').click();
    const alert = page.getByRole('alertdialog');
    await expect(alert).toContainText(/检查会话.*避免重复/);
    await alert.screenshot({ path: info.outputPath('uncertain.png') });
    await alert.locator('[data-act="ok"]').click();
    await page.evaluate(id => { void (window as any)._confirmDeleteProject(id); }, project.project_id);
    await expect(alert).toContainText(/所有自动化任务.*删除/);
    await alert.screenshot({ path: info.outputPath('partial.png') });
    await alert.locator('[data-act="cancel"]').click();
    await expect(row).toBeVisible();
  });

  test('automation recovery shows one action error and retains the list until retry', async ({ orkas }, info) => {
    const page = orkas.page!;
    const { task } = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: '汇总本周工作', title: '周报', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    await page.evaluate(() => (window as any).setLang('zh'));
    await openAutomation(page);
    const row = page.locator(`#auto-list .auto-row[data-task-id="${task.id}"]`);
    await expect(row).toBeVisible();
    const failOnce = (channel: string) => orkas.electronApp!.evaluate(({ ipcMain }, target) => {
      const original = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
      ipcMain.removeHandler('orkas.invoke');
      ipcMain.handle('orkas.invoke', async (event, packet) => {
        if (packet.channel !== target) return original(event, packet);
        ipcMain.removeHandler('orkas.invoke');
        ipcMain.handle('orkas.invoke', original);
        return { ok: false, error: 'private-diagnostic' };
      });
    }, channel);
    const toggle = async () => {
      await row.hover();
      await row.locator('.auto-row-more').click();
      await page.locator('.auto-row-menu [data-action="toggle-enabled"]').click();
    };
    await failOnce('autoTasks.setEnabled');
    await toggle();
    const toast = page.locator('.ui-toast.is-error');
    await expect(toast).toHaveText(/启用失败/);
    await expect(toast).not.toContainText('private-diagnostic');
    await expect(row).toHaveClass(/is-disabled/);
    const captureFailure = async (name: string) => {
      await expect(toast).toHaveClass(/\bis-visible\b/);
      await page.screenshot({ path: info.outputPath(name) });
      await expect(toast).toHaveCount(0);
    };
    await captureFailure('enable-failure.png');
    await toggle();
    await expect(row).not.toHaveClass(/is-disabled/);
    await expect(toast).toHaveCount(0);
    await failOnce('autoTasks.setEnabled');
    await toggle();
    await expect(toast).toHaveText(/停用失败/);
    await expect(row).not.toHaveClass(/is-disabled/);
    await captureFailure('disable-failure.png');
    await failOnce('autoTasks.delete');
    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu [data-action="delete"]').click();
    await page.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
    await expect(toast).toHaveText(/删除失败/);
    await expect(row).toBeVisible();
    await captureFailure('delete-failure.png');
    await failOnce('autoTasks.list');
    await page.evaluate(() => (window as any).loadAutoList(true));
    await expect(row).toBeVisible();
    const retry = page.locator('#auto-list').getByRole('button', { name: '重试' });
    await expect(retry).toBeVisible();
    await page.screenshot({ path: info.outputPath('list-retry.png') });
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(row).toBeVisible();
  });

  test('automation recovery retains the renamed conversation in previously expanded history', async ({ orkas }) => {
    const page = orkas.page!;
    const { task } = await orkas.invoke<{ task: AutoTask }>('autoTasks.create', {
      content: 'Prepare report', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    await orkas.electronApp!.evaluate(async (_electron, { main, id }) => {
      const req = (process as any).mainModule.require.bind((process as any).mainModule);
      const uid = req(main + '/features/users.ts').getActiveUserId();
      await req(main + '/features/chats.ts').createConversation(uid, { title: 'Old report', originAutoTaskId: id });
    }, { main: path.resolve(__dirname, '../../src/main'), id: task.id });
    await openAutomation(page);
    const row = page.locator(`#auto-list .auto-row[data-task-id="${task.id}"]`);
    await row.click();
    const history = row.locator('.conv-item');
    await expect(history).toContainText('Old report');
    await history.click();
    await page.locator('#chat-header-menu-btn').click();
    await page.locator('#conversation-action-menu [data-action="rename"]').click();
    const field = page.locator('#chat-header-title-input');
    await field.fill('Revised report');
    await field.press('Enter');
    await expect(page.locator('#chat-header-title')).toHaveText('Revised report');
    await openAutomation(page);
    await expect(history).toContainText('Revised report');
  });

  test('creates, edits, disables, persists, and deletes an automatic task', async ({ orkas }) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const page = orkas.page;
    await openAutomation(page);

    await page.locator('#auto-add-btn').click();
    const dialog = page.locator('#auto-task-dialog-overlay');
    await expect(dialog).toBeVisible();
    await expect(page.locator('#auto-freq-select')).toHaveAttribute('data-value', 'daily');
    await expect(page.locator('#auto-row-time')).toBeVisible();
    await expect(page.locator('#auto-row-weekday')).toBeHidden();

    await page.locator('#auto-task-input').fill('Review the E2E status every morning');
    await page.locator('#auto-title-input').fill('E2E Daily Review');
    await page.locator('#auto-submit-btn').click();
    await expect(dialog).toBeHidden();

    let row = page.locator('.auto-row', { hasText: 'Review the E2E status every morning' });
    await expect(row).toBeVisible();
    const created = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(created.tasks).toHaveLength(1);
    expect(created.tasks[0]).toMatchObject({
      content: 'Review the E2E status every morning',
      title: 'E2E Daily Review',
      enabled: true,
    });

    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu .auto-row-menu-item[data-action="edit"]').click();
    await expect(dialog).toBeVisible();
    await page.locator('#auto-task-input').fill('Review the E2E status every weekday');
    await page.locator('#auto-title-input').fill('E2E Weekday Review');
    await page.locator('#auto-submit-btn').click();
    row = page.locator('.auto-row', { hasText: 'Review the E2E status every weekday' });
    await expect(row).toBeVisible();

    await row.hover();
    await row.locator('.auto-row-more').click();
    await page.locator('.auto-row-menu .auto-row-menu-item[data-action="toggle-enabled"]').click();
    await expect(row).toHaveClass(/\bis-disabled\b/);
    const disabled = await orkas.invoke<{ tasks: AutoTask[] }>('autoTasks.list');
    expect(disabled.tasks[0]?.enabled).toBe(false);

    const relaunchedPage = await orkas.relaunch();
    await openAutomation(relaunchedPage);
    row = relaunchedPage.locator('.auto-row', { hasText: 'Review the E2E status every weekday' });
    await expect(row).toHaveClass(/\bis-disabled\b/);
    await row.hover();
    await row.locator('.auto-row-more').click();
    await relaunchedPage.locator('.auto-row-menu .auto-row-menu-item[data-action="delete"]').click();
    await expect(relaunchedPage.locator('.ui-dialog-overlay:visible .ui-dialog')).toBeVisible();
    await relaunchedPage.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
    await expect(row).toHaveCount(0);
    await expect(relaunchedPage.locator('#auto-empty')).toBeVisible();
  });
});
