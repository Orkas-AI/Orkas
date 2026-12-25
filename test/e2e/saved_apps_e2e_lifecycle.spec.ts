import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expectComposerText } from './fixtures/composer';
import { reopenCompletedConversation } from './fixtures/conversation-completion';
import { openSidebarEntry, expect, test } from './fixtures/orkas';
declare const currentCid: string;


test('returns a specialist edit to Commander and reopens the same saved app', async ({ modelOrkas: orkas }) => {
  test.setTimeout(120_000);
  const page = orkas.page!;
  const title = 'Delegated budget tracker';
  const source = orkas.createWorkspaceFile('delegated-budget/index.html', '<!doctype html><h1>Budget before edit</h1>');
  const original = await orkas.invoke<any>('savedApps.saveFromPath', { path: source, title });
  expect(original.ok).toBe(true);
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${original.id}"]`);
  const before = await orkas.openPreview(() => card.click());
  await expect(before.frameLocator('.saved-app-viewer-frame').getByRole('heading', { name: 'Budget before edit' })).toBeVisible();
  await orkas.closePreview(before);

  let delegated = false;
  let artifactId = '';
  orkas.setModelRequestScript((request, tools) => {
    const receipt = (id: string) => (request.messages as any[]).find(row => row.role === 'tool' && row.tool_call_id === id)?.content;
    if (!tools.has('hand_off_to')) {
      expect(tools.has('save_app')).toBe(false);
      if (!receipt('draft-budget')) return { calls: [{ callId: 'draft-budget', name: 'create_artifact',
        args: { title, files: [{ path: 'index.html', content: '<!doctype html><h1>Budget after edit</h1>' }] } }] };
      artifactId = /\(id ([\w-]+)\)/.exec(receipt('draft-budget'))?.[1] || '';
      expect(artifactId).toBeTruthy();
      return { text: `Revision ${artifactId} is ready. Saving the original requires Commander.\n<handback reason="capability_boundary" />` };
    }
    if (!delegated) {
      delegated = true;
      return { calls: [{ callId: 'delegate-budget', name: 'hand_off_to',
        args: { to: 'ProductDeveloper', message: 'Prepare the revised budget app.' } }] };
    }
    expect(JSON.stringify(request.messages)).toContain('terminal_agent_handback');
    if (!tools.has('save_app')) return { calls: [{ callId: 'load-budget-saving', name: 'tool_load', args: { groups: ['apps'] } }] };
    if (!receipt('inspect-budget')) return { calls: [{ callId: 'inspect-budget', name: 'save_app',
      args: { action: 'inspect', artifact_id: artifactId } }] };
    const target = JSON.parse(receipt('inspect-budget')).target;
    expect(target.app_id).toBe(original.id);
    if (!receipt('save-budget')) return { calls: [{ callId: 'save-budget', name: 'save_app',
      args: { artifact_id: artifactId, mode: 'update', app_id: target.app_id, expected_revision: target.revision } }] };
    expect(JSON.parse(receipt('save-budget'))).toMatchObject({ status: 'saved', action: 'updated', app: { id: original.id } });
    return { text: 'The original budget app is updated.' };
  });

  await card.hover();
  await card.locator('[data-app-more]').click();
  await page.locator('.app-row-menu [data-action="edit"]').click();
  await page.locator('#chat-input').fill('Update the budget heading and save the original app.');
  await page.locator('#chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')
    .getByText('The original budget app is updated.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await reopenCompletedConversation(page);
  const apps = await orkas.invoke<any>('savedApps.list', { localOnly: true });
  expect(apps.apps.map((row: any) => row.id)).toEqual([original.id]);
  await openSidebarEntry(page, '#apps-btn');
  const reopened = await orkas.openPreview(() => card.click());
  await expect(reopened.frameLocator('.saved-app-viewer-frame').getByRole('heading', { name: 'Budget after edit' })).toBeVisible();
  await orkas.closePreview(reopened);
});

test('saves and updates a workspace app through Commander and reopens the durable result', async ({ modelOrkas: orkas }, info) => {
  test.setTimeout(120000);
  let page = orkas.page!;
  const source = orkas.createWorkspaceFile('commander-quote/index.html', '<!doctype html><title>Quote</title><h1>Original quote</h1>');
  let appId = '', loaded = false;
  orkas.setModelRequestScript((request, tools) => {
    const receipt = (id: string) => {
      const row = (request.messages as any[]).find(row => row.role === 'tool' && row.tool_call_id === id);
      return row ? JSON.parse(row.content) : null;
    };
    if (!tools.has('save_app')) {
      loaded = true;
      return { calls: [{ callId: 'load-app-saving', name: 'tool_load', args: { groups: ['apps'] } }] };
    }
    if (!receipt('save-quote')) return { calls: [{ callId: 'save-quote', name: 'save_app', args: { path: source } }] };
    expect(receipt('save-quote')).toMatchObject({ status: 'saved', action: 'created' });
    appId = receipt('save-quote').app.id;
    if (!receipt('inspect-quote')) {
      writeFileSync(source, '<!doctype html><title>Quote</title><h1>Updated quote</h1><button onclick="this.textContent=\'Working\'">Try</button>');
      return { calls: [{ callId: 'inspect-quote', name: 'save_app', args: { action: 'inspect', path: source } }] };
    }
    const target = receipt('inspect-quote').target;
    if (!receipt('update-quote')) return { calls: [{ callId: 'update-quote', name: 'save_app',
      args: { path: source, mode: 'update', app_id: target.app_id, expected_revision: target.revision } }] };
    expect(receipt('update-quote')).toMatchObject({ status: 'saved', action: 'updated', app: { id: appId } });
    if (!receipt('open-quote')) return { calls: [{ callId: 'open-quote', name: 'open_app_view', args: receipt('update-quote').navigation }] };
    return { text: 'The updated quote application is saved.' };
  });
  await page.locator('#new-chat-input').fill('Save this quote tool and then save its revised version to the same application.');
  await page.locator('#new-chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]'))
    .toContainText('The updated quote application is saved.', { timeout: 60000 });
  expect(loaded).toBe(true);
  const apps = await orkas.invoke<any>('savedApps.list', { localOnly: true });
  expect(apps.apps.map((row: any) => row.id)).toEqual([appId]);
  const cid = await page.evaluate<string>('currentCid');
  page = await orkas.relaunch();
  await page.evaluate(async cid => { await (window as any).loadConversations(); (window as any).setView('conversation', cid); }, cid);
  const entry = page.locator('#chat-history .chat-app-nav-btn');
  await expect(entry).toHaveCount(1);
  const preview = await orkas.openPreview(() => entry.click());
  const frame = preview.frameLocator('.saved-app-viewer-frame');
  await expect(frame.getByRole('heading', { name: 'Updated quote' })).toBeVisible();
  await frame.getByRole('button', { name: 'Try', exact: true }).click();
  await expect(frame.getByRole('button', { name: 'Working', exact: true })).toBeVisible();
  await preview.screenshot({ path: info.outputPath('commander-saved-app-reopened.png') });
  await orkas.closePreview(preview);
});

test('prepares a legacy app with immediate feedback and sends hidden edit context after reopening', async ({ modelOrkas: orkas }, info) => {
  const page = orkas.page!;
  orkas.setModelTextReplies(['APP_EDIT_ACK']);
  const title = 'ROI 计算器 — Quarterly return and investment planner';
  const source = orkas.createWorkspaceFile('edit-requirements/index.html', '<!doctype html><h1>ROI calculator</h1>');
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: source, title });
  expect(saved.ok).toBe(true);
  const metaPath = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps', saved.id, '__orkas-meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')); delete meta.appType;
  writeFileSync(metaPath, JSON.stringify(meta));
  await openSidebarEntry(page, '#apps-btn');
  await orkas.electronApp!.evaluate(() => {
    const main = (process as any).mainModule;
    const fs = main.require('node:fs/promises');
    const original = fs.cp;
    let release: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    (globalThis as any).__releaseEditPreparation = () => { release(); fs.cp = original; main.require('node:module').syncBuiltinESMExports(); };
    fs.cp = async (...args: any[]) => {
      if (String(args[1]).includes('app-edits')) await held;
      return original(...args);
    };
    main.require('node:module').syncBuiltinESMExports();
  });
  try {
    const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
    await card.hover();
    await card.locator('[data-app-more]').click();
    await page.locator('.app-row-menu [data-action="edit"]').evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
    await expect(card).toHaveAttribute('aria-busy', 'true');
    for (const [lang, width, height, label] of [['zh', 1100, 760, '加载中…'], ['en', 640, 600, 'Loading…']] as const) {
      await page.evaluate(lang => (window as any).setLang(lang), lang);
      await page.setViewportSize({ width, height });
      await expect(card.locator('[data-app-edit-status]')).toHaveText(label);
      await card.hover();
      await card.locator('[data-app-more]').click();
      await expect(page.locator('.app-row-menu [data-action="edit"]')).toBeDisabled();
      await page.keyboard.press('Escape');
      expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`edit-preparing-${lang}.png`) });
    }
  } finally {
    await orkas.electronApp!.evaluate(() => { (globalThis as any).__releaseEditPreparation(); delete (globalThis as any).__releaseEditPreparation; });
  }
  await expect(page.locator('#panel-conversation')).toHaveClass(/active/);
  const cid = await page.evaluate(() => currentCid);
  const input = page.locator('#chat-input');
  await expectComposerText(input, '');
  const editor = page.locator('.chat-rich-editor[data-rich-input-id="chat-input"]');
  await expect(editor).toBeFocused();
  await expect(page.locator('#chat-attachments')).toContainText('app-source.md');
  for (const [lang, width, height, hint] of [['zh', 1100, 760, '描述需要修改的内容...'], ['en', 640, 600, 'Describe what to change...']] as const) {
    await page.evaluate(lang => (window as any).setLang(lang), lang);
    await page.setViewportSize({ width, height });
    await expect(input).toHaveAttribute('placeholder', hint);
    await page.screenshot({ path: info.outputPath(`edit-empty-${lang}.png`) });
  }
  await editor.fill('Add a reset button to the calculator');
  // A real renderer reload restores both the requirements draft and persisted
  // source association before sending through the normal native transport.
  await page.reload();
  await page.evaluate(async cid => { await (window as any).loadConversations(); (window as any).setView('conversation', cid); }, cid);
  await expectComposerText(input, 'Add a reset button to the calculator');
  await expect(input).toHaveAttribute('placeholder', 'Describe what to change...');
  await page.locator('#chat-send-btn').click();
  const bubble = page.locator('#chat-history .chat-message.user .chat-bubble');
  await expect(bubble).toContainText('Add a reset button to the calculator');
  await expect(bubble).not.toContainText('Modify the interactive app');
  await expect.poll(() => orkas.modelRequests.length).toBeGreaterThan(0);
  expect(JSON.stringify(orkas.modelRequests).includes('Modify the interactive app')).toBe(true);
  expect(JSON.stringify(orkas.modelRequests).includes(title)).toBe(true);
  await expect(page.locator('#chat-history .chat-message.assistant')).toContainText('APP_EDIT_ACK');
  await expect(input).toHaveAttribute('placeholder', await page.evaluate(() => (window as any).t('chat.input_placeholder')));
  const listed = await orkas.invoke<any>('conversations.list');
  expect(listed.conversations.filter((conv: any) => conv.assistance?.kind === 'app_editing')).toHaveLength(1);
  const record = readFileSync(path.join(orkas.workspaceRoot, 'account-e2e/cloud/chats', `${cid}.jsonl`), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).find(row => row.from === 'user');
  expect(record.text).toBe('Add a reset button to the calculator');
  expect(record.model_text).toContain('app-source.md');
  expect(record.model_text).toContain(title);
  expect(readFileSync(metaPath, 'utf8')).toBe(JSON.stringify(meta));
});

