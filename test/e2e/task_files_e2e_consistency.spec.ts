import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type OrkasTestApp } from './fixtures/orkas';

test.describe.configure({ timeout: 120_000 });

async function waitForTaskSettlement(app: OrkasTestApp, cid: string): Promise<void> {
  expect(cid).toMatch(/^[a-f0-9]{12}$/);
  await expect.poll(() => app.electronApp!.evaluate((_electron, conversationId) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    return req('./src/main/features/group_chat/bus.ts').isQuiescent('account-e2e', conversationId);
  }, cid), { timeout: 20_000 }).toBe(true);
}

type AttachmentPath = { ok: boolean; path: string };
type AttachmentList = { items: Array<{ name: string }> };

for (const scenario of ['selects another file', 'dismisses the menu'] as const) {
  test(`keeps a delayed file menu tied to its click when the user ${scenario}`, async ({ orkas }) => {
    const page = orkas.page!;
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
      title: 'Choose a delivery attachment',
    });
    const cid = conversation.conversation_id;
    const { root } = await orkas.invoke<{ root: string }>('conversations.files.list', { cid });
    const firstName = 'internal-notes.txt';
    const secondName = 'client-report.txt';
    const firstPath = path.join(root, firstName);
    const secondPath = path.join(root, secondName);
    const intended = 'Final client report.';
    mkdirSync(root, { recursive: true });
    writeFileSync(firstPath, 'Internal scratch notes.');
    writeFileSync(secondPath, intended);

    await orkas.electronApp!.evaluate(({ ipcMain }, input) => {
      const req = (process as any).mainModule.require.bind((process as any).mainModule);
      const uid = req(input.main + '/features/users.ts').getActiveUserId();
      const transcript = req(input.main + '/util/project-layout.ts').conversationMessageReadFile(uid, input.cid);
      req('node:fs').writeFileSync(transcript, JSON.stringify({
        id: 'delivery-reply', from: 'commander', to: ['user'], text: 'Both files are ready.',
        ts: new Date().toISOString(), produced: [input.firstPath, input.secondPath],
      }) + '\n');
      const handler = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
      ipcMain.removeHandler('orkas.invoke');
      ipcMain.handle('orkas.invoke', async (event, request) => {
        const result = await handler(event, request);
        if (request.channel === 'savedApps.inspectBundleFromPath' && request.payload?.path === input.firstPath) {
          await new Promise<void>(resolve => { (globalThis as any).finishFileMenuInspection = resolve; });
        }
        return result;
      });
    }, { cid, firstPath, secondPath, main: path.resolve(__dirname, '../../src/main') });

    await page.evaluate(async (cid) => {
      const win = window as any;
      const files = win.ConversationInfo;
      const open = files.openFileMenu;
      win.fileMenuSettled = [];
      files.openFileMenu = async (...args: any[]) => {
        await open(...args);
        win.fileMenuSettled.push(args[2]);
      };
      await win.setLang('en');
      await win.loadConversations();
      win.setView('conversation', cid);
    }, cid);

    const menu = page.locator('#conversation-info-file-menu');
    const row = (name: string) => page.locator('.chat-msg-produced-item').filter({ hasText: name });
    const openMenu = async (name: string) => {
      await row(name).hover();
      await row(name).locator('.chat-msg-produced-menu-btn').click();
    };
    await openMenu(firstName);
    await expect.poll(() => orkas.electronApp!.evaluate(() => typeof (globalThis as any).finishFileMenuInspection))
      .toBe('function');
    if (scenario === 'selects another file') {
      await openMenu(secondName);
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAttribute('data-file-name', secondName);
    } else {
      await page.keyboard.press('Escape');
    }
    await orkas.electronApp!.evaluate(() => (globalThis as any).finishFileMenuInspection());
    await expect.poll(() => page.evaluate(() => (window as any).fileMenuSettled)).toContain(firstName);

    if (scenario === 'dismisses the menu') {
      await expect(menu).toBeHidden();
      expect(await orkas.invoke<AttachmentList>('conversations.attachments.list', { cid })).toMatchObject({ items: [] });
      return;
    }

    await menu.locator('[data-action="add-to-chat"]').click();
    await expect(page.locator('#chat-attachments .chat-attach-label')).toHaveCount(1);
    await expect(page.locator('#chat-attachments .is-uploading')).toHaveCount(0);
    const { items } = await orkas.invoke<AttachmentList>('conversations.attachments.list', { cid });
    expect(items).toHaveLength(1);
    const attachment = await orkas.invoke<AttachmentPath>('attachments.absPath', { cid, name: items[0].name });
    expect(attachment.ok).toBe(true);
    expect(readFileSync(attachment.path, 'utf8')).toBe(intended);
  });
}

