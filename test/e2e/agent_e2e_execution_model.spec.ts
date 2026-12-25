import { expect, openSidebarEntry, test } from './fixtures/orkas';

test('keeps the agent choice separate from the composer and records it only on manually configured replies', async ({ modelOrkas: app }, info) => {
  const page = app.page!;
  const { agent } = await app.invoke<any>('agents.create', { name: 'Writer', description: 'Review project updates.' });
  const { entryId } = await app.invoke<any>('auth.addCustomModelEntry', {
    label: 'Writer account', model: 'writer-model', apiKey: 'local-unused', baseUrl: app.getModelApiBaseUrl(),
  });
  const entries = async () => (await app.invoke<any>('auth.listComposerEntries')).entries;
  const global = (await entries()).find((row: any) => row.entryId !== entryId && row.selectable !== false);
  await app.invoke('auth.selectEntry', { entryId: global.entryId });
  await openSidebarEntry(page, '#agents-btn');
  await page.evaluate(async id => { await (window as any).setLang('zh'); await (window as any).openAgentDetail(id); }, agent.agent_id);
  const field = page.locator('#agents-detail-model-section');
  const chip = field.locator('.composer-model-chip');
  await expect(chip).toHaveText('默认');
  const width = (await chip.boundingBox())!.width;
  expect(width).toBeLessThanOrEqual(232);
  await chip.click();
  const menu = page.locator('#composer-model-menu');
  await expect(menu.locator('[aria-checked="true"]')).toHaveText('默认');
  // A same-agent details refresh can arrive while the user chooses a model.
  await page.evaluate(id => {
    (window as any)._mountAgentModelChip(document.getElementById('agents-detail-model'), id);
  }, agent.agent_id);
  await page.evaluate(() => (window as any).refreshModelConfigSnapshot());
  await expect(menu).toBeVisible();
  await page.screenshot({ path: info.outputPath('model-menu.png') });
  await menu.locator('[data-entry-id="' + entryId + '"] .composer-model-menu-disclosure').click();
  await page.locator('.composer-model-menu-version-list .model-thinking-segments button[value="high"]').click();
  await expect(chip).toHaveText('writer-model · High');
  await expect(menu.locator('[aria-checked="true"]')).toContainText('writer-model');
  await expect(page.locator('.composer-model-menu-version-list .model-thinking-segments [aria-pressed="true"]')).toHaveText('High');
  await page.keyboard.press('Escape');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(chip).toBeVisible();
  expect((await chip.boundingBox())!.width).toBe(width);
  await expect(field).toContainText('仅对此智能体生效。选择「默认」时沿用全局配置。');
  expect((await entries())[0].entryId).toBe(global.entryId);
  expect((await entries()).find((row: any) => row.entryId === entryId).thinkingLevel).toBeFalsy();
  await page.screenshot({ path: info.outputPath('model-selected.png') });

  await page.locator('#agent-use-btn').click();
  await page.locator('.chat-rich-editor[data-rich-input-id="new-chat-input"]').fill('Draft a short project update.');
  await page.locator('#new-chat-send-btn').click();
  const footer = page.locator('#chat-history .chat-msg-run-facts');
  await expect(footer).toHaveText('writer-model · High');
  expect(app.modelRequests.some(row => row.model === 'writer-model' && row.reasoning_effort === 'high')).toBe(true);
  const cid = await page.evaluate<string>('currentCid');
  await page.screenshot({ path: info.outputPath('model-footer.png') });
  await openSidebarEntry(page, '#agents-btn');
  await page.evaluate(async id => { await (window as any).openAgentDetail(id); }, agent.agent_id);
  await expect(chip).toHaveText('writer-model · High');
  await chip.click();
  await menu.locator('.composer-model-menu-select').first().click();
  await expect(chip).toHaveText('默认');
  await page.evaluate(async id => { await (window as any).setView('conversation', id); }, cid);
  await expect(footer).toHaveText('writer-model · High');
  const editor = page.locator('.chat-rich-editor[data-rich-input-id="chat-input"]');
  await editor.fill('Shorten it.');
  await editor.press('Enter');
  await expect.poll(async () => (await app.invoke<any>('conversations.history', { cid, limit: 20 })).history
    .filter((row: any) => row.from === agent.agent_id).length).toBe(2);
  await expect(footer).toHaveCount(1);
  expect(app.modelRequests.at(-1)?.model).toBe(global.model);
});