test('retains saved app cards when the local inventory is unreadable and recovers the same app', async ({orkas}, info) => {
  const page=orkas.page!;
  const source=orkas.createWorkspaceFile('inventory-recovery/index.html','<!doctype html><h1>Charging planner</h1>');
  const saved=await orkas.invoke<any>('savedApps.saveFromPath',{path:source,title:'Charging planner'});
  expect(saved.ok).toBe(true);
  await openSidebarEntry(page,'#apps-btn');
  const card=page.locator(`.app-card[data-app-id="${saved.id}"]`);
  await expect(card).toBeVisible();
  const initialIds=await page.locator('.app-card[data-app-id]').evaluateAll(nodes=>nodes.map(n=>(n as HTMLElement).dataset.appId).sort());
  expect(initialIds).toEqual(['builtin-content-workbench','builtin-product-listing',saved.id].sort());
  const root=path.join(orkas.workspaceRoot,'account-e2e/cloud/saved_apps');
  await orkas.electronApp!.evaluate((_electron,root)=>{
    const main=(process as any).mainModule,fs=main.require('node:fs'),modules=main.require('node:module');
    const original=fs.readdirSync;
    (globalThis as any).__restoreSavedInventory=()=>{fs.readdirSync=original;modules.syncBuiltinESMExports();};
    fs.readdirSync=(target:any,...args:any[])=>{
      if(String(target)===root)throw Object.assign(new Error('PRIVATE inventory unavailable'),{code:'EIO'});
      return original(target,...args);
    };
    modules.syncBuiltinESMExports();
  },root);
  try {
    await page.evaluate(()=>(window as any).loadSavedApps(true));
    await expect(card).toBeVisible();
    await expect(page.locator('#apps-empty')).toBeHidden();
    expect(await page.locator('.app-card[data-app-id]').evaluateAll(nodes=>nodes.map(n=>(n as HTMLElement).dataset.appId).sort())).toEqual(initialIds);
    await expect(page.locator('#apps-page-header-count')).toHaveText('3');
  } finally {
    await orkas.electronApp!.evaluate(()=>{
      (globalThis as any).__restoreSavedInventory();delete (globalThis as any).__restoreSavedInventory;
    });
  }
  await page.evaluate(()=>(window as any).loadSavedApps(true));
  await expect(card).toBeVisible();
  expect((await orkas.invoke<any>('savedApps.list')).apps.map((a:any)=>a.id)).toEqual([saved.id]);
  expect(readFileSync(source,'utf8')).toContain('Charging planner');
  await orkas.acknowledgeInvokeFailures('savedApps.list',1);
  const preview=await orkas.openPreview(()=>card.click());
  await expect(preview.frameLocator('.saved-app-viewer-frame').locator('h1')).toHaveText('Charging planner');
  await preview.screenshot({path:info.outputPath('recovered-planner.png')});
  await orkas.closePreview(preview);
  expect(orkas.modelRequests).toHaveLength(0);
});

test('shows and opens readable apps on the first visit when one directory is unavailable', async ({ orkas }, info) => {
  const page = orkas.page!;
  const keep = orkas.createWorkspaceFile('app-list-keep/index.html', '<!doctype html><h1>Budget planner</h1>');
  const affected = orkas.createWorkspaceFile('app-list-fault/index.html', '<!doctype html><h1>Travel planner</h1>');
  const healthy = await orkas.invoke<any>('savedApps.saveFromPath', { path: keep, title: 'Budget planner' });
  const unavailable = await orkas.invoke<any>('savedApps.saveFromPath', { path: affected, title: 'Travel planner' });
  expect(healthy.ok && unavailable.ok).toBe(true);
  const faultyDir = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps', unavailable.id);
  const healthyCard = page.locator(`.app-card[data-app-id="${healthy.id}"]`);
  const restoredCard = page.locator(`.app-card[data-app-id="${unavailable.id}"]`);
  const warning = page.locator('#apps-list-warning');
  await orkas.electronApp!.evaluate((_electron, dir) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const fs = load('node:fs'), modules = load('node:module');
    const original = fs.lstatSync;
    (globalThis as any).__restoreAppDirectoryLookup = () => { fs.lstatSync = original; modules.syncBuiltinESMExports(); };
    fs.lstatSync = (target: unknown, ...args: unknown[]) => {
      if (String(target) === dir) throw Object.assign(new Error('Fixture app directory unavailable'), { code: 'EIO' });
      return original(target, ...args);
    };
    modules.syncBuiltinESMExports();
  }, faultyDir);
  try {
    expect(await orkas.invoke('savedApps.list', { localOnly: true })).toMatchObject({
      apps: [{ id: healthy.id }], unavailableAppIds: [unavailable.id],
    });
    await openSidebarEntry(page, '#apps-btn');
    await page.evaluate(() => (window as any).setLang('en'));
    await expect(healthyCard).toBeVisible();
    await expect(restoredCard).toHaveCount(0);
    await expect(warning).toHaveText('Some apps could not be loaded.');
    await expect(page.locator('#apps-empty')).toBeHidden();
    await page.screenshot({ path: info.outputPath('apps-partial-en.png') });
    await page.setViewportSize({ width: 760, height: 560 });
    await page.evaluate(() => (window as any).setLang('zh'));
    await expect(warning).toHaveText('部分应用暂时无法加载。');
    await page.screenshot({ path: info.outputPath('apps-partial-zh.png') });
    await healthyCard.focus();
    const preview = await orkas.openPreview(() => healthyCard.press('Enter'));
    await expect(preview.frameLocator('.saved-app-viewer-frame').locator('h1')).toHaveText('Budget planner');
    await orkas.closePreview(preview);
  } finally {
    await orkas.electronApp!.evaluate(() => {
      (globalThis as any).__restoreAppDirectoryLookup(); delete (globalThis as any).__restoreAppDirectoryLookup;
    });
  }
  await page.evaluate(() => (window as any).loadSavedApps(true));
  await expect(restoredCard).toBeVisible();
  await expect(warning).toBeHidden();
  expect(readFileSync(path.join(faultyDir, 'index.html'), 'utf8')).toContain('Travel planner');
});

test('root-level Save as app explains the separate-folder requirement and saves only the recovered bundle', async ({ orkas }, testInfo) => {
  const page=orkas.page!;
  const source=orkas.createWorkspaceFile('小工具.html','<!doctype html><html lang="zh"><meta charset="utf-8"><title>小工具</title><body><h1>小工具</h1><p>一个待保存的应用</p></body></html>');
  const privateFile=orkas.createWorkspaceFile('客户名单.csv','private fixture');
  expect(await orkas.invoke('savedApps.inspectBundleFromPath',{path:source})).toMatchObject({canSave:false,reason:'app_bundle_root'});
  expect(await orkas.invoke('savedApps.saveFromPath',{path:source})).toMatchObject({ok:false,error:'app_bundle_root'});
  const preview=await orkas.openPreview(()=>page.evaluate(file=>(window as any).openChatFileViewer(file,'小工具.html'),source));
  for(const [language,width,height] of [['zh',1080,720],['en',560,600]] as const){
    await preview.evaluate(language=>(window as any).setLang(language),language);
    await preview.setViewportSize({width,height});
    await preview.locator('.chat-file-viewer-save-app').click();
    const dialog=preview.getByRole('alertdialog');
    await expect(dialog).toContainText(language==='zh'?'独立文件夹':'separate folder');
    await expect(dialog).toContainText(language==='zh'?'再保存为应用':'save as an app again');
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await preview.screenshot({path:testInfo.outputPath(`root-save-${language}.png`)});
    await dialog.getByRole('button').click();
    await expect(dialog).toHaveCount(0);
  }
  expect((await orkas.invoke<any>('savedApps.list')).apps).toHaveLength(0);
  expect(readFileSync(privateFile,'utf8')).toBe('private fixture');
  await orkas.closePreview(preview);
  const entry=orkas.createWorkspaceFile('tool/index.html',readFileSync(source,'utf8'));
  const saved=await orkas.invoke<any>('savedApps.saveFromPath',{path:entry});expect(saved.ok).toBe(true);
  expect(saved.fileCount).toBe(1);
  const folder=path.join(orkas.workspaceRoot,'account-e2e/cloud/saved_apps',saved.id);
  expect(readdirSync(folder).sort()).toEqual(['__orkas-meta.json','index.html']);
  await openSidebarEntry(page,'#apps-btn');
  await expect(page.locator(`.app-card[data-app-id="${saved.id}"]`)).toBeVisible();
  expect(orkas.modelRequests).toHaveLength(0);
});

test('operates app actions by keyboard and restores focus after cancelling rename', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const entry = orkas.createWorkspaceFile('keyboard-app/index.html', '<h1>Keyboard app</h1>');
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry, title: 'Keyboard app' });
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
  const more = card.locator('[data-app-more]');
  await card.focus();
  await page.keyboard.press('Tab');
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  const menu = page.locator('.app-row-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveText(['Rename', 'Edit', 'Publish', 'Delete']);
  await menu.screenshot({ path: testInfo.outputPath('local-menu-order.png') });
  await expect(menu.locator('.app-row-menu-item').first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem', { name: 'Delete', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('menuitem', { name: 'Publish', exact: true })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(menu.getByRole('menuitem', { name: 'Rename', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.locator('.ui-dialog-overlay:visible');
  await expect(dialog.locator('input')).toHaveValue('Keyboard app');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  expect((await orkas.invoke<any>('savedApps.list')).apps).toEqual([expect.objectContaining({ id: saved.id, title: 'Keyboard app' })]);
  expect((await orkas.invoke<any>('conversations.list')).conversations).toHaveLength(0);
  expect(orkas.electronApp!.windows()).toHaveLength(1);
});

test('retains the focused app through refresh and dismisses a removed app menu', async ({ orkas }) => {
  const page = orkas.page!;
  const entry = orkas.createWorkspaceFile('refresh-app/index.html', '<h1>Refresh app</h1>');
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry, title: 'Refresh app' });
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
  const more = card.locator('[data-app-more]');
  await card.focus();
  await page.keyboard.press('Tab');
  await expect(more).toBeFocused();
  await page.evaluate(() => (window as any).loadSavedApps(true));
  await expect(more).toBeFocused();
  await more.click();
  await expect(page.locator('.app-row-menu')).toBeVisible();
  await page.keyboard.press('End');
  await page.evaluate(() => (window as any).loadSavedApps(true));
  await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toBeFocused();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await orkas.invoke('savedApps.delete', { appId: saved.id });
  await page.evaluate(() => (window as any).loadSavedApps(true));
  await expect(card).toHaveCount(0);
  await expect(page.locator('.app-row-menu')).toBeHidden();
  await expect(page.locator('[data-app-source="custom"]')).toHaveCount(0);
  await expect(page.locator('[data-app-source="builtin"]')).toBeVisible();
  await expect(page.locator('#apps-create-btn')).toBeFocused();
});

function expectAppCreationContext(request: Record<string, unknown>) {
  const messages = request.messages as Array<{ role: string; content: unknown }>;
  const userContext = JSON.stringify(messages.filter(message => message.role === 'user'));
  const tools = request.tools as Array<{ function: { name: string; parameters: Record<string, unknown> } }>;
  const artifacts = tools.filter(tool => tool.function.name === 'create_artifact');
  expect(artifacts).toHaveLength(1);
  expect(artifacts[0].function.parameters).toMatchObject({
    type: 'object', required: expect.arrayContaining(['files']), properties: { files: { type: 'array' } },
  });
  expect(userContext).toContain('## App creation');
  expect(userContext).toContain('workspace.artifact with tool_load');
  expect(userContext).toContain('call create_artifact');
  expect(JSON.stringify(messages.filter(message => message.role === 'system'))).not.toContain('## App creation');
}