test('a replacement task file survives an older delete confirmation', async ({ orkas }, info) => {
  const page = orkas.page!;
  const created = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
    title: 'Review a regenerated report',
  });
  const cid = created.conversation.conversation_id;
  const { root } = await orkas.invoke<{ root: string }>('conversations.files.list', { cid });
  mkdirSync(root, { recursive: true });
  const name = 'report.txt';
  const file = path.join(root, name);
  const replacement = path.join(root, 'prepared.txt');
  const timestamp = new Date('2026-01-01T00:00:00Z');
  writeFileSync(file, 'First report\n');
  utimesSync(file, timestamp, timestamp);
  await page.evaluate(async id => {
    const win = window as any;
    await win.loadConversations();
    await win.setView('conversation', id);
  }, cid);
  const panel = page.locator('#conversation-info-panel');
  if (await panel.isHidden()) await page.locator('#conversation-info-toggle').click();
  await panel.locator('[data-info-tab="files"]').click();
  const row = panel.locator('.conversation-info-file').filter({ hasText: name });
  const beginDelete = async () => {
    await row.hover();
    await row.locator('[data-file-menu]').click();
    await page.locator('#conversation-info-file-menu [data-action="delete"]').click();
    await expect(page.locator('.ui-dialog-danger:visible')).toBeVisible();
  };
  await beginDelete();
  writeFileSync(replacement, 'Final report\n');
  utimesSync(replacement, timestamp, timestamp);
  renameSync(replacement, file);
  await page.locator('.ui-dialog-danger:visible [data-act="ok"]').click();
  const warning = page.locator('.ui-dialog:not(.ui-dialog-danger):visible');
  await expect.poll(async () => await warning.isVisible() || !existsSync(file)).toBe(true);
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe('Final report\n');
  await expect(row).toBeVisible();
  await expect(warning).toContainText(/changed|变更/i);
  await page.screenshot({ path: info.outputPath('stale-delete-warning.png') });
  await warning.locator('[data-act="ok"]').click();
  const preview = await orkas.openPreview(() => row.click());
  await expect(preview.locator('.chat-file-viewer')).toContainText('Final report');
  await orkas.closePreview(preview);
  await beginDelete();
  await page.locator('.ui-dialog-danger:visible [data-act="ok"]').click();
  await expect(row).toHaveCount(0);
  expect(existsSync(file)).toBe(false);
});

