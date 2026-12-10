import { openSidebarEntry, expect, test } from './fixtures/orkas';


test('waits for a fresh WooCommerce refund decision even in Trusted mode', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Review a refund' },
  );
  expect(await orkas.invoke('permissions.setLocalExecMode', { mode: 'all_files_auto' })).toMatchObject({ ok: true });
  const dialog = page.locator('.bash-permission-dialog');
  for (const [language, approved] of [['en', false], ['zh', true]] as const) {
    await page.evaluate(locale => (window as any).setLang(locale), language);
    await orkas.electronApp!.evaluate(({ app }, cid) => {
      const load = (process as any).mainModule.require;
      const { requestActionConfirm } = load(app.getAppPath() + '/src/main/features/connectors/action_confirm.ts');
      const state = globalThis as typeof globalThis & { __refundDecision?: boolean };
      state.__refundDecision = undefined;
      // Exercise the real approval gate and IPC without executing a refund.
      void requestActionConfirm({
        cid, connectorId: 'woocommerce', displayName: 'WooCommerce',
        toolName: 'execute_high_impact', risk: 'H',
        args: { action: 'refunds.create', parameters: { body: { compute_totals: true } } },
      }).then((decision: boolean) => { state.__refundDecision = decision; });
    }, conversation.conversation_id);
    const decision = () => orkas.electronApp!.evaluate(() => (globalThis as any).__refundDecision);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('refunds.create');
    await expect(dialog.locator('[data-id="allow_run"]')).toHaveCount(0);
    expect(await decision()).toBeUndefined();
    await dialog.screenshot({ path: testInfo.outputPath(`refund-${language}.png`) });
    await dialog.locator(approved ? '[data-id="allow_once"]' : '[data-act="cancel"]').click();
    await expect.poll(decision).toBe(approved);
    await expect(dialog).toHaveCount(0);
  }
});

test('reuses a WooCommerce task approval only for the reviewed gateway update', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Review checkout settings' },
  );
  const cid = conversation.conversation_id;
  expect(await orkas.invoke('permissions.setLocalExecMode', { mode: 'all_files_auto' })).toMatchObject({ ok: true });
  const request = (id: string, taskEnded = false) => orkas.electronApp!.evaluate(({ app }, input) => {
    const load = (process as any).mainModule.require;
    const { requestActionConfirm, cancelForCid } = load(app.getAppPath() + '/src/main/features/connectors/action_confirm.ts');
    const state = globalThis as typeof globalThis & { __gatewayDecision?: boolean };
    state.__gatewayDecision = undefined;
    if (input.taskEnded) cancelForCid(input.cid);
    void requestActionConfirm({
      cid: input.cid, connectorId: 'woocommerce', displayName: 'WooCommerce', toolName: 'execute_high_impact', risk: 'H',
      sensitiveOperation: 'external_or_financial_change',
      args: { action: 'PUT /payment_gateways/{id}', parameters: { path: { id: input.id }, body: { title: 'Checkout' } } },
    }).then((decision: boolean) => { state.__gatewayDecision = decision; });
  }, { cid, id, taskEnded });
  const decision = () => orkas.electronApp!.evaluate(() => (globalThis as any).__gatewayDecision);
  await page.evaluate(() => (window as any).setLang('zh'));
  await request('gateway-a');
  const dialog = page.locator('.bash-permission-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('任务授权仅覆盖此处显示的操作和目标。');
  await dialog.locator('summary').click();
  await expect(dialog.locator('pre')).toContainText('gateway-a');
  await dialog.screenshot({ path: testInfo.outputPath('gateway-task-approval.png') });
  await dialog.locator('[data-id="allow_run"]').click();
  await expect.poll(decision).toBe(true);
  await request('gateway-a');
  await expect.poll(decision).toBe(true);
  await expect(dialog).toHaveCount(0);
  for (const [id, taskEnded] of [['gateway-b', false], ['gateway-a', true]] as const) {
    await request(id, taskEnded);
    await expect(dialog).toBeVisible();
    expect(await decision()).toBeUndefined();
    await dialog.locator('[data-act="cancel"]').click();
    await expect.poll(decision).toBe(false);
  }
});