test.describe('My Apps', () => {
  test('keeps a cancelled creation draft only for the current application session', async ({ orkas }, testInfo) => {
    let page = orkas.page!;
    await openSidebarEntry(page, '#apps-btn');
    await page.locator('#apps-create-btn').click();
    const panel = page.locator('.apps-create-panel');
    const draft = '家庭菜单与购物清单\nKeep this idea <b>as text</b>';
    await panel.locator('textarea').fill(draft);
    for (const dismissal of ['cancel', 'escape', 'backdrop']) {
      if (dismissal === 'cancel') await panel.locator('[data-create-cancel]').click();
      else if (dismissal === 'escape') await page.keyboard.press('Escape');
      else await page.locator('.apps-create-overlay').click({ position: { x: 5, y: 5 } });
      await expect(panel).toHaveCount(0);
      await expect(page.locator('#apps-create-btn')).toBeFocused();
      await page.locator('#apps-create-btn').click();
      await expect(panel.locator('textarea')).toHaveValue(draft);
      await expect(panel.locator('[data-app-type]')).toHaveCount(0);
      await expect(panel.locator('[data-create-submit]')).toBeEnabled();
    }
    await panel.screenshot({ path: testInfo.outputPath('retained-create-draft.png') });
    await panel.locator('[data-create-cancel]').click();
    expect(orkas.modelRequests).toHaveLength(0);
    page = await orkas.relaunch();
    await openSidebarEntry(page, '#apps-btn');
    await page.locator('#apps-create-btn').click();
    await expect(page.locator('.apps-create-panel textarea')).toHaveValue('');
    await expect(page.locator('[data-create-submit]')).toBeDisabled();
  });

  test('shows local and legacy web apps in one creation flow across languages and widths', async ({ orkas }, testInfo) => {
    const page = orkas.page!;
    const entry = orkas.createWorkspaceFile('unified/index.html', '<h1>Inventory</h1>');
    await orkas.invoke('savedApps.saveFromPath', { path: entry, title: 'Inventory' });
    const creation = await orkas.invoke<any>('conversations.create', { title: 'Legacy web', assistance: { kind: 'app_creation', appType: 'web' } });
    const web = orkas.createWorkspaceFile('legacy-web/index.html', '<h1>Notes</h1>');
    await orkas.invoke('savedApps.saveFromPath', { path: web, title: 'Notes', cid: creation.conversation.conversation_id });
    await openSidebarEntry(page, '#apps-btn');
    await expect(page.locator('[data-app-source="custom"] .app-card')).toHaveCount(2);
    await expect(page.locator('[data-app-filter]')).toHaveCount(0);
    await expect(page.locator('.app-card-description')).toHaveCount(0);
    for (const language of ['en', 'zh', 'de', 'ar']) {
      await page.evaluate(language => (window as any).setLang(language), language);
      for (const width of [1133, 560]) {
        await page.setViewportSize({width, height:720});
        await expect(page.locator('#apps-publication-quota')).toHaveCount(0);
        expect(await page.locator('#panel-apps').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.locator('#panel-apps').screenshot({path:testInfo.outputPath(`unified-${language}-${width}.png`)});
      }
    }
    await page.locator('#apps-create-btn').click();
    const panel = page.locator('.apps-create-panel');
    await expect(panel.locator('[data-app-type]')).toHaveCount(0);
    await panel.locator('textarea').fill('Keep this draft');
    await page.evaluate(() => (window as any).setLang('zh'));
    await expect(panel.locator('textarea')).toHaveValue('Keep this draft');
    await panel.screenshot({path:testInfo.outputPath('unified-create.png')});
    await panel.locator('[data-create-cancel]').click();
    await page.locator('#apps-create-btn').click();
    await expect(panel.locator('textarea')).toHaveValue('Keep this draft');
    await panel.locator('[data-create-cancel]').click();
    expect(orkas.modelRequests).toHaveLength(0);
  });

  for (const existingTaskCount of [0, 2]) {
    test(`creates a separate task once with ${existingTaskCount} existing tasks`, async ({ modelOrkas: orkas }) => {
      const page = orkas.page!;
      orkas.setModelTextReplies(['APP_CREATE_ACK']);
      // Existing history must remain usable when a new app task is inserted
      // and sorted, before the first model request is sent.
      for (let i = 0; i < existingTaskCount; i += 1) {
        await orkas.invoke('conversations.create', { title: `Existing task ${i + 1}` });
      }
      await page.evaluate(() => (window as any).loadConversations());
      await expect(page.locator('#conversation-list .conv-item')).toHaveCount(existingTaskCount);
      await page.locator('.chat-rich-editor[data-rich-input-id="new-chat-input"]').fill('Unrelated home draft');
      await openSidebarEntry(page, '#apps-btn');

      const opener = page.locator('#apps-create-btn');
      await opener.click();
      const panel = page.getByRole('dialog', { name: 'Create app', exact: true });
      const idea = panel.getByRole('textbox', { name: 'Describe your idea' });
      const submit = panel.getByRole('button', { name: 'Create', exact: true });
      const cancel = panel.getByRole('button', { name: 'Cancel', exact: true });
      await expect(panel.locator('[data-app-template]')).toHaveCount(4);
      await expect(panel).not.toContainText('Next:');
      await expect(idea).toBeFocused();
      await idea.fill('   ');
      await expect(submit).toBeDisabled();
      await page.keyboard.press('Shift+Tab');
      await expect(cancel).toBeFocused();
      await idea.focus();
      await idea.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
      await expect(panel).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);
      await expect(opener).toBeFocused();
      await opener.click();
      for (const [id, topic] of [
        ['products', /product inventory/i], ['converter', /unit converter/i],
        ['flashcards', /vocabulary flashcard/i], ['game', /snake game/i],
      ] as const) {
        await panel.locator(`[data-app-template="${id}"]`).click();
        await expect(idea).toHaveValue(topic);
        await expect(idea).toBeFocused();
      }
      expect(orkas.modelRequests).toHaveLength(0);
      await cancel.click();
      await expect(opener).toBeFocused();
      await opener.click();
      await expect(panel.locator('[data-app-type]')).toHaveCount(0);
      await expect(idea).toHaveValue(/snake game/i);
      await idea.fill('Create an app to plan family meals');
      await idea.press('Enter');
      await idea.pressSequentially('Include a shopping list');
      const prompt = await idea.inputValue();
      expect(prompt).toContain('\n');
      // Two synchronous clicks cover a fast repeat before IPC returns.
      await submit.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
      await expect(panel).toHaveCount(0);
      await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
      await expect(page.locator('#chat-header .chat-app-type-tag')).toHaveCount(0);
      await expect(page.locator('#chat-history .chat-message.user')).toHaveCount(1);
      await expect(page.locator('#chat-history .chat-message.user')).toContainText(prompt);
      await expect(page.locator('#chat-history .chat-message.assistant .chat-bubble > :is(.markdown-body, [data-role="final"])', { hasText: 'APP_CREATE_ACK' })).toBeVisible({ timeout: 20_000 });
      expect(orkas.modelRequests).toHaveLength(1);
      expectAppCreationContext(orkas.modelRequests[0]);
      await expect(page.locator('#chat-history .chat-message.user')).not.toContainText('## App creation');
      const listed = await orkas.invoke<{ conversations: unknown[] }>('conversations.list');
      expect(listed.conversations).toHaveLength(existingTaskCount + 1);
      expect(listed.conversations.filter((conversation: any) => conversation.assistance?.kind === 'app_creation')).toHaveLength(1);
      expect((listed.conversations.find((conversation:any)=>conversation.assistance?.kind==='app_creation') as any).assistance.appType).toBe('local');
      await expect(page.locator('#conversation-list .conv-item')).toHaveCount(existingTaskCount + 1);
      await expect(page.locator('#conversation-list .conv-item').first()).toHaveClass(/\bactive\b/);
      for (let i = 0; i < existingTaskCount; i += 1) {
        await expect(page.locator('#conversation-list')).toContainText(`Existing task ${i + 1}`);
      }
      expect(JSON.stringify(orkas.modelRequests)).not.toContain('Unrelated home draft');
      await page.locator('#new-chat-btn').click();
      await expectComposerText(page.locator('#new-chat-input'), 'Unrelated home draft');
      const created = listed.conversations.find((conversation: any) => (
        conversation.assistance?.kind === 'app_creation'
      )) as { conversation_id: string };
      await reopenCompletedConversation(page, created.conversation_id);
      await expect(page.locator(
        '#chat-history .chat-message.assistant .chat-bubble > :is(.markdown-body, [data-role="final"])',
        { hasText: 'APP_CREATE_ACK' },
      )).toHaveCount(1);
      expect(orkas.modelRequests).toHaveLength(1);
    });
  }

  test('keeps the description in the new task when sending is rejected and supports retry', async ({ modelOrkas: orkas }) => {
    const page = orkas.page!;
    orkas.setModelTextReplies(['APP_RETRY_ACK']);
    await openSidebarEntry(page, '#apps-btn');
    await page.locator('#apps-create-btn').click();
    const panel = page.locator('.apps-create-panel');
    await panel.locator('[data-app-template="products"]').click();
    const description = await panel.locator('textarea').inputValue();
    await page.evaluate(() => {
      const w = window as any;
      w.__createRecoveryNotifications = [];
      window.addEventListener('error', event => {
        w.__createRecoveryNotifications.push({ message: event.message, hasException: event.error != null });
      });
      const fetch = w.apiFetch;
      w.apiFetch = (...args: any[]) => {
        if (String(args[0]).endsWith('/send/stream')) {
          w.apiFetch = fetch;
          // A transport failure can leave admission unconfirmed. Exercise the
          // explicit rejection emitted by the native send entry before it queues work.
          const event = { type: 'error', admission_rejected: true, text: 'Send was rejected' };
          return Promise.resolve(new Response(`data: ${JSON.stringify(event)}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          }));
        }
        return fetch(...args);
      };
    });
    await panel.locator('[data-create-submit]').click();
    const alert = page.locator('.ui-dialog-overlay:visible').last();
    await expect(alert).toContainText('Could not start app creation');
    await alert.locator('[data-act="ok"]').click();
    await expectComposerText(page.locator('#chat-input'), description);
    expect(orkas.modelRequests).toHaveLength(0);
    expect((await orkas.invoke<{ conversations: unknown[] }>('conversations.list')).conversations).toHaveLength(1);
    await page.locator('#chat-send-btn').click();
    await expect(page.locator('#chat-history .chat-message.assistant .chat-bubble > :is(.markdown-body, [data-role="final"])', { hasText: 'APP_RETRY_ACK' })).toBeVisible({ timeout: 20_000 });
    expect((await orkas.invoke<{ conversations: unknown[] }>('conversations.list')).conversations).toHaveLength(1);
    expect(orkas.modelRequests).toHaveLength(1);
    expectAppCreationContext(orkas.modelRequests[0]);
    await expect(page.locator('#chat-history .chat-message.user')).not.toContainText('## App creation');
    // Composer resize delivery notices also occur in the pre-existing edit
    // flow. Keep them visible, reject exceptions, and verify recovery above.
    for (const notification of await page.evaluate(() => (window as any).__createRecoveryNotifications)) {
      expect(notification).toEqual({ message: 'ResizeObserver loop completed with undelivered notifications.', hasException: false });
    }
  });

  test('keeps cards and the idea draft usable across sizes and languages', async ({ modelOrkas: orkas }, testInfo) => {
    const page = orkas.page!;
    const entry = orkas.createWorkspaceFile('app-gallery/index.html', '<!doctype html><h1>My app</h1>');
    for (const title of ['Orkas · SDK 能力体验馆', '像素贪吃蛇', '霓虹贪吃蛇', '指挥官 · 智能体详情', '计算器应用', 'ROI 计算器', '长标题应用 <img src=x onerror=alert(1)> '.repeat(5)]) {
      await orkas.invoke('savedApps.saveFromPath', { path: entry, title, mode: 'new' });
    }
    await openSidebarEntry(page, '#apps-btn');
    await expect(page.locator('[data-app-source="custom"] .app-card')).toHaveCount(7);
    await expect(page.locator('.app-card img')).toHaveCount(0);
    const scrollArea = page.locator('#panel-apps .agents-grid-scroll');
    expect(await scrollArea.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.evaluate(() => (window as any).setLang('zh'));
    await page.locator('#panel-apps').screenshot({ path: testInfo.outputPath('apps-grid.png') });
    await page.locator('#apps-create-btn').click();
    const panel = page.locator('.apps-create-panel');
    const idea = panel.locator('textarea');
    await expect(panel.getByRole('heading', { name: '创建应用', exact: true })).toBeVisible();
    await panel.screenshot({ path: testInfo.outputPath('apps-create.png') });
    const draft = '家庭菜单 <img src=x onerror=alert(1)> & shopping list';
    await idea.fill(draft);
    await expect(panel.getByRole('button', { name: '取消', exact: true })).toBeVisible();
    for (const [lang, title, topic, cancelLabel] of [
      ['en', 'Create app', 'Unit converter', 'Cancel'],
      ['ja', 'アプリを作成', '単位換算', 'キャンセル'],
      ['pt', 'Criar aplicativo', 'Conversor de unidades', 'Cancelar'],
    ]) {
      await page.evaluate((language) => (window as any).setLang(language), lang);
      await expect(panel.getByRole('heading', { name: title, exact: true })).toBeVisible();
      await expect(panel).toContainText(topic);
      await expect(panel.getByRole('button', { name: cancelLabel, exact: true })).toBeVisible();
      await expect(panel).not.toContainText('apps.template_');
      await expect(idea).toHaveValue(draft);
      await expect(panel.locator('img')).toHaveCount(0);
    }
    await page.setViewportSize({ width: 560, height: 720 });
    await expect(panel.locator('[data-app-template="game"]')).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await panel.screenshot({ path: testInfo.outputPath('apps-create-narrow.png') });
    await panel.locator('[data-app-template="converter"]').click();
    await expect(idea).toHaveValue(/Crie um conversor de unidades/);
    await panel.locator('[data-create-cancel]').click();
    await expect(panel).toHaveCount(0);
    expect(orkas.modelRequests.length).toBe(0);
    await openSidebarEntry(page, '#apps-btn');
    const grid = page.locator('#apps-grid');
    expect(await grid.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await scrollArea.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.locator('#apps-create-btn').click();
    await page.locator('.apps-create-overlay').click({ position: { x: 2, y: 2 } });
    await expect(panel).toHaveCount(0);
    await expect(page.locator('#apps-create-btn')).toBeFocused();
  });

  test('opens safely, renames, prepares an edit, persists, and deletes a saved app', async ({ orkas }) => {
    if (!orkas.page) throw new Error('Orkas renderer is unavailable');
    const page = orkas.page;
    const indexPath = orkas.createWorkspaceFile(
      'e2e-app/index.html',
      '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1 id="app-title">E2E App Running</h1></body></html>',
    );
    orkas.createWorkspaceFile('e2e-app/style.css', 'body { color: rgb(12, 34, 56); }');
    const saved = await orkas.invoke<{ ok: boolean; id: string; title: string }>('savedApps.saveFromPath', {
      path: indexPath,
      title: 'E2E Saved App',
    });
    expect(saved.ok).toBe(true);

    await openSidebarEntry(page, '#apps-btn');
    await expect(page.locator('#panel-apps')).toHaveClass(/\bactive\b/);
    let card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
    await expect(card).toContainText('E2E Saved App');
    await expect(page.locator('#apps-page-header-count')).toHaveText('3');

    const opened = orkas.electronApp!.waitForEvent('window');
    await card.click();
    const preview = await opened;
    await preview.waitForLoadState('domcontentloaded');
    const viewer = preview.locator('.saved-app-viewer');
    await expect(viewer).toHaveClass(/\bis-open\b/);
    await expect(viewer.locator('.saved-app-viewer-title')).toHaveText('E2E Saved App');
    const appFrame = viewer.locator('.saved-app-viewer-frame');
    await expect(appFrame).toHaveAttribute(
      'sandbox',
      'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-modals',
    );
    await expect(appFrame.contentFrame().locator('#app-title')).toHaveText('E2E App Running');
    expect(await appFrame.contentFrame().locator('body').evaluate(() => typeof (window as any).orkas)).toBe('undefined');
    await page.locator('#new-chat-btn').click();
    await expect(appFrame.contentFrame().locator('#app-title')).toHaveText('E2E App Running');
    await openSidebarEntry(page, '#apps-btn');
    await card.click();
    expect(orkas.electronApp!.windows().filter(p => p.url().endsWith('/preview.html'))).toHaveLength(1);
    await orkas.closePreview(preview);
    await expect.poll(() => preview.isClosed()).toBe(true);

    await card.hover();
    await card.locator('[data-app-more]').click();
    await page.locator('.app-row-menu-item[data-action="rename"]').click();
    const prompt = page.locator('.ui-dialog-overlay:visible');
    await prompt.locator('.ui-dialog-input').fill('E2E Renamed App');
    await prompt.locator('[data-act="ok"]').click();
    card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
    await expect(card).toContainText('E2E Renamed App');

    await card.hover();
    await card.locator('[data-app-more]').click();
    // The pre-change edit flow also emits Chromium's delivery-limit notice
    // during composer layout. Distinguish that notification from an exception
    // and verify the editable composer and source attachment still recover.
    await page.evaluate(() => {
      (window as any).__savedAppEditNotifications = [];
      window.addEventListener('error', event => {
        (window as any).__savedAppEditNotifications.push({ message: event.message, hasException: event.error != null });
      });
    });
    await page.locator('.app-row-menu-item[data-action="edit"]').click();
    await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
    await expect(page.locator('#chat-header .chat-app-type-tag')).toHaveCount(0);
    await expectComposerText(page.locator('#chat-input'), '');
    await expect(page.locator('#chat-input')).toHaveAttribute('placeholder', 'Describe what to change...');
    await expect(page.locator('#chat-attachments')).toContainText('app-source.md');
    const editComposer = page.locator('.chat-rich-editor[data-rich-input-id="chat-input"]');
    await expect(editComposer).toBeFocused();
    await editComposer.fill('Change the app background to blue');
    await expectComposerText(page.locator('#chat-input'), 'Change the app background to blue');
    const notifications = await page.evaluate(() => (window as any).__savedAppEditNotifications);
    for (const notification of notifications) {
      expect(notification).toEqual({
        message: 'ResizeObserver loop completed with undelivered notifications.',
        hasException: false,
      });
    }

    const relaunchedPage = await orkas.relaunch();
    await openSidebarEntry(relaunchedPage, '#apps-btn');
    card = relaunchedPage.locator(`.app-card[data-app-id="${saved.id}"]`);
    await expect(card).toContainText('E2E Renamed App');
    await card.hover();
    await card.locator('[data-app-more]').click();
    await relaunchedPage.locator('.app-row-menu-item[data-action="delete"]').click();
    await expect(relaunchedPage.locator('.ui-dialog-overlay:visible .ui-dialog-danger')).toBeVisible();
    await relaunchedPage.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
    await expect(card).toHaveCount(0);
    await expect(relaunchedPage.locator('[data-app-source="custom"]')).toHaveCount(0);
    await expect(relaunchedPage.locator('[data-app-source="builtin"]')).toBeVisible();
    await expect(relaunchedPage.locator('#apps-page-header-count')).toHaveText('2');
  });
});


test('shows unified application artifacts across languages and reopening', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const created = await orkas.invoke<any>('conversations.create', { title: 'Application outputs' });
  const cid = created.conversation.conversation_id;
  const artifacts = [];
  for (const appType of ['local', 'web']) {
    const result = await orkas.electronApp!.evaluate(async (_electron, args) =>
      (process as any).mainModule.require(args.module).createArtifact('account-e2e', args.cid, 'commander', {
        appType: args.appType, title: args.title,
        files: [{ path: 'index.html', content: '<!doctype html><h1>Application ready</h1>' }],
      }), { module: path.resolve(__dirname, '../../src/main/features/chat_artifacts.ts'), cid, appType, title: `${appType} application `.repeat(8) });
    expect(result.ok).toBe(true);
    artifacts.push({ id: result.artifactId, title: result.title, agent_id: 'commander' });
  }
  appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
    id: 'm_app_outputs', ts: new Date().toISOString(), from: 'commander', to: ['user'],
    text: 'Applications ready.', artifacts,
  }) + '\n');
  const reopen = async () => {
    await page.evaluate(async id => {
      await (window as any).loadConversations();
      (window as any).setView('new-chat');
      (window as any).setView('conversation', id);
    }, cid);
  };
  await reopen();
  const cards = page.locator('#chat-history .chat-bubble .chat-artifact-card');
  const tags = cards.locator('.chat-app-type-tag');
  await expect(cards).toHaveCount(2);
  await expect(cards.locator('.chat-app-type-tag:visible')).toHaveCount(0);
  await expect(page.locator('#chat-header .chat-app-type-tag')).toHaveCount(0);
  await page.evaluate(() => (window as any).setLang('zh'));
  await expect(cards.locator('.chat-app-type-tag:visible')).toHaveCount(0);
  for (const width of [1133, 560]) {
    await page.setViewportSize({ width, height: 720 });
    for (const card of await cards.all()) {
      expect(await card.evaluate(el => {
        const title = el.querySelector('.chat-artifact-title')!.getBoundingClientRect();
        const menu = el.querySelector('.chat-artifact-more')!.getBoundingClientRect();
        const bounds = el.getBoundingClientRect();
        const bubble = el.closest('.chat-bubble')!.getBoundingClientRect();
        return title.right <= menu.left && el.scrollWidth <= el.clientWidth
          && bounds.left >= bubble.left && bounds.right <= bubble.right;
      })).toBe(true);
    }
    for (let index = 0; index < await cards.count(); index++) {
      const header = cards.nth(index).locator('.chat-artifact-header');
      await header.scrollIntoViewIfNeeded();
      await header.screenshot({ path: testInfo.outputPath(`artifact-tag-${width}-${index}.png`) });
    }
  }
  await page.evaluate(() => (window as any).setLang('en'));
  await reopen();
  await expect(cards.locator('.chat-app-type-tag:visible')).toHaveCount(0);
  await expect(cards.locator('iframe')).toHaveCount(2);
});


test('keeps legacy untyped artifacts usable without type labels', async ({ orkas }) => {
  const page = orkas.page!;
  const tags: string[] = [];
  for (const assistance of [{ kind: 'app_creation', appType: 'web' }, undefined]) {
    const created = await orkas.invoke<any>('conversations.create', { title: 'Untyped output', ...(assistance ? { assistance } : {}) });
    const cid = created.conversation.conversation_id;
    const result = await orkas.electronApp!.evaluate(async (_electron, args) =>
      (process as any).mainModule.require(args.module).createArtifact('account-e2e', args.cid, 'commander', {
        title: 'Untyped app', files: [{ path: 'index.html', content: '<!doctype html><h1>Untyped</h1>' }],
      }), { module: path.resolve(__dirname, '../../src/main/features/chat_artifacts.ts'), cid });
    expect(result.ok).toBe(true);
    // Legacy/synced metadata without a type must not default to local in a web task.
    writeFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chat_artifacts', cid, result.artifactId, '__orkas-meta.json'), JSON.stringify({ title: 'Untyped app' }));
    appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
      id: 'm_untyped', ts: new Date().toISOString(), from: 'commander', to: ['user'],
      text: 'Application ready.', artifacts: [{ id: result.artifactId, title: result.title, agent_id: 'commander' }],
    }) + '\n');
    await page.evaluate(async id => {
      await (window as any).loadConversations();
      (window as any).setView('new-chat');
      (window as any).setView('conversation', id);
    }, cid);
    await page.evaluate(() => (window as any).setLang('en'));
    const tag = page.locator('#chat-history .chat-artifact-card .chat-app-type-tag');
    await expect(tag).toBeHidden();
    await expect(page.locator('#chat-history .chat-artifact-card iframe')).toHaveCount(1);
  }
});

test('uses unified app icons for local and legacy web apps', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const local = orkas.createWorkspaceFile('icon-local/index.html', '<h1>Local</h1>');
  await orkas.invoke('savedApps.saveFromPath', { path: local, title: 'Local example' });
  const creation = await orkas.invoke<any>('conversations.create', { title: 'Cloud example', assistance: { kind: 'app_creation', appType: 'web' } });
  const cloud = orkas.createWorkspaceFile('icon-cloud/index.html', '<h1>Cloud</h1>');
  await orkas.invoke('savedApps.saveFromPath', { path: cloud, title: 'Cloud example', cid: creation.conversation.conversation_id });
  await openSidebarEntry(page, '#apps-btn');
  await expect(page.locator('[data-app-source="custom"] .app-card')).toHaveCount(2);
  await expect(page.locator('[data-app-source="custom"] .app-card-icon svg.is-layout-grid')).toHaveCount(2);
  await expect(page.locator('.app-card-published')).toHaveCount(0);
  await page.locator('#apps-grid').screenshot({ path: testInfo.outputPath('cloud-icons.png') });
});

/** Mono 8-bit PCM WAV whose sample bytes vary, so a shifted or truncated byte
 *  range is distinguishable from the requested slice. */
function wavFixture(seconds: number, rate = 8000): Buffer {
  const samples = Math.round(seconds * rate);
  const wav = Buffer.alloc(44 + samples);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(samples, 40);
  for (let i = 0; i < samples; i++) wav[44 + i] = 96 + ((i * 7) % 61);
  return wav;
}

test('opens a non-index saved entry with its stylesheet, font and seekable audio', async ({ orkas }) => {
  const page = orkas.page!;
  const font = readFileSync(path.resolve(__dirname, '../../src/renderer/vendor/mathjax/output/chtml/fonts/woff-v2/MathJax_Size3-Regular.woff'));
  const audio = wavFixture(0.5);
  const entry = orkas.createWorkspaceFile('cli-game/game.html', '<!doctype html><html><head><link rel="stylesheet" href="game.css"></head>'
    + '<body><h1 id="game-title">Jump game</h1><audio id="jump" src="jump.wav" preload="auto"></audio></body></html>');
  // A sibling page sorts before the entry: opening it instead is a wrong-entry regression.
  orkas.createWorkspaceFile('cli-game/about.html', '<!doctype html><h1 id="game-title">About page</h1>');
  orkas.createWorkspaceFile('cli-game/game.css', '@font-face { font-family: "E2E Game Font"; src: url("game-font.woff") format("woff"); }\n'
    + 'body { color: rgb(12, 34, 56); }\nh1 { font-family: "E2E Game Font", monospace; }');
  orkas.createWorkspaceFile('cli-game/game-font.woff', font);
  orkas.createWorkspaceFile('cli-game/jump.wav', audio);
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry, title: 'Jump game' });
  expect(saved).toMatchObject({ ok: true, entry: 'game.html' });

  await openSidebarEntry(page, '#apps-btn');
  const preview = await orkas.openPreview(() => page.locator(`.app-card[data-app-id="${saved.id}"]`).click());
  const viewer = preview.locator('.saved-app-viewer');
  await expect(viewer.locator('.saved-app-viewer-title')).toHaveText('Jump game');
  const appFrame = viewer.locator('.saved-app-viewer-frame').contentFrame();
  await expect(appFrame.locator('#game-title')).toHaveText('Jump game');
  const body = appFrame.locator('body');
  expect(await body.evaluate(() => new URL(location.href).pathname.split('/').at(-1))).toBe('game.html');
  await expect(body).toHaveCSS('color', 'rgb(12, 34, 56)');
  const fonts = await body.evaluate(async () => {
    await document.fonts.load('16px "E2E Game Font"').catch(() => []);
    await document.fonts.ready;
    return [...document.fonts].filter(face => face.family.replace(/"/g, '') === 'E2E Game Font').map(face => face.status);
  });
  expect(fonts).toEqual(['loaded']);
  const start = 100, end = 163;
  const ranged = await body.evaluate(async (_body, { start, end }) => {
    const response = await fetch('jump.wav', { headers: { Range: `bytes=${start}-${end}` } });
    return { status: response.status, contentRange: response.headers.get('Content-Range'), bytes: [...new Uint8Array(await response.arrayBuffer())] };
  }, { start, end });
  expect(ranged.status).toBe(206);
  expect(ranged.contentRange).toBe(`bytes ${start}-${end}/${audio.length}`);
  expect(Buffer.from(ranged.bytes).equals(audio.subarray(start, end + 1))).toBe(true);
  const duration = await body.evaluate(() => new Promise<number>((resolve, reject) => {
    const element = document.getElementById('jump') as HTMLAudioElement;
    if (element.readyState >= 1) { resolve(element.duration); return; }
    element.addEventListener('loadedmetadata', () => resolve(element.duration), { once: true });
    element.addEventListener('error', () => reject(new Error('audio failed to load')), { once: true });
  }));
  expect(duration).toBeCloseTo(0.5, 2);
  await orkas.closePreview(preview);
});

test('Enter and Space each open one preview and the icon tone survives rename', async ({ orkas }) => {
  const page = orkas.page!;
  const entry = orkas.createWorkspaceFile('key-open/index.html', '<h1 id="key-title">Key open</h1>');
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry, title: 'Key open' });
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
  const toneBefore = await card.locator('.app-card-icon').getAttribute('class');
  const previews = () => orkas.electronApp!.windows().filter(surface => surface.url().endsWith('/preview.html'));
  for (const [index, key] of (['Enter', ' '] as const).entries()) {
    await card.focus();
    const preview = await orkas.openPreview(() => page.keyboard.press(key === ' ' ? 'Space' : key));
    await expect(preview.locator('.saved-app-viewer-frame').contentFrame().locator('#key-title')).toHaveText('Key open');
    expect(previews()).toHaveLength(1);
    await orkas.closePreview(preview);
  }

  await card.hover();
  await card.locator('[data-app-more]').click();
  await page.locator('.app-row-menu-item[data-action="rename"]').click();
  const prompt = page.locator('.ui-dialog-overlay:visible');
  await prompt.locator('.ui-dialog-input').fill('Renamed key app');
  await prompt.locator('[data-act="ok"]').click();
  await expect(card.locator('.app-card-name')).toHaveText('Renamed key app');
  await expect(card.locator('.app-card-icon')).toHaveAttribute('class', toneBefore!);
  await page.evaluate(() => (window as any).loadSavedApps(true));
  await expect(card.locator('.app-card-name')).toHaveText('Renamed key app');
  await expect(card.locator('.app-card-icon')).toHaveAttribute('class', toneBefore!);
  expect((await orkas.invoke<any>('savedApps.list')).apps).toEqual([expect.objectContaining({ id: saved.id, title: 'Renamed key app' })]);
});

test('invalid manifests show actionable error toasts in all manual app saves', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const created = await orkas.invoke<any>('conversations.create', { title: 'Fix an application manifest' });
  const cid = created.conversation.conversation_id;
  const { root } = await orkas.invoke<{ root: string }>('conversations.files.list', { cid });
  const bundle = path.join(root, 'inventory');
  mkdirSync(bundle, { recursive: true });
  const html = '<!doctype html><title>Inventory</title><h1>Inventory</h1>';
  writeFileSync(path.join(bundle, 'inventory.html'), html);
  const manifest = path.join(bundle, 'orkas-app.json');
  writeFileSync(manifest, JSON.stringify({ sdkVersion: 1, capabilities: ['data'] }));

  const artifact = await orkas.electronApp!.evaluate(async (_electron, args) =>
    (process as any).mainModule.require(args.module).createArtifact('account-e2e', args.cid, 'commander', {
      title: 'Inventory draft', files: [{ path: 'index.html', content: args.html }],
    }), { module: path.resolve(__dirname, '../../src/main/features/chat_artifacts.ts'), cid, html });
  expect(artifact.ok).toBe(true);
  appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e/cloud/chats', `${cid}.jsonl`), JSON.stringify({
    id: 'm_invalid_manifest', ts: new Date().toISOString(), from: 'commander', to: ['user'],
    text: 'Inventory draft is ready to review.',
    artifacts: [{ id: artifact.artifactId, title: artifact.title, agent_id: 'commander' }],
  }) + '\n');
  await page.evaluate(async id => {
    const windowApi = window as any;
    await windowApi.setLang('en');
    await windowApi.loadConversations();
    await windowApi.setView('conversation', id);
  }, cid);

  const panel = page.locator('#conversation-info-panel');
  if (await panel.isHidden()) await page.locator('#conversation-info-toggle').click();
  await panel.locator('[data-info-tab="files"]').click();
  const folder = panel.locator('details.conversation-info-dir').filter({ hasText: 'inventory' });
  if (!await folder.evaluate(node => (node as HTMLDetailsElement).open)) await folder.locator('> summary').click();
  const row = folder.locator('.conversation-info-file').filter({ hasText: 'inventory.html' });
  const preview = await orkas.openPreview(() => row.click());
  const save = preview.locator('.chat-file-viewer-save-app');
  const previewToast = preview.locator('.ui-toast.is-error.is-visible[role="alert"]');
  for (const [language, width, height] of [['zh', 1080, 720], ['en', 560, 600]] as const) {
    await preview.evaluate(locale => (window as any).setLang(locale), language);
    await preview.setViewportSize({ width, height });
    const neighbor = preview.locator('.chat-file-viewer-add-library');
    const neighborBeforeSave = await neighbor.boundingBox();
    expect(neighborBeforeSave).not.toBeNull();
    await save.click();
    await expect(previewToast).toHaveCount(1);
    await expect(previewToast).toContainText(language === 'zh' ? '应用未保存' : 'App not saved');
    await expect(previewToast).toContainText('orkas-app.json');
    await expect(previewToast).toContainText('data');
    await expect(previewToast).toBeInViewport({ ratio: 1 });
    await expect(preview.getByRole('alertdialog')).toHaveCount(0);
    expect(await neighbor.boundingBox()).toEqual(neighborBeforeSave);
    await expect(preview.locator('.action-tooltip:popover-open')).toHaveCount(0);
    await preview.screenshot({ path: testInfo.outputPath(`app-save-error-${language}.png`) });
    await previewToast.click();
    await expect(previewToast).toHaveCount(0);
  }
  await orkas.closePreview(preview);

  const errorToast = page.locator('.ui-toast.is-error.is-visible[role="alert"]');
  await row.hover();
  await row.locator('[data-file-menu]').click();
  await page.locator('#conversation-info-file-menu [data-action="save-as-app"]').click();
  await expect(errorToast).toHaveCount(1);
  await expect(errorToast).toContainText('data');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await errorToast.click();
  await expect(errorToast).toHaveCount(0);

  const card = page.locator('#chat-history .chat-artifact-card');
  await expect(card).toHaveCount(1);
  // An existing artifact can predate validation at save time.
  writeFileSync(path.join(orkas.workspaceRoot, 'account-e2e/cloud/chat_artifacts', cid,
    artifact.artifactId, 'orkas-app.json'), JSON.stringify({ sdkVersion: 0, capabilities: [] }));
  await card.locator('.chat-artifact-more').click();
  await page.locator('.chat-artifact-menu [data-action="save"]').click();
  await expect(errorToast).toHaveCount(1);
  await expect(errorToast).toContainText('sdkVersion');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect((await orkas.invoke<any>('savedApps.list')).apps).toHaveLength(0);
  await errorToast.click();

  writeFileSync(manifest, JSON.stringify({ sdkVersion: 1, capabilities: [] }));
  await row.hover();
  await row.locator('[data-file-menu]').click();
  await page.locator('#conversation-info-file-menu [data-action="save-as-app"]').click();
  await expect(page.locator('.ui-toast.is-success')).toHaveCount(1);
  expect((await orkas.invoke<any>('savedApps.list')).apps).toHaveLength(1);
});

test('saving an artifact shows exactly one confirmation toast and no dialog', async ({ orkas }) => {
  const page = orkas.page!;
  const created = await orkas.invoke<any>('conversations.create', { title: 'Artifact save' });
  const cid = created.conversation.conversation_id;
  const result = await orkas.electronApp!.evaluate(async (_electron, args) =>
    (process as any).mainModule.require(args.module).createArtifact('account-e2e', args.cid, 'commander', {
      title: 'Saved artifact', files: [{ path: 'index.html', content: '<!doctype html><h1>Saved artifact</h1>' }],
    }), { module: path.resolve(__dirname, '../../src/main/features/chat_artifacts.ts'), cid });
  expect(result.ok).toBe(true);
  appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
    id: 'm_artifact_save', ts: new Date().toISOString(), from: 'commander', to: ['user'],
    text: 'Artifact ready.', artifacts: [{ id: result.artifactId, title: result.title, agent_id: 'commander' }],
  }) + '\n');
  await page.evaluate(async id => {
    await (window as any).loadConversations();
    (window as any).setView('conversation', id);
  }, cid);
  const artifact = page.locator('#chat-history .chat-artifact-card');
  await expect(artifact).toHaveCount(1);
  await page.evaluate(() => {
    const w = window as any;
    // Count distinct surfaces, including any that appear and leave between checks.
    const toasts = new Set<Element>(), dialogs = new Set<Element>();
    w.__saveSurfaces = () => ({ toasts: toasts.size, dialogs: dialogs.size });
    new MutationObserver(() => {
      for (const node of document.querySelectorAll('.ui-toast')) toasts.add(node);
      for (const node of document.querySelectorAll('.ui-dialog-overlay')) if ((node as HTMLElement).offsetParent !== null || getComputedStyle(node).display !== 'none') dialogs.add(node);
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  });
  await artifact.locator('.chat-artifact-more').click();
  await page.locator('.chat-artifact-menu [data-action="save"]').click();
  await expect(page.locator('.ui-toast.is-success')).toHaveCount(1);
  await expect.poll(async () => (await orkas.invoke<any>('savedApps.list')).apps.map((app: any) => app.title)).toEqual(['Saved artifact']);
  await openSidebarEntry(page, '#apps-btn');
  await expect(page.locator('.app-card').filter({ hasText: 'Saved artifact' })).toHaveCount(1);
  await expect(page.locator('.ui-dialog-overlay:visible')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__saveSurfaces())).toEqual({ toasts: 1, dialogs: 0 });
  const original=(await orkas.invoke<any>('savedApps.list')).apps[0].id;
  const preview=await orkas.openPreview(()=>page.evaluate(input=>(window as any).openChatArtifactViewer(input),{cid,artifactId:result.artifactId,title:result.title}));
  await expect(preview.locator('.chat-artifact-viewer-save')).toHaveAccessibleName('Update original app');
  await expect(preview.locator('.chat-artifact-viewer-save-new')).toBeVisible();
  await preview.locator('.chat-artifact-viewer-save-new').click();
  await expect.poll(async()=>(await orkas.invoke<any>('savedApps.list')).apps.length).toBe(2);
  const copy=(await orkas.invoke<any>('savedApps.list')).apps.find((app:any)=>app.id!==original).id;
  writeFileSync(path.join(orkas.workspaceRoot,'account-e2e/cloud/chat_artifacts',cid,result.artifactId,'index.html'),'<h1>Updated artifact copy</h1>');
  await expect(preview.locator('.chat-artifact-viewer-save')).toBeEnabled();
  await preview.locator('.chat-artifact-viewer-save').click();
  await expect(preview.locator('.chat-artifact-viewer-save')).toBeEnabled();
  expect((await orkas.invoke<any>('savedApps.list')).apps).toHaveLength(2);
  const root=path.join(orkas.workspaceRoot,'account-e2e/cloud/saved_apps');
  expect(readFileSync(path.join(root,original,'index.html'),'utf8')).toContain('Saved artifact');
  expect(readFileSync(path.join(root,copy,'index.html'),'utf8')).toContain('Updated artifact copy');
  await orkas.closePreview(preview);
});

// UI review captures (zh, default window unless named -390): saved time, local delete
// confirmation without a publication, and the unified create dialog.
test('reads saved time, local delete confirmation and the create dialog in Chinese at default and narrow widths', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const review = (name: string) => testInfo.outputPath('ui-review', name);
  const entry = orkas.createWorkspaceFile('review-app/index.html', '<!doctype html><h1>Review</h1>');
  const saved = await orkas.invoke<{ ok: boolean; id: string }>('savedApps.saveFromPath', { path: entry, title: '旅行清单' });
  expect(saved.ok).toBe(true);
  // An earlier save today (in the app's own time zone) reads as a clock time, not "just now".
  const savedAt = new Date(await page.evaluate(() => { const today = new Date(); today.setHours(0, 0, 0, 0); return Math.max(Date.now() - 5 * 60_000, today.getTime()); }));
  const meta = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps', saved.id, '__orkas-meta.json');
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf8')), savedAt: savedAt.toISOString() }));
  await openSidebarEntry(page, '#apps-btn');
  await page.evaluate(async () => { await (window as any).setLang('zh'); await (window as any).loadSavedApps(true); });
  const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
  const clock = await page.evaluate(ms => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }, savedAt.getTime());
  if (Date.now() - savedAt.getTime() >= 60_000) await expect(card).toContainText(`保存于 ${clock}`);
  await card.screenshot({ path: review('09-card-saved-time.png') });

  await card.hover(); await card.locator('[data-app-more]').click();
  await page.locator('.app-row-menu-item[data-action="delete"]').click();
  const confirm = page.locator('.ui-dialog-overlay:visible');
  await expect(confirm).toContainText('删除「旅行清单」及其本地记录和私有文件？数据无法恢复。');
  await expect(confirm).not.toContainText('已发布应用及线上数据将保留。');
  await expect(confirm.locator('[data-act="cancel"]')).toBeFocused();
  await confirm.locator('.ui-dialog').screenshot({ path: review('08-delete-confirm-local.png') });
  await page.setViewportSize({ width: 390, height: 720 });
  // Chromium can expose fractional visual CSS pixels while innerWidth is rounded.
  const dialogBounds = await confirm.locator('.ui-dialog').evaluate(node => {
    const rect = node.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    return { left: rect.left, right: rect.right, viewportLeft: left,
      viewportRight: left + (viewport?.width ?? window.innerWidth) };
  });
  expect(dialogBounds.left, JSON.stringify(dialogBounds)).toBeGreaterThanOrEqual(dialogBounds.viewportLeft);
  expect(dialogBounds.right, JSON.stringify(dialogBounds)).toBeLessThanOrEqual(dialogBounds.viewportRight);
  await page.screenshot({ path: review('08-delete-confirm-local-390.png') });
  await page.keyboard.press('Escape'); await expect(confirm).toHaveCount(0); await expect(card).toBeVisible();
  await page.setViewportSize({ width: 1133, height: 800 });

  await page.locator('#apps-create-btn').click();
  const panel = page.locator('.apps-create-panel');
  await expect(panel.getByRole('heading', { name: '创建应用', exact: true })).toBeVisible();
  await expect(panel.locator('[data-app-type]')).toHaveCount(0);
  await panel.screenshot({ path: review('12-create-dialog.png') });
  await page.setViewportSize({ width: 390, height: 720 });
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: review('12-create-dialog-390.png') });
  // The narrow dialog scrolls; its actions must remain reachable there.
  await panel.locator('[data-create-cancel]').click(); await expect(panel).toHaveCount(0);
  expect((await orkas.invoke<{ apps: unknown[] }>('savedApps.list')).apps).toHaveLength(1);
  expect(orkas.modelRequests).toHaveLength(0);
});

test('file preview reports a different entry and leaves the original app openable', async ({ orkas }) => {
  const page = orkas.page!;
  const original = orkas.createWorkspaceFile('entry-check/home.html', '<title>Entry check</title><h1>Original page</h1>');
  const alternate = orkas.createWorkspaceFile('entry-check/index.html', '<title>Another page</title><h1>Another page</h1>');
  const openFile = (file: string) => orkas.openPreview(() => page.evaluate(path =>
    (window as any).openChatFileViewer(path, path.split(/[\\/]/).pop()), file));
  let preview = await openFile(original);
  await preview.getByRole('button', { name: 'Save as app', exact: true }).click();
  await expect(preview.getByRole('button', { name: 'Update original app' })).toBeEnabled();
  const [app] = (await orkas.invoke<any>('savedApps.list')).apps;
  await orkas.closePreview(preview);

  preview = await openFile(alternate);
  await preview.getByRole('button', { name: 'Update original app' }).click();
  await expect(preview.getByText('The selected entry file differs from the original app’s entry file.')).toBeVisible();
  expect((await orkas.invoke<any>('savedApps.list')).apps.map((row: any) => row.id)).toEqual([app.id]);
  await orkas.closePreview(preview);
  await openSidebarEntry(page, '#apps-btn');
  const reopened = await orkas.openPreview(() => page.locator(`.app-card[data-app-id="${app.id}"]`).click());
  await expect(reopened.frameLocator('.saved-app-viewer-frame').getByRole('heading', { name: 'Original page' })).toBeVisible();
  await orkas.closePreview(reopened);
});

test('file preview saves once, updates that app, saves an independent copy and remembers the copy after reopening', async ({ orkas }, testInfo) => {
  let page=orkas.page!;
  const appPage = (title: string, increment: number) => `<h1>${title}</h1><output>0</output>
    <button onclick="document.querySelector('output').textContent=Number(document.querySelector('output').textContent)+${increment}">Record</button>`;
  const entry=orkas.createWorkspaceFile('save-target/index.html',appPage('First version', 1));
  const open=()=>orkas.openPreview(()=>page.evaluate(file=>(window as any).openChatFileViewer(file,'index.html'),entry));
  let preview=await open();
  const primary=()=>preview.locator('.chat-file-viewer-save-app');
  await expect(primary()).toHaveAccessibleName('Save as app');
  await expect(preview.locator('.chat-file-viewer-save-new-app')).toBeHidden();
  await primary().click();
  await expect(primary()).toHaveAccessibleName('Update original app');
  let apps=(await orkas.invoke<any>('savedApps.list')).apps;
  expect(apps).toHaveLength(1);const original=apps[0].id;
  await primary().click();
  await expect(primary()).toBeEnabled();
  expect((await orkas.invoke<any>('savedApps.list')).apps.map((app:any)=>app.id)).toEqual([original]);
  await preview.locator('.chat-file-viewer-save-new-app').click();
  await expect(primary()).toBeEnabled();
  apps=(await orkas.invoke<any>('savedApps.list')).apps;expect(apps).toHaveLength(2);
  const copy=apps.find((app:any)=>app.id!==original).id;
  await preview.screenshot({path:testInfo.outputPath('file-update-and-copy.png')});
  await orkas.closePreview(preview);
  writeFileSync(entry,appPage('Second version', 2));
  preview=await open();
  await expect(primary()).toHaveAccessibleName('Update original app');
  await primary().click();await expect(primary()).toBeEnabled();
  const root=path.join(orkas.workspaceRoot,'account-e2e/cloud/saved_apps');
  expect(readFileSync(path.join(root,original,'index.html'),'utf8')).toContain('First version');
  expect(readFileSync(path.join(root,copy,'index.html'),'utf8')).toContain('Second version');
  expect((await orkas.invoke<any>('savedApps.list')).apps).toHaveLength(2);
  await orkas.closePreview(preview);
  page = await orkas.relaunch();
  await openSidebarEntry(page, '#apps-btn');
  for (const [id, title, count] of [[original, 'First version', '1'], [copy, 'Second version', '2']]) {
    const reopened = await orkas.openPreview(() => page.locator(`.app-card[data-app-id="${id}"]`).click());
    const frame = reopened.frameLocator('.saved-app-viewer-frame');
    await expect(frame.getByRole('heading', {name:title})).toBeVisible();
    await expect(frame.locator('output')).toHaveText('0');
    await frame.getByRole('button', {name:'Record'}).click();
    await expect(frame.locator('output')).toHaveText(count);
    await orkas.closePreview(reopened);
  }
  // A deleted copy must not redirect the source back to the untouched original.
  expect((await orkas.invoke<any>('savedApps.delete',{appId:copy})).ok).toBe(true);
  preview=await open();
  await expect(primary()).toHaveAccessibleName('Save as app');
  await expect(preview.locator('.chat-file-viewer-save-new-app')).toBeHidden();
  await primary().click();
  await expect(primary()).toHaveAccessibleName('Update original app');
  apps=(await orkas.invoke<any>('savedApps.list')).apps;
  expect(apps).toHaveLength(2);
  const recreated=apps.find((app:any)=>app.id!==original).id;
  expect(recreated).not.toBe(copy);
  expect(readFileSync(path.join(root,original,'index.html'),'utf8')).toContain('First version');
  expect(readFileSync(path.join(root,recreated,'index.html'),'utf8')).toContain('Second version');
  await orkas.closePreview(preview);
  expect(orkas.modelRequests).toHaveLength(0);
});

test('file preview exports, cancels and confirms incompatible data recovery in English and Chinese',async({orkas},testInfo)=>{
  const entry=orkas.createWorkspaceFile('file-recovery/index.html','<h1>Original notes</h1>');
  const definition={version:1,tables:[{id:'notes',name:'notes',fields:[{id:'body',name:'body',type:'string'}],access:{read:['body'],insert:['body']}}]};
  const manifest=orkas.createWorkspaceFile('file-recovery/orkas-app.json',JSON.stringify({sdkVersion:1,capabilities:['data'],data:definition}));
  const app=await orkas.invoke<any>('savedApps.saveFromPath',{path:entry});expect(app.ok).toBe(true);
  const exported=path.join(orkas.workspaceRoot,'file-recovery-export.sqlite');
  const file=await orkas.electronApp!.evaluate(async({dialog},input)=>{
    const main=(process as any).mainModule,{LocalAppData}=main.require(input.data),paths=main.require(input.paths),crypto=main.require('node:crypto');
    const key=crypto.createHash('sha256').update(JSON.stringify(['saved',input.id])).digest('hex');
    const file=paths.webAppSandboxRoot('account-e2e',key,'local')+'/data.sqlite';
    const db=new LocalAppData(file,paths.userLocalRoot('account-e2e'),input.definition);
    try{await db.call('data.insert',{table:'notes',values:{body:'KEEP'}});}finally{await db.close();}
    (dialog as any).showSaveDialog=async()=>({canceled:false,filePath:input.exported});return file;
  },{id:app.id,definition,exported,data:path.resolve('src/main/features/web_apps/data.ts'),paths:path.resolve('src/main/paths.ts')});
  const inspect=(file:string,data:any,method='data.query')=>orkas.electronApp!.evaluate(async(_electron,input)=>{
    const {LocalAppData}=(process as any).mainModule.require(input.module),db=new LocalAppData(input.file,input.boundary,input.data);
    try{return await db.call(input.method,input.method==='data.query'?{table:'notes'}:{});}finally{await db.close();}
  },{file,data,method,boundary:orkas.workspaceRoot,module:path.resolve('src/main/features/web_apps/data.ts')});
  writeFileSync(entry,'<h1>Updated notes</h1>');const changed={version:1,tables:[]};
  writeFileSync(manifest,JSON.stringify({sdkVersion:1,capabilities:['data'],data:changed}));
  const preview=await orkas.openPreview(()=>orkas.page.evaluate(file=>(window as any).openChatFileViewer(file,'index.html'),entry));
  const savedEntry=path.join(orkas.workspaceRoot,'account-e2e/cloud/saved_apps',app.id,'index.html');
  for(const [language,width,height] of [['en',560,600],['zh',1080,720]] as const){
    await preview.evaluate(language=>(window as any).setLang(language),language);await preview.setViewportSize({width,height});
    await preview.locator('.chat-file-viewer-save-app').click();
    const dialog=preview.locator('.ui-dialog-overlay:visible');
    await expect(dialog).toContainText('notes: 1 (body)');
    await dialog.locator(`[data-act="${language==='en'?'ok':'cancel'}"]`).click();
    await expect(dialog).toContainText(language==='en'?'Clear all local records':'清空');
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await preview.screenshot({path:testInfo.outputPath(`file-recovery-${language}.png`)});
    await dialog.locator('[data-act="cancel"]').click();
    expect(await inspect(file,definition)).toEqual({records:[{body:'KEEP'}]});
    expect(readFileSync(savedEntry,'utf8')).toContain('Original notes');
    await expect(preview.locator('.chat-file-viewer-save-app')).toBeVisible();
  }
  expect(await inspect(exported,definition)).toEqual({records:[{body:'KEEP'}]});
  await preview.locator('.chat-file-viewer-save-app').click();
  await preview.locator('.ui-dialog-overlay:visible [data-act="cancel"]').click();
  await preview.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
  await expect.poll(()=>readFileSync(savedEntry,'utf8')).toContain('Updated notes');
  expect(await inspect(file,changed,'internal.inspect')).toMatchObject({records:0});
  expect((await orkas.invoke<any>('savedApps.list')).apps.map((item:any)=>item.id)).toEqual([app.id]);
  expect(orkas.modelRequests).toHaveLength(0);
});

for(const manifest of [false,true])test(`legacy local app opens and reopens without changing metadata (manifest: ${manifest})`,async({orkas},testInfo)=>{
  const entry=orkas.createWorkspaceFile('legacy-open/index.html','<!doctype html><html><body><h1>Legacy link app</h1><a href="https://legacy-app.example.invalid/">Website</a><output></output><script>const count=Number(localStorage.getItem("opens")||0)+1;localStorage.setItem("opens",String(count));document.querySelector("output").textContent=String(count);</script></body></html>');
  if(manifest)orkas.createWorkspaceFile('legacy-open/orkas-app.json',JSON.stringify({sdkVersion:1,capabilities:[]}));
  const app=await orkas.invoke<any>('savedApps.saveFromPath',{path:entry,title:'Legacy link app'});expect(app.ok).toBe(true);
  const metaFile=path.join(orkas.workspaceRoot,'account-e2e/cloud/saved_apps',app.id,'__orkas-meta.json');
  const meta=JSON.parse(readFileSync(metaFile,'utf8'));delete meta.appType;delete meta.browserStorage;
  const before=JSON.stringify(meta);writeFileSync(metaFile,before);
  await openSidebarEntry(orkas.page,'#apps-btn');
  const card=orkas.page.locator(`.app-card[data-app-id="${app.id}"]`);await expect(card).toBeVisible();
  for(let count=1;count<=2;count++){
    const preview=await orkas.openPreview(()=>card.click());
    await expect(preview.locator('.ui-dialog-overlay:visible')).toHaveCount(0);
    const frame=preview.frameLocator('.saved-app-viewer-frame');
    await expect(frame.locator('h1')).toHaveText('Legacy link app');
    // SDK instances have ephemeral origins; legacy browser-only pages keep theirs.
    await expect(frame.locator('output')).toHaveText(String(manifest?1:count));
    expect(await frame.locator('body').evaluate(()=>typeof (window as any).orkas)).toBe('undefined');
    if(count===1)await preview.screenshot({path:testInfo.outputPath('legacy-local-open.png')});
    await preview.route('https://legacy-app.example.invalid/',route=>route.fulfill({contentType:'text/html',body:'<h1>Website loaded</h1>'}));
    await frame.getByRole('link',{name:'Website'}).click();
    await expect(frame.locator('h1')).toHaveText('Website loaded');
    expect(await frame.locator('body').evaluate(()=>typeof (window as any).orkas)).toBe('undefined');
    if(count===1)await preview.screenshot({path:testInfo.outputPath('legacy-url-open.png')});
    await orkas.closePreview(preview);
  }
  expect(readFileSync(metaFile,'utf8')).toBe(before);expect(orkas.modelRequests).toHaveLength(0);
});

test('publication guidance preserves the app and direct publication refuses without changes', async ({ orkas }, testInfo) => {
  const entry = orkas.createWorkspaceFile('publication-boundary/index.html', '<h1>Keep locally available</h1>');
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry, title: 'Long app title kept while publishing requires the commercial version' });
  expect(saved.ok).toBe(true);
  const metadata = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps', saved.id, '__orkas-meta.json');
  const before = readFileSync(metadata, 'utf8');
  for (const channel of ['appPublishing.prepare', 'appPublishing.publish', 'appPublishing.recover', 'appPublishing.unpublish']) {
    expect(await orkas.invoke(channel, { appId: saved.id, snapshot: 'synthetic' }))
      .toMatchObject({ ok: false, code: 'E_COMMERCIAL_REQUIRED', feature: 'web_apps' });
  }
  const page = orkas.page!;
  await openSidebarEntry(page, '#apps-btn');
  for (const [language, width] of [['en', 1133], ['zh', 560], ['ar', 400]] as const) {
    await page.evaluate(language => (window as any).setLang(language), language);
    await page.setViewportSize({width,height:720});
    const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
    await card.hover();
    const direct = card.locator('[data-app-action="publish"]');
    await expect(direct).toBeVisible();
    await expect(direct).toHaveText(await page.evaluate(() => (window as any).t('apps.publish_action')));
    await direct.focus();
    await page.evaluate(() => (window as any).loadSavedApps(true, { localOnly: true }));
    await expect(direct).toBeFocused();
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`direct-publication-${language}-${width}.png`) });
    await direct.click();
    const directDialog = page.locator('.ui-dialog-overlay.open');
    await expect(directDialog.locator('.ui-dialog-message')).toHaveText(await page.evaluate(() => (window as any).t('apps.commercial_required')));
    await directDialog.locator('[data-act="cancel"]').click();
    await expect(direct).toBeFocused();
    expect(readFileSync(metadata, 'utf8')).toBe(before);
    await card.locator('[data-app-more]').click();
    await expect(page.locator('.app-row-menu [data-action="publish"]'))
      .toHaveText(await page.evaluate(() => (window as any).t('apps.publish_action')));
    await page.locator('.app-row-menu').screenshot({path:testInfo.outputPath(`publication-menu-${language}.png`)});
    await page.locator('.app-row-menu [data-action="publish"]').click();
    const dialog = page.locator('.ui-dialog-overlay.open');
    await expect(dialog.locator('.ui-dialog-message')).toHaveText(await page.evaluate(() => (window as any).t('apps.commercial_required')));
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await dialog.screenshot({path:testInfo.outputPath(`publication-guidance-${language}-${width}.png`)});
    await dialog.locator('[data-act="cancel"]').click();
    await expect(card).toBeVisible();
    await expect(card.locator('[data-app-more]')).toBeFocused();
    expect(readFileSync(metadata, 'utf8')).toBe(before);
  }
  expect(orkas.modelRequests).toHaveLength(0);
});

test('uses the localized built-in name when opening and reopening an edit copy', async ({ orkas }, info) => {
  const page = orkas.page!;
  for (const [lang, width, title, taskTitle] of [
    ['zh', 1100, '内容工作台', '修改「内容工作台」'],
    ['en', 640, 'Content workspace', 'Edit "Content workspace"'],
  ] as const) {
    await page.evaluate(lang => (window as any).setLang(lang), lang);
    await page.setViewportSize({ width, height: 700 });
    await openSidebarEntry(page, '#apps-btn');
    const card = page.locator('.app-card[data-app-id="builtin-content-workbench"]');
    await expect(card).toContainText(title);
    await card.hover();
    await card.locator('[data-app-more]').click();
    await expect(page.locator('.app-row-menu [data-action="edit"]')).toHaveText(lang==='zh'?'修改':'Edit');
    await page.screenshot({path:info.outputPath('app-modify-menu-'+lang+'.png')});
    await page.locator('.app-row-menu [data-action="edit"]').click();
    await expect(page.locator('#chat-header-title')).toHaveText(taskTitle);
    const cid = await page.evaluate(() => currentCid);
    await expect(page.locator('#chat-attachments')).toContainText('app-source.md');
    await expectComposerText(page.locator('#chat-input'), '');
    await page.reload();
    await page.evaluate(async cid => { await (window as any).loadConversations(); (window as any).setView('conversation', cid); }, cid);
    await expect(page.locator('#chat-header-title')).toHaveText(taskTitle);
    await expect(page.locator('#chat-history')).toContainText(await page.evaluate(() => (window as any).t('chat.empty')));
    await expect(page.locator('#chat-attachments')).toContainText('app-source.md');
    await page.screenshot({ path: info.outputPath(`builtin-edit-title-${lang}.png`) });
  }
});


test('paints legacy apps from disk without changing their metadata', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const source = orkas.createWorkspaceFile('legacy-loading/index.html', '<h1>Legacy app</h1>');
  const kept: Array<{ id: string; meta: string; bytes: string }> = [];
  for (let i = 0; i < 11; i++) {
    const app = await orkas.invoke<any>('savedApps.saveFromPath', { path: source, title: `Legacy ${i}`, mode: 'new' });
    expect(app.ok).toBe(true);
    const meta = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps', app.id, '__orkas-meta.json');
    const value = JSON.parse(readFileSync(meta, 'utf8')); delete value.appType;
    const bytes = JSON.stringify(value); writeFileSync(meta, bytes);
    kept.push({ id: app.id, meta, bytes });
  }
  const start = Date.now();
  await openSidebarEntry(page, '#apps-btn');
  await expect(page.locator('[data-app-source="custom"] .app-card')).toHaveCount(11);
  await expect(page.locator('.app-card')).toHaveCount(13);
  await expect(page.locator('#apps-empty')).toBeHidden();
  const timingPath = testInfo.outputPath('first-paint.json');
  writeFileSync(timingPath, JSON.stringify({apps: kept.length, firstPaintMs: Date.now() - start}));
  await testInfo.attach('first-paint', {path: timingPath, contentType: 'application/json'});
  await page.screenshot({path: testInfo.outputPath('apps-local-legacy.png')});
  await page.evaluate(() => (window as any).loadSavedApps(true, {localOnly: true}));
  await expect(page.locator('[data-app-source="custom"] .app-card')).toHaveCount(11);
  for (const app of kept) expect(readFileSync(app.meta, 'utf8')).toBe(app.bytes);
  expect(readFileSync(source, 'utf8')).toBe('<h1>Legacy app</h1>');
  expect(orkas.modelRequests).toHaveLength(0);
});

test('keeps a legacy app visible and editable without granting an unverified editing type', async ({ orkas }) => {
  const page = orkas.page!;
  const source = orkas.createWorkspaceFile('offline-legacy/index.html', '<h1>Keep offline source</h1>');
  const app = await orkas.invoke<any>('savedApps.saveFromPath', { path: source, title: 'Offline legacy' });
  expect(app.ok).toBe(true);
  const meta = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps', app.id, '__orkas-meta.json');
  const value = JSON.parse(readFileSync(meta, 'utf8')); delete value.appType;
  const bytes = JSON.stringify(value); writeFileSync(meta, bytes);
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${app.id}"]`);
  await expect(card).toBeVisible();
  // Editing copies local source offline; an unresolved identity grants no host type.
  const editing = await orkas.invoke<any>('savedApps.openForEditing', { appId: app.id });
  expect(editing.ok).toBe(true);
  const cid = editing.conversation.conversation_id;
  const context = JSON.parse(readFileSync(path.join(orkas.workspaceRoot, 'account-e2e/local/app-edits', cid, 'context.json'), 'utf8'));
  expect(context.appType).toBeUndefined();
  expect(readFileSync(path.join(orkas.workspaceRoot, 'account-e2e/cloud/chat_attachments', cid, 'app-source.md'), 'utf8')).toContain('Keep offline source');
  await expect(card).toBeVisible();
  expect(readFileSync(meta, 'utf8')).toBe(bytes);
  await page.evaluate(() => (window as any).loadSavedApps(true, {localOnly: true}));
  await expect(card).toHaveCount(1);
  await expect(card).toBeVisible();
  expect(readFileSync(meta, 'utf8')).toBe(bytes);
  expect(orkas.modelRequests).toHaveLength(0);
});

test('keeps local and built-in card actions in the same corner without covering long titles', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const creation = await orkas.invoke<any>('conversations.create', { title: 'Draft', assistance: { kind: 'app_creation', appType: 'web' } });
  const entry = orkas.createWorkspaceFile('card-layout/index.html', '<h1>Draft</h1>');
  await orkas.invoke('savedApps.saveFromPath', { path: entry, title: 'Unpublished draft', cid: creation.conversation.conversation_id });
  await orkas.invoke('savedApps.saveFromPath', { path: entry, title: 'A local application with a deliberately long title '.repeat(3), mode: 'new' });
  await openSidebarEntry(page, '#apps-btn');

  await expect(page.locator('[data-app-source="custom"] .app-card')).toHaveCount(2);
  for (const [lang, width] of [['en', 1133], ['zh', 560]] as const) {
    await page.evaluate(value => (window as any).setLang(value), lang);
    await page.setViewportSize({ width, height: 720 });
    const content = page.locator('.app-card[data-app-id="builtin-content-workbench"]');
    await expect(content.locator('.app-card-name')).toHaveText(lang === 'zh' ? '内容工作台' : 'Content workspace');
    await expect(content.locator('.app-card-meta')).toHaveText(lang === 'zh' ? '从想法或已有素材开始' : 'Start from an idea or your own media');
    for (const card of await page.locator('.app-card').all()) {
      await card.focus();
      await expect(card.locator('[data-app-more]')).toBeVisible();
      const geometry = await card.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const menu = el.querySelector('[data-app-more]')!.getBoundingClientRect();
        const badge = el.querySelector('.app-card-published')?.getBoundingClientRect();
        return { top: menu.top - rect.top, right: rect.right - menu.right,
          overlap: !!badge && menu.left < badge.right && menu.right > badge.left && menu.top < badge.bottom && menu.bottom > badge.top,
          overflow: el.scrollWidth > el.clientWidth };
      });
      expect(geometry.top, 'P4 places every resource-card menu at its upper-right corner').toBeLessThanOrEqual(14);
      expect(geometry.right).toBeLessThanOrEqual(14);
      expect(geometry.overlap).toBe(false);
      expect(geometry.overflow).toBe(false);
      await expect(card.locator('[data-app-details]')).toHaveCount(0);
    }
    await page.locator('#apps-grid').screenshot({ path: testInfo.outputPath(`card-actions-${lang}-${width}.png`) });
  }
});

test('updates the original untyped app from preview without resolving its display type', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const state = await orkas.electronApp!.evaluate(async (_electron, modules) => {
    const main = (process as any).mainModule;
    const artifacts = main.require(modules.artifacts), saved = main.require(modules.saved);
    const fs = main.require('node:fs'), paths = main.require(modules.paths);
    const original = await artifacts.createArtifact('account-e2e', 'legacy-original', 'commander', {
      title: 'Legacy editor', files: [{ path: 'index.html', content: '<h1>Original source</h1>' }],
    });
    if (!original.ok) throw new Error(original.error);
    const kept = await saved.saveFromArtifact('account-e2e', 'legacy-original', original.artifactId);
    if (!kept.ok) throw new Error(kept.error);
    const edited = await saved.openForEditing('account-e2e', kept.id);
    if (!edited.ok) throw new Error(edited.error);
    const cid = edited.conversation.conversation_id;
    const revised = await artifacts.createArtifact('account-e2e', cid, 'commander', {
      title: 'Revised editor', files: [{ path: 'index.html', content: '<h1>Revised source</h1>' }],
    });
    if (!revised.ok) throw new Error(revised.error);
    // Legacy edits can retain an unclassified original even when the new artifact has a type.
    for (const file of [paths.savedAppDir('account-e2e', kept.id) + '/__orkas-meta.json',
      paths.userAppEditsDir('account-e2e') + '/' + cid + '/context.json']) {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')); delete value.appType;
      fs.writeFileSync(file, JSON.stringify(value));
    }
    return { cid, artifactId: revised.artifactId, title: revised.title, appId: kept.id };
  }, { artifacts: path.resolve('src/main/features/chat_artifacts.ts'), saved: path.resolve('src/main/features/saved_apps.ts'),
    paths: path.resolve('src/main/paths.ts') });
  appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e/cloud/chats', `${state.cid}.jsonl`), JSON.stringify({
    id: 'legacy-edit-result', ts: new Date().toISOString(), from: 'commander', to: ['user'], text: 'Revised source ready.',
    artifacts: [{ id: state.artifactId, title: state.title, agent_id: 'commander' }],
  }) + '\n');
  const display = await orkas.invoke<any>('conversations.artifacts.editTarget', {cid: state.cid, artifactId: state.artifactId});
  expect(display.target).toMatchObject({appId: state.appId, title: 'Legacy editor'});
  expect(display.target.appType).toBeUndefined();
  await page.evaluate(async cid => {
    await (window as any).loadConversations(); await (window as any).setView('conversation', cid);
  }, state.cid);
  await page.locator('.chat-artifact-more').click();
  const preview = await orkas.openPreview(() => page.evaluate(input => (window as any).openChatArtifactViewer(input), state));
  await testInfo.attach('legacy-save-controls', { contentType: 'application/json', body: Buffer.from(JSON.stringify({
    updateMenuVisible: await page.locator('.chat-artifact-menu [data-action="update"]').isVisible(),
    previewSaveDisabled: await preview.locator('.chat-artifact-viewer-save').isDisabled(),
  })) });
  await expect.soft(page.locator('.chat-artifact-menu [data-action="update"]')).toBeVisible();
  await expect.soft(preview.locator('.chat-artifact-viewer-save')).toBeEnabled();
  await expect.soft(preview.locator('.chat-artifact-viewer-save')).toHaveAttribute('title', 'Update original app');
  const root = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps');
  expect(readFileSync(path.join(root, state.appId, 'index.html'), 'utf8')).toContain('Original source');
  await preview.locator('.chat-artifact-viewer-save').click();
  await expect.poll(() => readFileSync(path.join(root, state.appId, 'index.html'), 'utf8')).toContain('Revised source');
  await expect(preview.locator('.chat-artifact-viewer-save')).toBeEnabled();
  expect((await orkas.invoke<any>('savedApps.list', { localOnly: true })).apps.map((app: any) => app.id)).toEqual([state.appId]);
  expect(JSON.parse(readFileSync(path.join(root, state.appId, '__orkas-meta.json'), 'utf8')).appType).toBe('local');
  await orkas.closePreview(preview);
});