test('keeps a same-named new attachment separate from an old message and its quote', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const name = 'weekly-input.txt';
  await app.selectFilesOnNextDialog([app.createFixtureFile(name, 'Original input for the first message.')]);
  await page.locator('#new-chat-attach-btn').click();
  await expect(page.locator('#new-chat-attachments .chat-attach-label')).toHaveText(name);
  await page.locator('#new-chat-input').fill('Review the original input.');
  await page.locator('#new-chat-send-btn').click();
  const history = page.locator('#chat-history');
  await expect(history.locator('.chat-message.assistant')).toContainText('Hello from the local E2E model.', { timeout: 30_000 });
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 30_000 });
  const cid = await page.evaluate<string>('currentCid');
  const original = history.locator('.chat-message.user').first();
  await expect(original.getByRole('button', { name, exact: true })).toBeVisible();

  const lookup = (fileName: string) => app.invoke<AttachmentPath>('attachments.absPath', { cid, name: fileName });
  const originalFile = await lookup(name);
  expect(originalFile.ok).toBe(true);
  // Simulate removing the old file in Finder while preserving the sent message.
  unlinkSync(originalFile.path);
  expect((await lookup(name)).ok).toBe(false);
  const replacement = 'Replacement input with revised information.';
  await app.selectFilesOnNextDialog([app.createFixtureFile(name, replacement)]);
  await page.locator('#chat-attach-btn').click();
  await expect(page.locator('#chat-attachments .chat-attach-label')).toHaveCount(1);
  await expect(page.locator('#chat-attachments .is-uploading')).toHaveCount(0);

  const pending = await app.invoke<AttachmentList>('conversations.attachments.list', { cid });
  expect({ oldAvailable: (await lookup(name)).ok, pending: pending.items.length })
    .toEqual({ oldAvailable: false, pending: 1 });
  const newName = pending.items[0].name;
  expect(newName).not.toBe(name);
  const newFile = await lookup(newName);
  expect(readFileSync(newFile.path, 'utf8')).toBe(replacement);

  await original.hover();
  await original.locator('.bubble-quote-btn').click();
  await expect(page.locator('#chat-quote-preview')).toContainText('Review the original input.');
  const requestCount = app.modelRequests.length;
  const input = page.locator('#chat-input');
  await input.fill('Review the new file and distinguish it from the quoted attachment.');
  await input.press('Enter');
  await expect.poll(() => app.modelRequests.length).toBeGreaterThan(requestCount);
  const requests = app.modelRequests.slice(requestCount);
  const sentText = requests.flatMap(request => Array.isArray(request.messages) ? request.messages : [])
    .map(message => JSON.stringify(message)).find(message => message?.includes('<referenced-messages>'));
  expect(sentText).toBeTruthy();
  const originalQuote = sentText!.split('<referenced-messages>')[1].split('</referenced-messages>')[0];
  expect(originalQuote).toContain(name);
  expect(originalQuote).toContain('unavailable');
  expect(originalQuote).not.toContain(newName);
  expect(sentText).toContain(newName);
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/, { timeout: 30_000 });
});

test('keeps a confirmed attachment during a temporary inventory read failure', async ({ orkas: app }) => {
  const page = app.page!;
  const name = 'unsent-review.txt';
  const { conversation: { conversation_id: cid } } = await app.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Attachment inventory read' },
  );
  const result = await app.invoke<{ ok: boolean }>('conversations.attachments.upload', {
    cid, name, data: Buffer.from('Fixture draft contents.').toString('base64'),
  });
  expect(result.ok).toBe(true);
  const attached = await app.invoke<AttachmentPath>('attachments.absPath', { cid, name });
  expect(attached.ok).toBe(true);
  await page.evaluate(async cid => {
    const win = window as any;
    await win.loadConversations();
    await win.setView('conversation', cid);
  }, cid);
  const panel = page.locator('#conversation-info-panel');
  if (await panel.isHidden()) await page.locator('#conversation-info-toggle').click();
  await panel.locator('[data-info-tab="attachments"]').click();
  const row = panel.locator('.ci-attach-row', { hasText: name });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'More' }).click();
  const preview = await app.openPreview(() => page.getByRole('menuitem', { name: 'Open', exact: true }).click());
  await expect(preview.locator('.chat-file-viewer')).toContainText('Fixture draft contents.');
  await app.closePreview(preview);

  await app.electronApp!.evaluate(({ ipcMain }, { cid, directory }) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    const fs = req('node:fs');
    const sync = req('node:module').syncBuiltinESMExports;
    const handler = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
    ipcMain.removeHandler('orkas.invoke');
    ipcMain.handle('orkas.invoke', async (event, packet) => {
      if (packet.channel !== 'conversations.attachments.list' || packet.payload?.cid !== cid || packet.payload?.scope !== 'all') {
        return handler(event, packet);
      }
      ipcMain.removeHandler('orkas.invoke');
      ipcMain.handle('orkas.invoke', handler);
      const read = fs.readdirSync;
      fs.readdirSync = (target: string, ...args: unknown[]) => {
        if (target === directory) throw Object.assign(new Error('Controlled inventory read failure'), { code: 'EIO' });
        return read(target, ...args);
      };
      sync();
      try { return await handler(event, packet); }
      finally { fs.readdirSync = read; sync(); }
    });
  }, { cid, directory: path.dirname(attached.path) });

  await page.evaluate(async cid => (window as any).ConversationInfo.refreshAttachments(cid), cid);
  await expect(row).toBeVisible();
  const retry = panel.locator('[data-ci-retry-attachments]');
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(retry).toHaveCount(0);
  unlinkSync(attached.path);
  await page.evaluate(async cid => (window as any).ConversationInfo.refreshAttachments(cid), cid);
  await expect(row).toHaveCount(0);
});

