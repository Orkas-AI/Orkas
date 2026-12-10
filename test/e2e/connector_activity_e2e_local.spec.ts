import { expect, test } from './fixtures/orkas';

test('a local user can opt in, reopen Activity settings and keep a free connector selected without an Orkas API Key', async ({ appPage, orkas }) => {
  await appPage.setViewportSize({ width: 960, height: 640 });
  await orkas.electronApp!.evaluate(async ({ app }) => {
    const load = (process as any).mainModule.require;
    const root = app.getAppPath();
    const uid = load(root + '/src/main/features/users.ts').getActiveUserId();
    const now = new Date().toISOString();
    await load(root + '/src/main/features/connectors/registry.ts').upsert(uid, {
      id: 'github', origin: 'catalog', display_name: 'GitHub', transport: null, enabled_subtools: null,
      status: { kind: 'connected', since: now }, oauth_grant: { server_grant_id: 'fixture-github' },
      tools_cached_at: now, created_at: now, updated_at: now,
      tools_cache: [{ name: 'list_notifications', description: 'Notifications', annotations: { readOnlyHint: true },
        input_schema: { type: 'object', properties: { since: {}, before: {}, page: {}, perPage: {} } } }],
    });
    load(root + '/src/main/features/component_enabled.ts').setConnectorEnabled(uid, 'github', true);
  });
  await appPage.getByRole('tab', { name: 'Activity', exact: true }).click();
  const opener = appPage.getByRole('button', { name: 'Activity settings', exact: true }).filter({ visible: true }).first();
  await expect(opener).toBeInViewport();
  await opener.click();
  const dialog = appPage.getByRole('dialog', { name: 'Activity settings' });
  const toggle = dialog.getByRole('checkbox', { name: 'Connector updates' });
  const github = dialog.getByRole('checkbox', { name: /GitHub/ });
  await expect(toggle).not.toBeChecked();
  await expect(github).not.toBeChecked();
  await toggle.check();
  await github.check();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await opener.click();
  await expect(toggle).toBeChecked();
  await expect(github).toBeChecked();
  await expect(dialog.locator('[data-activity-check-now]')).toBeEnabled();
  await expect(dialog.locator('[data-activity-device-row]')).toHaveCount(0);
  expect(await orkas.invoke('connectorActivity.save', { takeOver: true })).toMatchObject({ ok: false });
  expect(await orkas.invoke('connectorActivity.settings')).toMatchObject({ enabled: true, canCheckNow: true });
});

test('shows local cards in Activity and keeps dismiss and clear decisions after reopening', async ({ appPage, orkas }, testInfo) => {
  await appPage.setViewportSize({ width: 800, height: 560 });
  await appPage.evaluate(() => (window as any).setLang('zh'));
  const cards = [
    { id: 'a'.repeat(32), group: 'attention', title: '有一条待审查的更新', messageIds: ['review'],
      action: { kind: 'review', text: '审查更新', dueDate: null } },
    { id: 'b'.repeat(32), group: 'recent', title: '任务进展已就绪', messageIds: ['progress'], action: null },
  ];
  await orkas.electronApp!.evaluate(async ({ app }, rows) => {
    const load = (process as any).mainModule.require;
    const root = app.getAppPath();
    const uid = load(root + '/src/main/features/users.ts').getActiveUserId();
    const { saveActivityCards } = load(root + '/src/main/features/connector_activity/cards.ts');
    await saveActivityCards(uid, rows.map(row => ({
      ...row, threadId: row.messageIds[0], at: Date.now() - 60_000, summary: '连接器摘要',
      reason: '状态变化', projectId: null, source: { id: 'github', connection: 'a'.repeat(64) },
    })), () => true);
  }, cards);
  await appPage.getByRole('tab', { name: '动态', exact: true }).click();
  const attention = appPage.getByRole('button', { name: /有一条待审查的更新/ });
  const recent = appPage.getByRole('button', { name: /任务进展已就绪/ });
  await expect(attention).toBeVisible();
  await expect(recent).toBeVisible();
  await attention.click();
  const card = appPage.getByRole('dialog', { name: '有一条待审查的更新' });
  await expect(card.getByText('连接器摘要')).toBeVisible();
  await expect(card.locator('[data-activity-handle]')).toBeVisible();
  await card.locator('[data-activity-dismiss]').click();
  await expect(attention).toHaveCount(0);
  await expect(recent).toBeVisible();
  const opener = appPage.locator('#home-activity-actions button');
  await opener.click();
  const settings = appPage.getByRole('dialog', { name: '动态管理' });
  await settings.getByRole('button', { name: '清空记录' }).click();
  const confirmation = appPage.getByRole('alertdialog', { name: '清空记录' });
  await expect(confirmation.getByText('仅清空本机的动态记录。')).toBeVisible();
  await confirmation.getByRole('button', { name: '取消' }).click();
  expect(await orkas.invoke('connectorActivity.detail', { id: cards[1].id })).toMatchObject({ card: { title: cards[1].title } });
  await settings.screenshot({ path: testInfo.outputPath('connector-activity-local-settings.png') });
  await settings.getByRole('button', { name: '清空记录' }).click();
  await confirmation.getByRole('button', { name: '确认清空' }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(recent).toHaveCount(0);
  expect(await orkas.invoke('connectorActivity.detail', { id: cards[1].id })).toMatchObject({ card: null });
});