test('keeps a renamed app title when an older draft saves updated HTML', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const entry = orkas.createWorkspaceFile('equipment-checkout/index.html',
    '<!doctype html><title>Equipment checkout</title><h1>Original checkout</h1>');
  const original = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry });
  expect(original.ok).toBe(true);
  const edit = await orkas.invoke<any>('savedApps.openForEditing', { appId: original.id });
  expect(edit.ok).toBe(true);
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${original.id}"]`);
  await card.hover();
  await card.locator('[data-app-more]').click();
  await page.locator('.app-row-menu [data-action="rename"]').click();
  const prompt = page.locator('.ui-dialog-overlay:visible');
  await prompt.locator('.ui-dialog-input').fill('Volunteer equipment');
  await prompt.locator('[data-act="ok"]').click();
  await expect(card.locator('.app-card-name')).toHaveText('Volunteer equipment');

  const revisedEntry = orkas.createWorkspaceFile('revised-checkout/index.html',
    '<!doctype html><title>Equipment checkout</title><h1>Updated checkout</h1>');
  const result = await orkas.electronApp!.evaluate(async (_, args) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const userId = load(args.root + '/users.ts').getActiveUserId();
    const { saveApplication } = load(args.root + '/app_save.ts');
    const scope = { userId, cid: args.cid, workspace: args.workspace, roots: [args.workspace], isActive: () => true };
    const inspected = await saveApplication(scope, { action: 'inspect', path: args.entry });
    if (!inspected.ok) throw new Error('App inspection failed: ' + inspected.code);
    if (inspected.status !== 'ready' || !inspected.target) throw new Error('App edit target unavailable');
    const saved = await saveApplication(scope, {
      path: args.entry, mode: 'update', app_id: inspected.target.app_id, expected_revision: inspected.target.revision,
    });
    return { inspected: inspected.target.title, saved };
  }, { root: path.resolve(__dirname, '../../src/main/features'), cid: edit.conversation.conversation_id,
    entry: revisedEntry, workspace: path.dirname(path.dirname(revisedEntry)) });
  expect(result).toMatchObject({
    inspected: 'Volunteer equipment', saved: { ok: true, action: 'updated', app: { id: original.id, title: 'Volunteer equipment' } },
  });
  await page.evaluate(() => (window as any).loadSavedApps(true, { localOnly: true }));
  await expect(card.locator('.app-card-name')).toHaveText('Volunteer equipment');
  const preview = await orkas.openPreview(() => card.click());
  await expect(preview.frameLocator('.saved-app-viewer-frame').getByRole('heading', { name: 'Updated checkout' })).toBeVisible();
  await orkas.closePreview(preview);
  await page.screenshot({ path: testInfo.outputPath('edited-app-keeps-title.png') });
  expect(orkas.modelRequests).toHaveLength(0);
});