test('WooCommerce setup accepts a store URL without keys and retains manual fields across locales', async ({ orkas }) => {
  const page = orkas.page!;
  await openSidebarEntry(page, '#connectors-btn');
  await page.locator('#connectors-search-input').fill('woocommerce');
  await page.locator('.connector-card[data-id="woocommerce"] [data-act="connect"]').click();
  const dialog = page.locator('#connectors-connect-modal');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-connector-field][required]')).toHaveCount(1);
  await dialog.locator('#connector-setup-field-0').fill('https://shop.example.com/wordpress');
  expect(await dialog.locator('form').evaluate(form => (form as HTMLFormElement).checkValidity())).toBe(true);
  await expect(dialog.locator('#connector-setup-field-1')).toHaveValue('');
  await expect(dialog.locator('#connector-setup-field-2')).toHaveValue('');
  for (const lang of ['en', 'zh', 'ja', 'pt', 'es', 'fr', 'ko', 'de', 'ru', 'it']) {
    await page.evaluate(async locale => { await (window as any).setLang(locale); }, lang);
    await expect(dialog.locator('.connectors-setup-instructions')).not.toBeEmpty();
    await expect(dialog).not.toContainText('connectors.setup.');
    await expect(dialog.locator('#connector-setup-field-0')).toHaveValue('https://shop.example.com/wordpress');
    await expect(dialog.locator('#connector-setup-field-2')).toHaveAttribute('type', 'password');
  }
  await dialog.locator('[data-act="cancel"]').click();
  await expect(dialog).toHaveCount(0);
  const state = await orkas.invoke<{ instances: Array<{ id: string }> }>('connectors.list');
  expect(state.instances.some(instance => instance.id === 'woocommerce')).toBe(false);
});

test('enables and disables shop management on an existing WooCommerce connection without reauthorization', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await orkas.electronApp!.evaluate(async ({ app }) => {
    const load = (process as any).mainModule.require;
    const root = app.getAppPath();
    const { getActiveUserId } = load(root + '/src/main/features/users.ts');
    const { findCatalogEntry } = load(root + '/src/main/features/connectors/catalog.ts');
    const { authorizeLocalApi, localApiStoredTransport } = load(root + '/src/main/features/connectors/local-api.ts');
    const registry = load(root + '/src/main/features/connectors/registry.ts');
    const userId = getActiveUserId();
    const entry = findCatalogEntry('woocommerce');
    // The manual-key path writes the isolated encrypted grant without making a request.
    const binding = await authorizeLocalApi(userId, entry, {
      store_url: 'https://shop.example.com/wordpress',
      consumer_key: 'ck_' + 'a'.repeat(40),
      consumer_secret: 'cs_' + 'b'.repeat(40),
    });
    const now = Date.now(), stamp = new Date(now).toISOString();
    await registry.upsert(userId, {
      id: entry.id, display_name: entry.display_name, connection_parameters: binding,
      transport: localApiStoredTransport(userId, entry), enabled_subtools: null,
      tools_cache: [], tools_cached_at: now, status: { kind: 'connected', since: now },
      created_at: stamp, updated_at: stamp,
    });
  });
  await page.evaluate(() => (window as any).setLang('en'));
  await openSidebarEntry(page, '#connectors-btn');
  await page.locator('#connectors-search-input').fill('woocommerce');
  const card = page.locator('.connector-card[data-id="woocommerce"]');
  const menu = card.locator('[data-act="menu"]');
  const management = page.locator('.connector-card-menu-popover [data-act="toggle-woo-management"]');
  const dialog = page.locator('.ui-dialog').filter({ hasText: 'Sensitive changes require confirmation.' });
  const openMenu = async () => {
    await card.hover();
    await menu.click();
  };
  const current = async () => (await orkas.invoke<{
    instances: Array<{ id: string; created_at: string; woocommerce_management_enabled?: boolean }>;
  }>('connectors.list')).instances.find(instance => instance.id === 'woocommerce');
  const original = await current();
  expect(original?.woocommerce_management_enabled).toBe(false);
  await openMenu();
  await expect(management).toHaveText('Enable store management');
  await management.focus();
  await management.press('Enter');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(await current()).toEqual(original);
  await openMenu();
  await management.click();
  await dialog.getByRole('button', { name: 'Enable', exact: true }).click();
  await expect.poll(async () => (await current())?.woocommerce_management_enabled).toBe(true);
  await expect(dialog).toHaveCount(0);
  await openMenu();
  await expect(management).toHaveText('Disable store management');
  await page.screenshot({ path: testInfo.outputPath('woocommerce-management-menu.png') });
  await management.click();
  await expect.poll(async () => (await current())?.woocommerce_management_enabled).toBe(false);
  expect((await current())?.created_at).toBe(original?.created_at);
});
