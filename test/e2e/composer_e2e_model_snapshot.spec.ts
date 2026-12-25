import { expect, test } from './fixtures/orkas';
import { holdInvokeResponse } from './fixtures/held-invoke-response';

test('shares the provider thinking choice between settings and the conversation', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  await orkas.invoke('config.setLanguage', { language: 'zh' });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  const entry = await orkas.invoke<{ ok: boolean; entryId: string }>('auth.addCustomModelEntry', {
    label: '自定义模型', baseUrl: 'https://gateway.example.test/v1', model: 'thinking-fixture', apiKey: 'synthetic-key',
  });
  expect(entry.ok).toBe(true);
  await page.locator('#settings-btn').click();
  await page.locator('[data-settings-tab="credentials"]').click();
  const modelInSettings = page.locator(`.entry-row[data-entry-id="${entry.entryId}"] .ai-select-trigger`);
  await modelInSettings.click();
  const settingsLevels = page.locator('.ai-select-popover:visible .model-thinking-segments');
  await expect(settingsLevels).toHaveAccessibleName('思考等级');
  await expect(settingsLevels.getByRole('button', { pressed: true })).toHaveText('默认');
  await expect.poll(() => settingsLevels.evaluate(bar => bar.scrollWidth <= bar.clientWidth + 1)).toBe(true);
  for (const level of ['Low', 'Medium']) {
    await settingsLevels.getByRole('button', { name: level }).click();
    await expect(modelInSettings).toContainText(`thinking-fixture · ${level}`);
    await expect(settingsLevels.getByRole('button', { pressed: true })).toHaveText(level);
  }
  const settingsScreenshot = testInfo.outputPath('model-thinking-settings.png');
  await page.screenshot({ path: settingsScreenshot, animations: 'disabled' });
  await testInfo.attach('model-thinking-settings', { path: settingsScreenshot, contentType: 'image/png' });

  const created = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {});
  const cid = created.conversation.conversation_id;
  await page.evaluate(cid => (window as any).setView('conversation', cid), cid);
  const modelInChat = page.locator('[data-composer-model-chip="conversation"]');
  await expect(modelInChat).toHaveText('thinking-fixture · Medium');
  await modelInChat.click();
  await page.locator(`[data-entry-id="${entry.entryId}"] .composer-model-menu-disclosure`).click();
  const conversationLevels = page.locator('.composer-model-menu-version-list:visible .model-thinking-segments');
  await expect(conversationLevels).toHaveAccessibleName('思考等级');
  await expect(conversationLevels.getByRole('button', { pressed: true })).toHaveText('Medium');
  await expect.poll(() => conversationLevels.evaluate(bar => bar.scrollWidth <= bar.clientWidth + 1)).toBe(true);
  await conversationLevels.getByRole('button', { name: 'High' }).click();
  await expect(modelInChat).toHaveText('thinking-fixture · High');
  await expect(conversationLevels.getByRole('button', { pressed: true })).toHaveText('High');
  const conversationScreenshot = testInfo.outputPath('model-thinking-conversation.png');
  await page.screenshot({ path: conversationScreenshot, animations: 'disabled' });
  await testInfo.attach('model-thinking-conversation', { path: conversationScreenshot, contentType: 'image/png' });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('#new-chat-btn').click();
  await page.evaluate(cid => (window as any).setView('conversation', cid), cid);
  await expect(modelInChat).toHaveText('thinking-fixture · High');
  await modelInChat.click();
  await page.locator(`[data-entry-id="${entry.entryId}"] .composer-model-menu-disclosure`).click();
  await conversationLevels.getByRole('button', { name: '默认' }).click();
  await expect(modelInChat).toHaveText('thinking-fixture');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('#settings-btn').click();
  await page.locator('[data-settings-tab="credentials"]').click();
  await expect(modelInSettings).toHaveText('thinking-fixture');
  await modelInSettings.click();
  await expect(settingsLevels.getByRole('button', { pressed: true })).toHaveText('默认');
});
test('reuses a provider level across models and restores it after an unsupported model', async ({ orkas }) => {
  const page = orkas.page!;
  const config = { baseUrl: 'https://api.openai.com/v1', protocol: 'responses', contextWindow: 131072 };
  const limited = await orkas.invoke<{ ok: boolean; entryId: string }>('auth.addCustomModelEntry', {
    ...config, label: 'Limited fixture', model: 'gpt-5.1', apiKey: 'synthetic-limited',
  });
  const preferred = await orkas.invoke<{ ok: boolean; entryId: string }>('auth.addCustomModelEntry', {
    ...config, label: 'Preferred fixture', model: 'gpt-5.2', apiKey: 'synthetic-preferred',
  });
  expect(limited.ok && preferred.ok).toBe(true);
  await page.evaluate(() => (window as any)._refreshComposerModelEntries());
  const chip = page.locator('[data-composer-model-chip="new-chat"]');
  const menu = page.locator('#composer-model-menu');
  const levels = page.locator('.composer-model-menu-version-list:visible .model-thinking-segments');
  const model = (entryId: string) => menu.locator(`[data-entry-id="${entryId}"]`);
  await chip.click();
  await model(preferred.entryId).locator('.composer-model-menu-disclosure').click();
  await expect(levels.getByRole('button')).toHaveText(['Default', 'Off', 'Low', 'Medium', 'High', 'XHigh']);
  await levels.getByRole('button', { name: 'Low', exact: true }).click();
  await expect(chip).toHaveText('gpt-5.2 · Low');
  await model(limited.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5.1 · Low');
  await chip.click();
  await model(preferred.entryId).locator('.composer-model-menu-select').click();
  await chip.click();
  await model(preferred.entryId).locator('.composer-model-menu-disclosure').click();
  await levels.getByRole('button', { name: 'XHigh', exact: true }).click();
  await expect(chip).toHaveText('gpt-5.2 · XHigh');
  await model(limited.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5.1');
  await chip.click();
  await model(limited.entryId).locator('.composer-model-menu-disclosure').click();
  await expect(levels.getByRole('button')).toHaveText(['Default', 'Off', 'Low', 'Medium', 'High']);
  await expect(levels.getByRole('button', { pressed: true })).toHaveText('Default');
  await model(preferred.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5.2 · XHigh');

  await chip.click();
  await model(limited.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5.1');
  await chip.click();
  await model(limited.entryId).locator('.composer-model-menu-disclosure').click();
  await levels.getByRole('button', { name: 'Default', exact: true }).click();
  await expect.poll(async () => (await orkas.invoke<{ level: string | null }>(
    'auth.getEntryThinking', { entryId: preferred.entryId },
  )).level).toBeNull();
  await model(preferred.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5.2');
});

test('selects the saved version when the provider row is clicked before the save reply', async ({ orkas }) => {
  const page = orkas.page!;
  const profile = await orkas.invoke<{ profileId: string }>('auth.addApiKey', {
    provider: 'openai', label: 'Version fixture', apiKey: 'synthetic-version-key',
  });
  const target = await orkas.invoke<{ entryId: string }>('auth.addEntry', {
    provider: 'openai', profileId: profile.profileId, model: 'gpt-5.6-sol',
  });
  const current = await orkas.invoke<{ entryId: string }>('auth.addCustomModelEntry', {
    label: 'Current', baseUrl: 'https://gateway.example.test/v1', model: 'fixture-current', apiKey: 'synthetic-key',
  });
  const first = async () => (await orkas.invoke<{ entries: { entryId: string; model: string }[] }>(
    'auth.listComposerEntries',
  )).entries[0];
  expect(await first()).toMatchObject({ entryId: current.entryId, model: 'fixture-current' });
  const chip = page.locator('[data-composer-model-chip="new-chat"]');
  await chip.click();
  const row = page.locator(`#composer-model-menu [data-entry-id="${target.entryId}"]`);
  await row.locator('.composer-model-menu-disclosure').click();
  await holdInvokeResponse(orkas.electronApp!, 'auth.updateEntryModel');
  try {
    await page.locator('.composer-model-menu-version-item[data-model="gpt-5.6-luna"]').click();
    await expect.poll(() => orkas.electronApp!.evaluate(() => (globalThis as any).__heldInvokeResponse.ready)).toBe(true);
    await row.locator('.composer-model-menu-select').click();
    await expect(page.locator('#composer-model-menu')).toHaveCount(0);
    expect((await first()).entryId).toBe(current.entryId);
  } finally {
    await orkas.electronApp!.evaluate(() => {
      const control = (globalThis as any).__heldInvokeResponse;
      control.release();
      control.restore();
    });
  }
  await expect(chip).toHaveText('GPT-5.6 Luna');
  expect(await first()).toMatchObject({ entryId: target.entryId, model: 'gpt-5.6-luna' });
});

for (const update of ['newer-read', 'selection'] as const) {
  test(`keeps the chosen model after a delayed list response and ${update}`, async ({ orkas: app }, testInfo) => {
    const page = app.page!;
    const next = await app.invoke<any>('auth.addCustomModelEntry', {
      label: 'next-fixture', baseUrl: 'https://gateway.example.test/v1', model: 'fixture-next-model', apiKey: 'synthetic-next-key',
    });
    const old = await app.invoke<any>('auth.addCustomModelEntry', {
      label: 'old-fixture', baseUrl: 'https://gateway.example.test/v1', model: 'fixture-old-model', apiKey: 'synthetic-old-key',
    });
    expect(next.ok && old.ok).toBe(true);
    await page.evaluate(async () => { await (window as any)._refreshComposerModelEntries(); });
    const chip = page.locator('[data-composer-model-chip="new-chat"]');
    await expect(chip.locator('.composer-model-chip-name')).toHaveText('fixture-old-model');
    if (update === 'selection') {
      await chip.click();
      await expect(page.locator('#composer-model-menu')).toBeVisible();
    }
    await holdInvokeResponse(app.electronApp!, 'auth.listComposerEntries');
    try {
      await page.evaluate(() => { const host = window as any; host.__modelReadSettled = false; host.__pendingModelRead = host._refreshComposerModelEntries().then(() => { host.__modelReadSettled = true; }); });
      await expect.poll(() => app.electronApp!.evaluate(() => (globalThis as any).__heldInvokeResponse.ready)).toBe(true);
      expect((await app.electronApp!.evaluate(() => (globalThis as any).__heldInvokeResponse.entryIds))[0]).toBe(old.entryId);
      expect(await page.evaluate(() => (window as any).__modelReadSettled)).toBe(false);
      if (update === 'selection') {
        await page.locator('#composer-model-menu .composer-model-menu-select').filter({ hasText: 'next-fixture' }).click();
      } else {
        expect((await app.invoke<any>('auth.selectEntry', { entryId: next.entryId })).ok).toBe(true);
        await page.evaluate(async () => { await (window as any)._refreshComposerModelEntries(); });
      }
      await expect(chip.locator('.composer-model-chip-name')).toHaveText('fixture-next-model');
      expect((await app.invoke<any>('auth.listComposerEntries')).entries[0].entryId).toBe(next.entryId);
      expect(await page.evaluate(() => (window as any).__modelReadSettled)).toBe(false);
      await app.electronApp!.evaluate(() => (globalThis as any).__heldInvokeResponse.release());
      const afterOldRead = await page.evaluate(async () => {
        await (window as any).__pendingModelRead;
        return document.querySelector('[data-composer-model-chip="new-chat"] .composer-model-chip-name')?.textContent;
      });
      expect(afterOldRead).toBe('fixture-next-model');
      expect((await app.invoke<any>('auth.listComposerEntries')).entries[0].entryId).toBe(next.entryId);
      await chip.screenshot({ path: testInfo.outputPath('current-model-chip.png') });
    } finally {
      await app.electronApp!.evaluate(() => {
        const control = (globalThis as any).__heldInvokeResponse; control.release(); control.restore();
      });
    }
  });
}
