import { expect, test } from './fixtures/orkas';
import path from 'node:path';

test.describe('New task updates', () => {

  test('clears an opened result and shows the next run of the same task, with the composer in place', async ({ orkas, appPage }, testInfo) => {
    await appPage.setViewportSize({ width: 1280, height: 720 });
    const panel = appPage.locator('#panel-new-chat');
    await expect(panel).toHaveAttribute('data-home-state', 'empty');
    await expect(panel.locator('.home-paths')).toBeVisible();
    await expect(panel.locator('#home-work')).toBeHidden();
    await expect(panel.locator('#home-groups').locator('.home-row')).toHaveCount(0);
    const composerTop = () => panel.locator('.new-chat-input-area').evaluate((element: HTMLElement) => element.offsetTop);
    const initialTop = await composerTop();
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
      title: 'Weekly competitor brief',
    });
    const recordTerminal = (runId: string, cid = conversation.conversation_id, status: 'completed' | 'failed' = 'completed') =>
      orkas.electronApp!.evaluate(async (_electron, { root, cid, runId, status }) => {
        const load = (process as any).mainModule.require.bind((process as any).mainModule);
        const path = load('node:path');
        const uid = load(path.join(root, 'features/users.ts')).getActiveUserId();
        const updates = load(path.join(root, 'features/project_updates.ts'));
        const at = Date.now();
        await updates.recordUpdateTerminal({ user_id: uid, conversation_id: cid, entry_point: 'chat_send',
          status, started_at_ms: at - 3000, finished_at_ms: at, run_id: runId });
        return at;
      }, { root: path.resolve(__dirname, '../../src/main'), cid, runId, status });
    const markLocalUnread = (at: number) => appPage.evaluate(({ cid, at }) => {
      (window as any)._handleTaskTerminalUnread({ type: 'terminal', conversation_id: cid,
        status: 'completed', entry_point: 'chat_send', finished_at_ms: at });
    }, { cid: conversation.conversation_id, at });
    const { conversation: noDot } = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
      title: 'Completion without a local unread indicator',
    });
    await recordTerminal('no-dot', noDot.conversation_id);
    const { conversation: failed } = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
      title: 'Monthly inventory export',
    });
    await recordTerminal('failed-run', failed.conversation_id, 'failed');
    await markLocalUnread(await recordTerminal('first-run'));
    await orkas.invoke('projects.tasks.create', { content: 'Confirm the pricing table', status: 'review' });
    await orkas.invoke('projects.tasks.create', { content: 'Ordinary unfinished work' });
    await expect(panel).toHaveAttribute('data-home-state', 'populated');
    const work = panel.locator('#home-work');
    const activityTab = panel.getByRole('tab', { name: 'Activity' });
    await activityTab.click();
    await expect(activityTab).toHaveAttribute('aria-selected', 'true');
    await expect(work.locator('.home-group-title')).toHaveText(['Needs your attention', 'Recent progress']);
    const task = work.getByRole('button', { name: /Weekly competitor brief/ });
    await expect(task).toBeVisible();
    await expect(task.locator('.task-unread-dot')).toBeVisible();
    await expect(task.locator('.updates-row-kind')).toHaveText('Task');
    await expect(task.locator('.updates-row-kind-icon.is-message-square')).toHaveCSS('color', 'rgb(91, 87, 214)');
    await expect(task.locator('.updates-row-status-icon.is-check-circle')).toHaveCSS('color', 'rgb(21, 128, 61)');
    await expect(work.getByRole('button', { name: /Monthly inventory export/ })
      .locator('.updates-row-status-icon.is-x-circle')).toHaveCSS('color', 'rgb(220, 38, 38)');
    await expect(work.getByRole('button', { name: /Confirm the pricing table/ }).locator('.updates-row-kind')).toHaveText('To-do');
    await expect(work).not.toContainText('Completion without a local unread indicator');
    await expect(work.getByRole('button', { name: /Ordinary unfinished work/ })
      .locator('.updates-row-status-label')).toHaveText('Pending');
    await expect(panel.locator('.home-paths')).toBeHidden();
    expect(await composerTop()).toBe(initialTop);
    await work.screenshot({ path: testInfo.outputPath('home-updates-en.png') });
    await panel.getByRole('tab', { name: 'Home', exact: true }).click();
    await orkas.invoke('projects.tasks.create', { content: 'Check the comparison', status: 'review' });
    await expect(work).toContainText('Check the comparison');
    await expect(panel.locator('.home-paths')).toBeVisible();
    await expect(task).toBeHidden();
    await activityTab.click();
    await expect(work.getByRole('button', { name: /Check the comparison/ })).toBeVisible();

    await task.click();
    await expect(appPage.locator('#chat-header-title')).toHaveText('Weekly competitor brief');
    await appPage.locator('#new-chat-btn').click();
    await expect(task).toHaveCount(0);
    await markLocalUnread(await recordTerminal('second-run'));
    await orkas.invoke('projects.tasks.create', { content: 'Check the source data', status: 'review' });
    await expect(task).toBeVisible();
    await work.getByRole('button', { name: /Confirm the pricing table/ }).click();
    await expect(appPage.locator('#todos-content .project-todo-item.is-highlighted')).toContainText('Confirm the pricing table');
  });

  test('expands and collapses groups independently, keeping the choice when updates arrive', async ({ orkas, appPage }, testInfo) => {
    await appPage.evaluate(async () => (window as any).setLang('zh'));
    await appPage.setViewportSize({ width: 960, height: 640 });
    for (let i = 0; i < 6; i += 1) {
      await orkas.invoke('projects.tasks.create', { content: `正在核对的报价 ${i + 1}`, status: 'progress' });
      await orkas.invoke('projects.tasks.create', { content: `完成的报价 ${i + 1}`, status: 'done' });
    }
    await appPage.getByRole('tab', { name: '动态', exact: true }).click();
    const work = appPage.locator('#home-work');
    const attention = work.locator('.home-group').filter({ hasText: '需我关注' });
    const recent = work.locator('.home-group').filter({ hasText: '近期进展' });
    await expect(attention.locator('.home-row')).toHaveCount(5);
    await expect(attention.locator('.updates-row-status-label')).toHaveText(Array(5).fill('处理中'));
    await expect(recent.locator('.home-row')).toHaveCount(5);
    await attention.getByRole('button', { name: '展开其余 1 条' }).press('Enter');
    await expect(attention.locator('.home-row')).toHaveCount(6);
    await expect(recent.locator('.home-row')).toHaveCount(5);
    await recent.getByRole('button', { name: '展开其余 1 条' }).press('Enter');
    await expect(recent.locator('.home-row')).toHaveCount(6);
    const collapse = attention.getByRole('button', { name: '收起', exact: true });
    await collapse.press('Enter');
    await expect(attention.locator('.home-row')).toHaveCount(5);
    await expect(attention.getByRole('button', { name: '展开其余 1 条' })).toBeFocused();
    await orkas.invoke('projects.tasks.create', { content: '刷新后新增的报价', status: 'review' });
    await orkas.invoke('projects.tasks.create', { content: '刷新后完成的报价', status: 'done' });
    await expect(attention).toContainText('刷新后新增的报价');
    await expect(attention.locator('.home-row-title').first()).toHaveText('刷新后新增的报价');
    await expect(recent).toContainText('刷新后完成的报价');
    await expect(attention.getByRole('button', { name: '展开其余 2 条' })).toBeVisible();
    await expect(attention.locator('.home-row')).toHaveCount(5);
    await expect(recent.locator('.home-row')).toHaveCount(7);
    await work.screenshot({ path: testInfo.outputPath('home-updates-expanded-zh.png') });
  });

  for (const language of ['en', 'zh']) {
    test(`opens linked to-dos on their cards and keeps the conversation as a card action (${language})`, async ({ orkas }, testInfo) => {
      const page = orkas.page!;
      await page.evaluate(lang => (window as any).setLang(lang), language);
      await page.setViewportSize({ width: language === 'en' ? 1440 : 1024, height: language === 'en' ? 900 : 720 });
      const projectName = language === 'en' ? 'Release Operations and Quality' : '华东地区发布与运营协作项目';
      const note = language === 'en'
        ? 'Verified the release checklist and reconciled the source data. '.repeat(4).trim()
        : '已核对发布清单并复核材料，请确认本轮发布范围和版本记录。'.repeat(6);
      const { project } = await orkas.invoke<any>('projects.create', { name: projectName });
      const linked: Array<{ pid: string; tid: string; cid: string; title: string; content: string }> = [];
      for (const pid of ['', project.project_id]) {
        const title = pid ? 'Project execution history' : 'Global execution history';
        const content = language === 'en'
          ? (pid ? 'Project release checklist' : 'Personal release checklist')
          : (pid ? '项目发布检查清单' : '个人发布检查清单');
        const { conversation } = await orkas.invoke<any>('conversations.create', { title, projectId: pid });
        const { task } = await orkas.invoke<any>('projects.tasks.create', { projectId: pid, status: 'review', content });
        linked.push({ pid, tid: task.id, cid: conversation.conversation_id, title, content });
      }
      // Represent prior successful executions without running an agent. The
      // actual task module saves these facts in the isolated installation.
      await orkas.electronApp!.evaluate(async (_electron, input) => {
        const load = (process as any).mainModule.require.bind((process as any).mainModule);
        const path = load('node:path');
        const uid = load(path.join(input.sourceRoot, 'features/users.ts')).getActiveUserId();
        const { updateTask } = load(path.join(input.sourceRoot, 'features/project_tasks.ts'));
        for (const row of input.linked) {
          const result = await updateTask(uid, row.pid, row.tid, {
            origin_cid: row.cid,
            ...(row.pid ? { note: input.note } : {}),
          });
          if (!result.ok) throw new Error('Could not seed the prior execution link');
        }
      }, { sourceRoot: path.resolve(__dirname, '../../src/main'), linked, note });

      for (const row of linked) {
        await page.locator('#new-chat-btn').click();
        // Finish the entry focus transition before moving focus to Activity.
        await expect(page.locator('#new-chat-input')).toBeFocused();
        await page.locator('#home-tab-activity').click();
        const shortcut = page.locator('#home-work .home-row').filter({ hasText: row.content });
        await expect(shortcut).toBeVisible();
        if (row.pid) {
          const source = shortcut.locator('.home-row-source');
          await expect(source).toHaveText('· ' + projectName);
          await expect(shortcut.locator('.updates-row-note')).toContainText(note.slice(0, 28));
          expect(await source.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
          await page.screenshot({ path: testInfo.outputPath(`home-linked-todos-${language}.png`) });
        }
        await shortcut.press('Enter');
        await expect(page.locator('#panel-todos')).toHaveClass(/\bactive\b/);
        const card = page.locator(`#todos-content .project-todo-item[data-tid="${row.tid}"]`);
        await expect(card).toHaveClass(/\bis-highlighted\b/);
        await expect(card).toBeInViewport();
        if (row.pid) await page.screenshot({ path: testInfo.outputPath(`home-todo-card-${language}.png`) });

        // A collapsed column must still reveal the target after a repeat visit.
        await page.locator('#todos-content .todo-column.is-review .todo-collapse').click();
        await expect(card).toBeHidden();
        await page.locator('#new-chat-btn').click();
        await shortcut.click();
        await expect(card).toBeVisible();
        await expect(card).toHaveClass(/\bis-highlighted\b/);
        const conversation = card.locator('[data-action="todo-conversation"]');
        await expect(conversation).toBeVisible();
        await conversation.press('Enter');
        await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
        await expect(page.locator('#chat-header-title')).toHaveText(row.title);
      }
    });
  }
});