test('an older app draft cannot implicitly save a copy while the original is missing', async ({ orkas }) => {
  const entry = orkas.createWorkspaceFile('missing-original/index.html', '<h1>Original app</h1>');
  const original = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry });
  expect(original.ok).toBe(true);
  const edit = await orkas.invoke<any>('savedApps.openForEditing', { appId: original.id });
  expect(edit.ok).toBe(true);
  const cid = edit.conversation.conversation_id;
  const artifact = await orkas.electronApp!.evaluate(async (_, args) => {
    const load = (process as any).mainModule.require.bind((process as any).mainModule);
    const userId = load(args.root + '/users.ts').getActiveUserId();
    const result = await load(args.root + '/chat_artifacts.ts').createArtifact(userId, args.cid, 'commander', {
      title: 'Updated app', files: [{ path: 'index.html', content: '<h1>Updated draft</h1>' }],
    });
    return { userId, result };
  }, { root: path.resolve(__dirname, '../../src/main/features'), cid });
  expect(artifact.result.ok).toBe(true);
  const userRoot = path.join(orkas.workspaceRoot, artifact.userId);
  const context = path.join(userRoot, 'local', 'app-edits', cid, 'context.json');
  const { appType, ...legacy } = JSON.parse(readFileSync(context, 'utf8'));
  expect(appType).toBe('local');
  writeFileSync(context, JSON.stringify(legacy));
  const originalDir = path.join(userRoot, 'cloud', 'saved_apps', original.id);
  const parkedDir = path.join(orkas.workspaceRoot, 'temporarily-unavailable-app');
  const params = { cid, artifactId: artifact.result.artifactId, mode: 'auto' };
  renameSync(originalDir, parkedDir);
  try {
    const refused = await orkas.invoke('conversations.artifacts.save', params);
    expect.soft(refused).toEqual({ ok: false, code: 'app_edit_target_missing' });
    expect.soft((await orkas.invoke<any>('savedApps.list')).apps).toEqual([]);
    expect(readFileSync(path.join(parkedDir, 'index.html'), 'utf8')).toContain('Original app');
  } finally { renameSync(parkedDir, originalDir); }
  expect(await orkas.invoke('conversations.artifacts.save', params)).toMatchObject({ ok: true, id: original.id });
  expect(readFileSync(path.join(originalDir, 'index.html'), 'utf8')).toContain('Updated draft');
  expect((await orkas.invoke<any>('savedApps.list')).apps.map((app: any) => app.id)).toEqual([original.id]);
  expect(orkas.modelRequests).toHaveLength(0);
});