test('Commander resets a missing configured model and completes on the configured default', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const { entries } = await app.invoke<any>('auth.listComposerEntries');
  const fallback = entries.find((row: any) => row.selectable !== false);
  const missing = await app.invoke<any>('auth.addCustomModelEntry', {
    label: 'Removed model fixture', model: 'missing-local-chat', baseUrl: app.getModelApiBaseUrl(), apiKey: 'fixture',
  });
  await app.invoke('auth.selectEntry', { entryId: fallback.entryId });
  const selection = { entryId: missing.entryId, model: 'missing-local-chat' };
  expect(await app.invoke('auth.setAgentModel', { agentId: 'commander', selection })).toMatchObject({ ok: true });
  app.setModelMode('custom-model-missing');
  app.expectApiFailure('POST', '/api/v1/chat/completions', 404);
  await page.locator('.chat-rich-editor[data-rich-input-id="new-chat-input"]').fill('Give me a short greeting.');
  await page.locator('#new-chat-send-btn').click();
  const reply = page.locator('#chat-history .chat-message.assistant').last();
  await expect(reply).toContainText('Hello from the local E2E model.');
  expect(app.modelRequests.map(request => request.model)).toEqual([selection.model, fallback.model]);
  await expect.poll(async () => (await app.invoke<any>('auth.getAgentModel', { agentId: 'commander' })).selection).toBeNull();
  await openSidebarEntry(page, '#agents-btn');
  await page.evaluate(async () => { await (window as any).openAgentDetail('commander'); });
  await expect(page.locator('#agents-detail-model .composer-model-chip')).toHaveText('Default');
});

test('stores a separate version across restarts and resets it after removal', async ({ orkas: app }, info) => {
  const { profileId } = await app.invoke<any>('auth.addApiKey', {
    provider: 'openai', apiKey: 'local-fixture', label: 'Version account',
  });
  const { entryId } = await app.invoke<any>('auth.addEntry', { provider: 'openai', profileId, model: 'gpt-5.6-sol' });
  const openDetails = async () => {
    const page = app.page!;
    await openSidebarEntry(page, '#agents-btn');
    await page.evaluate(async () => { await (window as any).openAgentDetail('commander'); });
    return page.locator('#agents-detail-model .composer-model-chip');
  };
  const chip = await openDetails();
  await chip.click();
  const page = app.page!;
  const openVersions = async () => page.locator('#composer-model-menu [data-entry-id="' + entryId + '"] .composer-model-menu-disclosure').click();
  await openVersions();
  await page.locator('.composer-model-menu-version-item[data-model="gpt-5.6-terra"]').click();
  await expect(chip).toContainText(/Terra/i);
  await expect(page.locator('.composer-model-menu-version-item[data-model="gpt-5.6-terra"]')).toHaveAttribute('aria-checked', 'true');
  await page.locator('.model-thinking-segments button[value="high"]:visible').click();
  await expect(chip).toHaveText(/Terra · High/i);
  await page.locator('.composer-model-menu-version-item[data-model="gpt-5.6-sol"]').click();
  await expect(chip).toHaveText(/Sol · High/i);
  await expect(page.locator('.model-thinking-segments [aria-pressed="true"]:visible')).toHaveText('High');
  await expect(page.locator('.composer-model-menu-version-item[data-model="gpt-5.6-sol"]:visible')).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: info.outputPath('agent-version.png'), animations: 'disabled' });
  await page.locator('.composer-model-menu-version-item[data-model="gpt-5.6-terra"]').click();
  await expect(chip).toHaveText(/Terra · High/i);
  const title = await chip.textContent();
  await app.relaunch();
  const restored = await openDetails();
  await expect(restored).toHaveText(title!);
  const global = (await app.invoke<any>('auth.listComposerEntries')).entries.find((row: any) => row.entryId === entryId);
  expect(global.model).toBe('gpt-5.6-sol');
  expect(global.thinkingLevel).toBeFalsy();
  await app.invoke('auth.removeEntry', { entryId });
  await app.page!.evaluate(() => window.dispatchEvent(new CustomEvent('orkas:model-entries-changed')));
  await expect(restored).toHaveText('Default');
  await restored.click();
  await expect(app.page!.locator('#composer-model-menu [aria-checked="true"]')).toHaveText('Default');
});

