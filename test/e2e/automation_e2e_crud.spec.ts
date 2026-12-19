import { unlinkSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { openSidebarEntry, expect, OrkasTestApp, test as base } from './fixtures/orkas';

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

    // Refresh the local Agent catalog while an edit is in progress.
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


    for (const source of ['manual', 'scheduled'] as const) {
      test(`reports a missing input at ${source} trigger and can run after the input returns`, async ({ modelOrkas }, info) => {
        const page = modelOrkas.page!;
        await page.evaluate(async () => { await (window as any).setLang('en'); });
        const { id } = await modelOrkas.invoke<{ id: string }>('autoTasks.allocateDraftId');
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

        expect(await upload(names[1])).toMatchObject({ ok: true, name: names[1] });
        modelOrkas.setModelTextReplies(['Received both inputs.']);
        await runFromMenu();
        await expect(page.locator('#chat-history .chat-message.assistant[data-finalized="1"]')).toContainText('Received both inputs.');
        const delivered = page.locator('#chat-history .chat-message.user .chat-msg-attach');
        await expect(delivered).toHaveCount(2);
        for (const name of names) await expect(delivered.filter({ hasText: name })).toBeVisible();
        expect(modelOrkas.modelRequests).toHaveLength(1);
        for (const name of names) expect(JSON.stringify(modelOrkas.modelRequests[0])).toContain(name);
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


    test('keeps a completed report when an independent queued question fails', async ({ modelOrkas: app }) => {
      const { task } = await app.invoke<{ task: AutoTask }>('autoTasks.create', {
        title: 'Weekly report', content: 'Compare orders with the previous week.', enabled: false,
        schedule: { type: 'one_time', at: '2099-12-31T09:00:00.000Z' },
      });
      const launch = () => app.invoke<{ cid: string }>('autoTasks.runNow', { taskId: task.id });
      app.setModelMode('controlled-slow');
      let cid: string;
      try {
        ({ cid } = await launch());
        await expect.poll(() => app.modelRequests.length).toBe(1);
        expect(await app.invoke('groupChat.send', { cid, content: 'How many vowels are in spring?' })).toMatchObject({ ok: true });
      } finally {
        app.setModelMode('http-error');
        app.releaseControlledModelChunk();
        app.finishControlledModelStream();
      }
      type Row = { status: string };
      const board = async () => (await app.invoke<{ tasks: Row[] }>('groupChat.tasks.list', { cid })).tasks;
      await expect.poll(async () => (await board()).map(row => row.status), { timeout: 45_000 }).toEqual(['done', 'failed']);
      const count = app.modelRequests.length;
      expect(count).toBeGreaterThan(1);
      const failures = app.apiResponses.filter(row => row.method === 'POST'
        && (row.path === '/api/v1/chat/completions' || row.path === '/api/v1/responses') && row.status === 500);
      expect(failures.length).toBeGreaterThan(0);
      for (const failure of failures) app.expectApiFailure(failure.method, failure.path, failure.status);
      type Facts = AutoTask & { run_count?: number; last_run?: { status: string }; previous_run?: { status: string } };
      const saved = async () => (await app.invoke<{ tasks: Facts[] }>('autoTasks.list')).tasks.find(row => row.id === task.id);
      await expect.poll(saved).toMatchObject({ run_count: 1, last_run: { status: 'completed' } });

      app.setModelMode('success');
      expect(await launch()).toMatchObject({ cid });
      await expect.poll(() => app.modelRequests.length).toBe(count + 1);
      expect(JSON.stringify(app.modelRequests[count])).toContain('ended with status completed.');
      await expect.poll(saved).toMatchObject({
        run_count: 2, last_run: { status: 'completed' }, previous_run: { status: 'completed' },
      });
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
