import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { openSidebarEntry, expect, OrkasTestApp, test as base } from './fixtures/orkas';
import { installNonModelLibraryEmbedding } from './fixtures/project-library-embedding';

const test = base.extend<{ visibleOrkas: OrkasTestApp }>({
  // Chromium's clipboard write needs a focused desktop preview.
  visibleOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { nativeWindowVisible: true });
    try {
      await app.launch();
      await use(app);
    } finally {
      await app.dispose();
    }
  },
});

for (const operation of ['update', 'delete'] as const) {
  test(`saving an open task draft after a disk ${operation} preserves both user actions`, async ({ visibleOrkas: orkas }, info) => {
    const page = orkas.page!;
    const ext = operation === 'update' ? 'md' : 'txt';
    const action = ext === 'md' ? 'mve' : 'tve';
    const name = `report.${ext}`;
    const created = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', { title: 'Review a delivered report' });
    const cid = created.conversation.conversation_id;
    const { root } = await orkas.invoke<{ root: string }>('conversations.files.list', { cid });
    mkdirSync(root, { recursive: true });
    const file = path.join(root, name);
    const original = 'First report\n';
    const newer = 'Final report\n';
    const draft = 'My unsaved report\n';
    const stamp = new Date('2026-01-01T00:00:00Z');
    writeFileSync(file, original);
    utimesSync(file, stamp, stamp);
    appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`), JSON.stringify({
      id: 'report-delivery', from: 'commander', to: ['user'], ts: new Date().toISOString(),
      text: 'The report is ready.', produced: [file],
    }) + '\n');
    await page.evaluate(async id => {
      await (window as any).loadConversations();
      await (window as any).setView('conversation', id);
    }, cid);
    const panel = page.locator('#conversation-info-panel');
    const row = panel.locator('.conversation-info-file', { hasText: name });
    if (operation === 'delete') {
      if (await panel.isHidden()) await page.locator('#conversation-info-toggle').click();
      await panel.locator('[data-info-tab="files"]').click();
      await expect(row).toBeVisible();
    }
    const chip = page.locator('#chat-history').getByRole('button', { name, exact: true });
    const preview = await orkas.openPreview(() => chip.click());
    await expect(preview.locator('.chat-file-viewer')).toContainText(original.trim());
    await preview.locator(`[data-${action}-action="edit"]`).click();
    const editor = preview.locator(`[data-${action}-textarea]`);
    await editor.fill(draft);

    if (operation === 'update') {
      writeFileSync(file, newer);
      utimesSync(file, stamp, stamp);
    } else {
      await row.hover();
      await row.locator('[data-file-menu]').click();
      await page.locator('#conversation-info-file-menu [data-action="delete"]').click();
      await page.locator('.ui-dialog-overlay:visible [data-act="ok"]').click();
      await expect(row).toHaveCount(0);
      expect(existsSync(file)).toBe(false);
    }
    await preview.locator(`[data-${action}-action="save"]`).click();
    const dialog = preview.locator('.ui-dialog-overlay:visible');
    await expect.poll(async () => await dialog.isVisible() || !(await editor.isVisible())).toBe(true);
    if (operation === 'update') expect(readFileSync(file, 'utf8')).toBe(newer);
    else expect(existsSync(file)).toBe(false);

    await expect(dialog).toBeVisible();
    await expect(editor).toHaveValue(draft);
    await preview.screenshot({ path: info.outputPath('save-conflict.png') });
    await dialog.locator('[data-act="ok"]').click();
    await expect(dialog).toHaveCount(0);
    const copied = await orkas.electronApp!.evaluate(({ clipboard }) => clipboard.readText());
    const copiedDraft = process.platform === 'win32' ? copied.replace(/\r\n/g, '\n') : copied;
    expect(copiedDraft).toBe(draft);
    await expect(editor).toHaveValue(draft);
    if (operation === 'update') {
      await chip.click();
      await dialog.locator('[data-act="ok"]').click();
      await expect(preview.locator('.chat-file-viewer')).toContainText(newer.trim());
    } else {
      await preview.locator('[data-tve-action="cancel"]').click();
    }
  });
}

test('returning to a Library draft after another write preserves the draft and the newer document', async ({ orkas }) => {
  await installNonModelLibraryEmbedding(orkas, ['report']);
  const page = orkas.page!;
  const name = 'draft.md';
  const contentRoot = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'contexts');
  const original = '# Original report';
  const newer = '# Approved report';
  const draft = '# My unsaved report';
  await orkas.invoke('contexts.write', { path: name, content: original });
  await orkas.invoke('contexts.write', { path: 'other.md', content: '# Other' });
  await openSidebarEntry(page, '#contexts-btn');
  const open = (filename: string) => page.locator(`.ctx-tree-wrap[data-path="${filename}"] .skill-tree-file`).click();
  await open(name);
  await page.locator('[data-mve-action="edit"]').click();
  const editor = page.locator('[data-mve-textarea]');
  await editor.fill(draft);
  await open('other.md');
  await expect(editor).toHaveCount(0);

  await orkas.invoke('contexts.write', { path: name, content: newer });
  await open(name);
  await expect(editor).toHaveValue(draft);
  await page.locator('[data-mve-action="save"]').click();
  const dialog = page.locator('.ui-dialog-overlay:visible');
  await expect.poll(async () => await dialog.isVisible() || !(await editor.isVisible())).toBe(true);
  expect(readFileSync(path.join(contentRoot, name), 'utf8')).toBe(newer);
  await dialog.locator('[data-act="cancel"]').click();
  await expect(editor).toHaveValue(draft);
  await page.locator('[data-mve-action="cancel"]').click();
  await expect(page.getByRole('heading', { name: 'Approved report' })).toBeVisible();
  await page.locator('[data-mve-action="edit"]').click();
  const reviewed = '# Approved report\n\nReviewed by author.';
  await editor.fill(reviewed);
  await page.locator('[data-mve-action="save"]').click();
  await expect(editor).not.toBeVisible();
  expect(readFileSync(path.join(contentRoot, name), 'utf8')).toBe(reviewed);
});

test('a stale task checkbox in the project Library cannot replace a newer document', async ({ orkas }) => {
  await installNonModelLibraryEmbedding(orkas, ['report']);
  const page = orkas.page!;
  const name = 'review.md';
  const original = '# Report\n\n- [ ] Review the report\n';
  const newer = original + '\nThe reviewer added this paragraph.\n';
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Release report' });
  const projectId = project.project_id;
  const file = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'projects', projectId, 'contexts', name);
  await orkas.invoke('projects.files.createText', { projectId, name });
  writeFileSync(file, original);
  await page.evaluate(async id => { await (window as any).setView('project', id); }, projectId);
  await page.locator('[data-project-side-tabs="resources"] [data-project-side-tab="files"]').click();
  await page.locator(`.project-file-row[data-project-file="${name}"]`).click();
  const checkbox = page.locator('#project-library-viewer-wrap').getByRole('checkbox');
  await expect(checkbox).toBeEnabled();

  writeFileSync(file, newer);
  await checkbox.click();
  const dialog = page.locator('.ui-dialog-overlay:visible');
  await expect.poll(() => dialog.isVisible().then(visible => visible || readFileSync(file, 'utf8') !== newer)).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe(newer);
  await dialog.locator('[data-act="ok"]').click();
  await expect(checkbox).not.toBeChecked();
});

test('adding a report from its preview accounts for the edits shown', async ({ orkas }, info) => {
  await installNonModelLibraryEmbedding(orkas, ['report']);
  const page = orkas.page!;
  const name = 'report.md';
  const before = '# First report\n\nThe original figure is 100.';
  const draft = '# Revised report\n\nThe corrected figure is 150.';
  const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>('conversations.create', {
    title: 'Review and archive a report',
  });
  const cid = conversation.conversation_id;
  const { root } = await orkas.invoke<{ root: string }>('conversations.files.list', { cid });
  mkdirSync(root, { recursive: true });
  const output = path.join(root, name);
  const library = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'contexts');
  writeFileSync(output, before);
  appendFileSync(path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', cid + '.jsonl'), JSON.stringify({
    id: 'report-delivery', from: 'commander', to: ['user'], ts: new Date().toISOString(),
    text: 'The report is ready.', produced: [output],
  }) + '\n');
  await page.evaluate(async id => {
    await (window as any).loadConversations();
    await (window as any).setView('conversation', id);
  }, cid);
  const preview = await orkas.openPreview(() => page.locator('#chat-history').getByRole('button', { name, exact: true }).click());
  await expect(preview.getByRole('heading', { name: 'First report' })).toBeVisible();
  await preview.locator('[data-mve-action="edit"]').click();
  const editor = preview.locator('[data-mve-textarea]');
  await editor.fill(draft);
  const add = preview.locator('.chat-file-viewer-add-library');
  const warning = preview.locator('.ui-dialog-overlay:visible');
  const archived = path.join(library, name);
  await add.click();
  await expect.poll(async () => (await warning.isVisible()) || existsSync(archived)).toBe(true);
  expect(existsSync(archived)).toBe(false);
  await expect(warning).toContainText(/save.*library|保存.*资料库/i);
  await expect(editor).toHaveValue(draft);
  expect(readFileSync(output, 'utf8')).toBe(before);
  await preview.screenshot({ path: info.outputPath('save-before-adding.png') });
  await warning.locator('[data-act="ok"]').click();
  await preview.locator('[data-mve-action="save"]').click();
  await expect(preview.getByRole('heading', { name: 'Revised report' })).toBeVisible();
  expect(readFileSync(output, 'utf8')).toBe(draft);
  await expect(add).toBeEnabled();
  await add.click();
  await expect.poll(() => existsSync(archived) ? readFileSync(archived, 'utf8') : null).toBe(draft);
  await expect(add).toBeEnabled();
});