test('renames, opens and updates the same app through a detached file preview', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const entry = orkas.createWorkspaceFile('local-network/index.html', '<h1>Original local source</h1>');
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: entry, title: 'Local app' });
  expect(saved.ok).toBe(true);
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
  await card.hover(); await card.locator('[data-app-more]').click();
  await page.locator('.app-row-menu [data-action="rename"]').click();
  const prompt = page.locator('.ui-dialog-overlay:visible');
  await prompt.locator('.ui-dialog-input').fill('Renamed local app');
  await prompt.locator('[data-act="ok"]').click();
  await expect(card.locator('.app-card-name')).toHaveText('Renamed local app');
  const appPreview = await orkas.openPreview(() => card.click());
  await expect(appPreview.frameLocator('.saved-app-viewer-frame').locator('h1')).toHaveText('Original local source');
  await orkas.closePreview(appPreview);
  // An explicitly selected HTML entry supplies its title on save.
  writeFileSync(entry, '<title>Renamed local app</title><h1>Updated local source</h1>');
  const preview = await orkas.openPreview(() => page.evaluate(file => (window as any).openChatFileViewer(file, 'index.html'), entry));
  await expect(preview.locator('.chat-file-viewer-save-app')).toHaveAttribute('title', 'Update original app');
  await preview.locator('.chat-file-viewer-save-app').click();
  const updated = path.join(orkas.workspaceRoot, 'account-e2e/cloud/saved_apps', saved.id, 'index.html');
  await expect.poll(() => readFileSync(updated, 'utf8')).toContain('Updated local source');
  await expect(preview.locator('.chat-file-viewer-save-app')).toBeEnabled();
  await orkas.closePreview(preview);
  await page.evaluate(() => (window as any).loadSavedApps(true, { localOnly: true }));
  expect((await orkas.invoke<any>('savedApps.list')).apps).toMatchObject([{ id: saved.id, title: 'Renamed local app' }]);
  await expect(card.locator('.app-card-name')).toHaveText('Renamed local app');
  await page.screenshot({ path: testInfo.outputPath('local-save-after-rename.png') });
  expect(orkas.modelRequests).toHaveLength(0);
});