test('keeps the last selected attachment in the native preview after an older file check finishes', async ({ orkas }, info) => {
  const page = orkas.page!;
  const { conversation: { conversation_id: cid } } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Compare two attachments' },
  );
  const first = { name: 'draft-notes.txt', text: 'Draft numbers for internal review.' };
  const latest = { name: 'approved-notes.txt', text: 'Approved numbers for the client.' };
  for (const file of [first, latest]) {
    const uploaded = await orkas.invoke<{ ok: boolean }>('conversations.attachments.upload', {
      cid, name: file.name, data: Buffer.from(file.text).toString('base64'),
    });
    expect(uploaded.ok).toBe(true);
  }
  const source = await orkas.invoke<AttachmentPath>('attachments.absPath', { cid, name: first.name });
  expect(source.ok).toBe(true);
  await orkas.electronApp!.evaluate(({ ipcMain }, target) => {
    const handler = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
    ipcMain.removeHandler('orkas.invoke');
    ipcMain.handle('orkas.invoke', async (event, request) => {
      const response = await handler(event, request);
      if (request.channel === 'workspace.statPath' && request.payload?.path === target) {
        ipcMain.removeHandler('orkas.invoke');
        ipcMain.handle('orkas.invoke', handler);
        await new Promise<void>(resolve => { (globalThis as any).releaseFirstAttachmentCheck = resolve; });
      }
      return response;
    });
  }, source.path);
  await page.evaluate(async cid => {
    const win = window as any;
    const open = win.openChatFileViewer;
    win.attachmentPreviewResults = [];
    win.openChatFileViewer = async (...args: any[]) => {
      const result = await open(...args);
      win.attachmentPreviewResults.push({ name: args[1], opened: !!result?.ok });
      return result;
    };
    await win.setLang('en');
    await win.loadConversations();
    await win.setView('conversation', cid);
  }, cid);
  const panel = page.locator('#conversation-info-panel');
  if (await panel.isHidden()) await page.locator('#conversation-info-toggle').click();
  await panel.locator('[data-info-tab="attachments"]').click();
  const clickFile = (name: string) => panel.getByRole('button', { name, exact: true }).click();
  await clickFile(first.name);
  await expect.poll(() => orkas.electronApp!.evaluate(() => typeof (globalThis as any).releaseFirstAttachmentCheck))
    .toBe('function');
  const preview = await orkas.openPreview(() => clickFile(latest.name));
  const body = preview.locator('.chat-file-viewer-body');
  await expect(preview).toHaveTitle(latest.name);
  await expect(body).toContainText(latest.text);

  await orkas.electronApp!.evaluate(() => (globalThis as any).releaseFirstAttachmentCheck());
  const firstResult = () => page.evaluate(name => (window as any).attachmentPreviewResults.find((result: any) => result.name === name), first.name);
  await expect.poll(firstResult).toBeDefined();
  // On a regression the older open is accepted asynchronously. Wait for its
  // resulting paint so the content assertion sees the replacement.
  if ((await firstResult()).opened) await expect(preview).toHaveTitle(first.name);
  await expect(body).toContainText(latest.text);
  await expect(preview).toHaveTitle(latest.name);
  await preview.screenshot({ path: info.outputPath('last-attachment-preview.png') });

  await clickFile(first.name);
  await expect(body).toContainText(first.text);
  await expect(preview).toHaveTitle(first.name);
  await orkas.closePreview(preview);
});