test('parallel mentions resolve their own models without labeling the default agent', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const createAgent = async (name: string) => (await app.invoke<any>('agents.create', { name })).agent.agent_id;
  const writer = await createAgent('DraftWriter');
  const reviewer = await createAgent('DraftReviewer');
  const global = (await app.invoke<any>('auth.listComposerEntries')).entries[0];
  const { entryId } = await app.invoke<any>('auth.addCustomModelEntry', {
    label: 'Draft provider', model: 'draft-chat', baseUrl: app.getModelApiBaseUrl(), apiKey: 'fixture',
  });
  await app.invoke('auth.selectEntry', { entryId: global.entryId });
  await app.invoke('auth.setAgentModel', { agentId: writer, selection: { entryId, model: 'draft-chat' } });
  await page.evaluate(async () => {
    await (window as any).loadRendererFeature('agents');
    await (window as any).loadAgents(true, { summary: true });
  });
  app.setDispatchPlanReplies([JSON.stringify({ tasks: [
    { key: 't1', assignee: 'a1', part: 'Suggest a title', after: [] },
    { key: 't2', assignee: 'a2', part: 'Suggest a reviewer checklist', after: [] },
  ], references: [], question: null })]);
  await page.locator('.chat-rich-editor[data-rich-input-id="new-chat-input"]').fill(
    '@DraftWriter suggest a title. @DraftReviewer suggest a reviewer checklist.');
  await page.locator('#new-chat-send-btn').click();
  await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
  const cid = await page.evaluate<string>('currentCid');
  const replies = async () => (await app.invoke<any>('conversations.history', { cid, limit: 20 })).history
    .filter((row: any) => [writer, reviewer].includes(row.from));
  await expect.poll(async () => (await replies()).length).toBe(2);
  const rows = await replies();
  expect(rows.find((row: any) => row.from === writer).run_facts.selected_model).toBe('draft-chat');
  expect(rows.find((row: any) => row.from === reviewer).run_facts).toBeUndefined();
  await expect(page.locator('#chat-history .chat-msg-run-facts')).toHaveText('draft-chat');
  expect(app.modelRequests.map(row => row.model).sort()).toEqual(['draft-chat', global.model].sort());
});

test('agent picker inherits composer thinking and follows its supported-level and Default behavior', async ({ orkas: app }, info) => {
  const page = app.page!;
  const add = (model: string) => app.invoke<{ entryId: string }>('auth.addCustomModelEntry', {
    label: model, model, apiKey: 'fixture-' + model, baseUrl: 'https://api.openai.com/v1',
    protocol: 'responses', contextWindow: 131072,
  });
  const first = await add('gpt-5.2');
  const limited = await add('gpt-5');
  await app.invoke('auth.setEntryThinking', { entryId: first.entryId, model: 'gpt-5.2', level: 'low' });
  await openSidebarEntry(page, '#agents-btn');
  await page.evaluate(async () => {
    await (window as any).setLang('zh');
    await (window as any).openAgentDetail('commander');
  });
  const chip = page.locator('#agents-detail-model .composer-model-chip');
  const row = (id: string) => page.locator('#composer-model-menu [data-entry-id="' + id + '"]');
  const levels = page.locator('.composer-model-menu-version-list:visible .model-thinking-segments');
  const current = levels.locator('[aria-pressed="true"]');
  await chip.click();
  await row(first.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5.2 · Low');
  await expect(page.locator('#composer-model-menu')).toBeHidden();
  await chip.click();
  await row(first.entryId).locator('.composer-model-menu-disclosure').click();
  await expect(current).toHaveText('Low');
  await levels.locator('button[value="high"]').click();
  await expect(chip).toHaveText('gpt-5.2 · High');
  await expect(current).toHaveText('High');
  await levels.locator('button[value="xhigh"]').click();
  await expect(chip).toHaveText('gpt-5.2 · XHigh');
  await expect(current).toHaveText('XHigh');
  await page.screenshot({ path: info.outputPath('agent-thinking.png'), animations: 'disabled' });
  await row(limited.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5');
  await chip.click();
  await row(limited.entryId).locator('.composer-model-menu-disclosure').click();
  await expect(current).toHaveText('默认');
  await row(first.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5.2 · XHigh');
  await chip.click();
  await row(first.entryId).locator('.composer-model-menu-disclosure').click();
  await levels.locator('button[value=""]').click();
  await expect(current).toHaveText('默认');
  await expect(chip).toHaveText('gpt-5.2');
  await row(limited.entryId).locator('.composer-model-menu-select').click();
  await expect(chip).toHaveText('gpt-5');
  expect(await app.invoke('auth.getEntryThinking', { entryId: first.entryId })).toMatchObject({ level: 'low' });
});
