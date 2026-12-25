import { expect, test } from './fixtures/orkas';

test('opens a scheduled launch failure from either Activity surface without dispatching again', async ({ modelOrkas: orkas }, info) => {
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: '海岸新品发布' });
  const id = await orkas.electronApp!.evaluate(async (_electron, projectId) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = load('./src/main/features/users.ts').getActiveUserId();
    const auto = load('./src/main/features/auto_tasks.ts') as typeof import('../../src/main/features/auto_tasks');
    const id = 'at_ab123456';
    await auto.uploadAttachment(uid, id, 'sales.csv', Buffer.from('sales'));
    const created = await auto.createTask(uid, {
      id, project_id: projectId, title: '每日销售简报', content: '汇总昨日销售数据，生成各渠道销售简报。',
      attachments: ['sales.csv'], schedule: { type: 'one_time', at: new Date(Date.now() - 60_000).toISOString() },
    });
    if (created.ok === false) throw new Error(created.error);
    const dir = load('./src/main/paths.ts').projectAutoTaskAttachmentsDir(uid, projectId, id);
    load('node:fs').unlinkSync(load('node:path').join(dir, 'sales.csv'));
    await auto._onTimerFireForTest(uid, id);
    return id;
  }, project.project_id);
  const page = await orkas.relaunch();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(async () => {
    const app = window as any;
    await app.setLang('zh');
    await app.loadProjects(true);
    await app.setView('new-chat');
  });
  await page.locator('#home-tab-activity').click();
  const row = page.locator('#home-groups .updates-row').filter({ hasText: '每日销售简报' });
  await expect(row.locator('.updates-row-note')).toContainText('有附件无法读取');
  await expect(row).toContainText('海岸新品发布');
  await row.hover();
  await expect(row.locator('.home-row-action')).toHaveText('查看自动化');
  await row.screenshot({ path: info.outputPath('automation-failure-row.png') });
  await page.screenshot({ path: info.outputPath('automation-failure-home.png') });
  await row.click();
  const card = page.locator('#auto-list .auto-row[data-task-id="' + id + '"]');
  await expect(card).toHaveClass(/is-highlighted/);
  await expect(card).toHaveAttribute('aria-expanded', 'true');
  await expect(card.locator('.auto-row-convs')).toContainText('执行记录 (1)');
  await expect(card.locator('.auto-launch-failure')).toContainText('有附件无法读取');
  await expect(card.locator('.auto-row-convs-empty')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('automation-failure-target.png') });
  await expect(card).not.toHaveClass(/is-highlighted/);
  await page.evaluate(async pid => {
    const app = window as any;
    await app.setLang('en');
    await app.setView('project', pid);
  }, project.project_id);
  const projectRow = page.locator('#project-recap-list .updates-row').filter({ hasText: '每日销售简报' });
  await expect(projectRow).toContainText('Some attachments could not be read');
  await projectRow.click();
  await expect(card).toHaveClass(/is-highlighted/);
  await expect(card.locator('.auto-launch-failure')).toBeVisible();
  expect(orkas.modelRequests).toHaveLength(0);
});

test('refreshes open Activity when a scheduled launch loses access to the claimed task', async ({ modelOrkas: app }, info) => {
  const page = app.page!;
  await page.evaluate(async () => {
    await (window as any).setLang('zh');
    await (window as any).setView('new-chat');
  });
  await page.locator('#home-tab-activity').click();
  const row = page.locator('#home-groups .updates-row').filter({ hasText: '每周库存报告' });
  await expect(row).toHaveCount(0);
  const { id, injected } = await app.electronApp!.evaluate(async () => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const uid = load('./src/main/features/users.ts').getActiveUserId();
    const auto = load('./src/main/features/auto_tasks.ts') as typeof import('../../src/main/features/auto_tasks');
    const created = await auto.createTask(uid, {
      title: '每周库存报告', content: '整理各渠道库存变化', enabled: true,
      schedule: { type: 'one_time', at: new Date(Date.now() - 60_000).toISOString() },
    });
    if (created.ok === false) throw new Error(created.error);
    const taskId = created.task.id;
    const file = load('./src/main/paths.ts').autoTaskConfigFile(uid, taskId);
    const fs = load('node:fs/promises');
    const sync = load('node:module').syncBuiltinESMExports;
    const read = fs.readFile;
    let hits = 0;
    fs.readFile = async (name: unknown, ...args: unknown[]) => {
      const data = await read(name, ...args);
      if (name === file && hits < 2 && JSON.parse(String(data)).last_run_at) {
        hits++;
        throw Object.assign(new Error('Controlled task read failure'), { code: 'EIO' });
      }
      return data;
    };
    sync();
    try { await auto._onTimerFireForTest(uid, taskId); }
    finally { fs.readFile = read; sync(); }
    return { id: taskId, injected: hits };
  });
  expect(injected).toBe(2);
  await expect(row.locator('.updates-row-note')).toContainText('任务未能按计划启动');
  await row.screenshot({ path: info.outputPath('missed-trigger.png') });
  await row.click();
  const card = page.locator('#auto-list .auto-row[data-task-id="' + id + '"]');
  await expect(card).toHaveClass(/is-highlighted/);
  await expect(card.locator('.auto-launch-failure')).toHaveCount(1);
  await expect(card.locator('.auto-launch-failure')).toContainText('任务未能按计划启动');
  expect(app.modelRequests).toHaveLength(0);
});