test('reloads a saved app in its existing window only after confirming the update', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const html = (version: string) => `<!doctype html><title>Notes</title>
    <script src="/__orkas/sdk.js"></script>
    <h1>${version}</h1><label>Draft <input></label><button id="read">Read note</button><output></output>
    <script>document.querySelector('#read').onclick = async () => {
      document.querySelector('output').textContent = (await window.orkasApp.storage.get({ key: 'note' })).value;
    };</script>`;
  const source = orkas.createWorkspaceFile('notes-window/index.html', html('Version one'));
  orkas.createWorkspaceFile('notes-window/orkas-app.json', JSON.stringify({ sdkVersion: 1, capabilities: ['storage'] }));
  const saved = await orkas.invoke<any>('savedApps.saveFromPath', { path: source });
  expect(saved.ok).toBe(true);
  await openSidebarEntry(page, '#apps-btn');
  const card = page.locator(`.app-card[data-app-id="${saved.id}"]`);
  const preview = await orkas.openPreview(() => card.click());
  const frame = preview.frameLocator('.saved-app-viewer-frame');
  const dialog = preview.locator('.ui-dialog-overlay:visible');
  await expect(frame.locator('h1')).toHaveText('Version one');
  await frame.locator('body').evaluate(async () => {
    await (window as any).orkasApp.storage.set({ key: 'note', value: 'Saved note' });
  });
  await frame.getByRole('textbox', { name: 'Draft' }).fill('Unsaved note');
  expect(await orkas.invoke('savedApps.rename', { appId: saved.id, title: 'Workshop notes' }))
    .toMatchObject({ ok: true, title: 'Workshop notes' });
  await card.click();
  await expect(dialog).toHaveCount(0);
  await expect(frame.getByRole('textbox', { name: 'Draft' })).toHaveValue('Unsaved note');

  writeFileSync(source, html('Version two'));
  expect(await orkas.invoke('savedApps.saveFromPath', { path: source, mode: 'update' }))
    .toMatchObject({ ok: true, id: saved.id });
  await expect(frame.locator('h1')).toHaveText('Version one');
  await expect(dialog).toHaveCount(0);
  await card.click();
  await expect(dialog.getByText('This app has been updated.', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(frame.getByRole('textbox', { name: 'Draft' })).toHaveValue('Unsaved note');

  await card.click();
  await expect(dialog.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
  await dialog.locator('.ui-dialog').screenshot({ path: testInfo.outputPath('saved-app-reload-dialog.png') });
  await Promise.all([
    preview.waitForEvent('framenavigated', frame => frame === preview.mainFrame()),
    dialog.getByRole('button', { name: 'Reload', exact: true }).click(),
  ]);
  await expect(frame.locator('h1')).toHaveText('Version two');
  await frame.getByRole('button', { name: 'Read note' }).click();
  await expect(frame.locator('output')).toHaveText('Saved note');
  await card.click();
  await expect(dialog).toHaveCount(0);
  expect(orkas.electronApp!.windows().filter(window => !window.isClosed())).toEqual([page, preview]);
  await orkas.closePreview(preview);
});