test('shows a regenerated report without reviving the deleted file from an old scan', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const name = 'weekly-report.txt';
  const original = 'Original forecast is 100.';
  const revision = 'Updated forecast is 150.';
  const configureModel = (version: string, content: string) => {
    app.setModelRequestScript((request, tools) => {
      const writeId = 'write-report-' + version;
      if (!tools.has('write_file')) {
        return { calls: [{ callId: 'load-output-' + version, name: 'tool_load', args: { groups: ['workspace.write.output'] } }] };
      }
      const messages = request.messages as Array<{ role: string; tool_call_id?: string }>;
      if (!messages.some(row => row.role === 'tool' && row.tool_call_id === writeId)) {
        return { calls: [{ callId: writeId, name: 'write_file', args: { path: name, content } }] };
      }
      return { text: 'The ' + version + ' report is ready.' };
    });
  };
  configureModel('original', original);
  await page.locator('#new-chat-input').fill('Create the original weekly report.');
  await page.locator('#new-chat-send-btn').click();
  const history = page.locator('#chat-history');
  await expect(history).toContainText('The original report is ready.', { timeout: 30_000 });
  const cid = await page.evaluate<string>('currentCid');
  await waitForTaskSettlement(app, cid);
  const list = () => app.invoke<{ root: string; items: Array<{ name: string }> }>('conversations.files.list', { cid });
  const { root } = await list();
  const file = path.join(root, name);
  expect(readFileSync(file, 'utf8')).toBe(original);
  const panel = page.locator('#conversation-info-panel');
  if (await panel.isHidden()) await page.locator('#conversation-info-toggle').click();
  await panel.locator('[data-info-tab="files"]').click();
  const row = panel.locator('.conversation-info-file', { hasText: name });
  await expect(row).toBeVisible();
  // Hold one real pre-delete scan and make the post-delete refresh incomplete.
  await page.evaluate(cid => {
    const win = window as any;
    const fetch = win.apiFetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const state: any = { release, oldCaptured: false };
    win.__taskFileRefreshTest = state;
    let first = true;
    win.apiFetch = async (url: string, ...args: unknown[]) => {
      if (url !== '/api/conversations/' + cid + '/files') return fetch(url, ...args);
      if (!first) return new Response(JSON.stringify({ ok: true, items: [], readIncomplete: true }));
      first = false;
      const response = await fetch(url, ...args);
      state.oldCaptured = true;
      await gate;
      return response;
    };
    state.oldRefresh = win.ConversationInfo.refreshFiles(cid, { silent: true });
    state.finish = async () => { release(); await state.oldRefresh; win.apiFetch = fetch; };
  }, cid);
  try {
    await expect.poll(() => page.evaluate(() => (window as any).__taskFileRefreshTest.oldCaptured)).toBe(true);
    await row.hover();
    await row.locator('[data-file-menu]').click();
    await page.locator('#conversation-info-file-menu [data-action="delete"]').click();
    await page.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
    await expect(row).toHaveCount(0);
    await expect(panel.locator('[data-ci-retry-files]')).toBeVisible();
  } finally {
    await page.evaluate(() => (window as any).__taskFileRefreshTest.finish());
  }
  await expect(row).toHaveCount(0);
  expect((await list()).items).toHaveLength(0);

  configureModel('updated', revision);
  const input = page.locator('#chat-input');
  await input.fill('Regenerate the report using the updated forecast.');
  await input.press('Enter');
  await expect(history).toContainText('The updated report is ready.', { timeout: 30_000 });
  await waitForTaskSettlement(app, cid);
  expect(readFileSync(file, 'utf8')).toBe(revision);
  expect((await list()).items).toContainEqual(expect.objectContaining({ name }));
  await page.evaluate(async cid => (window as any).ConversationInfo.refreshFiles(cid), cid);
  await expect(row).toBeVisible({ timeout: 3_000 });
  const preview = await app.openPreview(() => row.click());
  await expect(preview.locator('.chat-file-viewer')).toContainText(revision);
  await app.closePreview(preview);
});
