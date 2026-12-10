import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures/orkas';


test('keeps reports of same-title tasks separate when both directories are assigned before writing', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const create = async () => (await app.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Weekly report' },
  )).conversation.conversation_id;
  const first = await create();
  const second = await create();
  const list = (cid: string) => app.invoke<{ root: string; rootExists: boolean; items: Array<{ name: string }> }>(
    'conversations.files.list', { cid },
  );
  const allocatedFirst = await list(first);
  const allocatedSecond = await list(second);
  expect(allocatedFirst).toMatchObject({ rootExists: false, items: [] });
  expect(allocatedSecond).toMatchObject({ rootExists: false, items: [] });

  mkdirSync(allocatedFirst.root, { recursive: true });
  writeFileSync(path.join(allocatedFirst.root, 'first-task-report.txt'), 'Report for the first task.');
  expect((await list(first)).items).toMatchObject([{ name: 'first-task-report.txt' }]);

  await page.evaluate(async id => {
    await (window as any).loadConversations();
    await (window as any).setView('conversation', id);
  }, second);
  const panel = page.locator('#conversation-info-panel');
  if (await panel.isHidden()) await page.locator('#conversation-info-toggle').click();
  await panel.locator('[data-info-tab="files"]').click();
  await expect(panel).toContainText('No files yet');
  await expect(panel.locator('.conversation-info-file')).toHaveCount(0);
  expect((await list(second)).root).not.toBe(allocatedFirst.root);
});

test('keeps a filed task on its local workspace and scopes a later folder choice to that task', async ({ modelOrkas: app }, info) => {
  // The Windows journey includes a cold relaunch and two persisted tool turns.
  if (process.platform === 'win32') test.setTimeout(120_000);
  let page = app.page!;
  const projectName = 'Weekly operations';
  const personalRoot = path.join(app.root, 'Personal-workspace');
  const projectRoot = path.join(app.root, 'Project-workspace');
  const selectedRoot = path.join(app.root, 'Selected-workspace');
  mkdirSync(personalRoot);
  mkdirSync(projectRoot);
  mkdirSync(path.join(selectedRoot, 'weekly-report'), { recursive: true });
  writeFileSync(path.join(selectedRoot, 'weekly-report', 'neighbor.txt'), 'Another local task.');
  const { project: { project_id: projectId } } = await app.invoke<{ project: { project_id: string } }>(
    'projects.create', { name: projectName },
  );
  expect(await app.invoke('workspace.set', { path: personalRoot })).toMatchObject({ ok: true });
  expect(await app.invoke('workspace.set', { path: projectRoot, projectId })).toMatchObject({ ok: true });
  const create = async (pid?: string) => (await app.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Weekly report', ...(pid ? { projectId: pid } : {}) },
  )).conversation.conversation_id;
  const cid = await create();
  const residentCid = await create(projectId);
  const list = (id: string) => app.invoke<{ root: string; items: Array<{ name: string }> }>('conversations.files.list', { cid: id });
  const original = (await list(cid)).root;
  const resident = (await list(residentCid)).root;
  expect(path.dirname(original)).toBe(personalRoot);
  expect(path.dirname(resident)).toBe(projectRoot);
  mkdirSync(original);
  mkdirSync(resident);
  const personalReport = 'Original personal task report.';
  const projectReport = 'Separate project task report.';
  writeFileSync(path.join(original, 'report.txt'), personalReport);
  writeFileSync(path.join(original, 'personal-notes.txt'), 'Personal notes.');
  writeFileSync(path.join(resident, 'report.txt'), projectReport);
  writeFileSync(path.join(resident, 'project-notes.txt'), 'Project notes.');
  const names = (items: Array<{ name: string }>) => items.map(item => item.name).sort();
  expect(names((await list(cid)).items)).toEqual(['personal-notes.txt', 'report.txt']);

  const openTask = () => page.evaluate(async id => {
    const host = window as any;
    await host.loadProjects(true);
    await host.loadConversations();
    await host.setView('conversation', id);
  }, cid);
  await openTask();
  const chip = () => page.locator('#panel-conversation .workspace-chip');
  await expect(chip().locator('.workspace-chip-label')).toHaveText('Personal-workspace');
  const row = page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`);
  await row.hover();
  await row.locator('.conv-item-menu').click();
  await page.locator('#conversation-action-menu [data-action="to-project"]').click();
  const picker = page.locator('#conv-project-picker-overlay');
  await picker.locator('.conv-project-pick-row', { hasText: projectName }).click();
  await picker.locator('[data-act="ok"]').click();
  await expect(row).toHaveCount(0);
  await expect.poll(async () => (await app.invoke<{ conversations: Array<{ conversation_id: string; project_id?: string }> }>(
    'conversations.list',
  )).conversations.find(item => item.conversation_id === cid)?.project_id).toBe(projectId);
  expect(await list(cid)).toMatchObject({ root: original });
  await expect(chip()).toHaveAttribute('title', personalRoot);

  page = await app.relaunch();
  await openTask();
  await expect(chip().locator('.workspace-chip-label')).toHaveText('Personal-workspace');
  const panel = page.locator('#conversation-info-panel');
  if (!(await panel.isVisible())) await page.locator('#conversation-info-toggle').click();
  await expect(panel.locator('.conversation-info-file', { hasText: 'personal-notes.txt' })).toBeVisible();
  await expect(panel.locator('.conversation-info-file', { hasText: 'project-notes.txt' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('file-panel-after-filing.png') });

  const marker = 'Read report for this task.';
  const callId = 'filed-workspace-read';
  const writeMarker = 'Write follow-up in the selected workspace.';
  const writeId = 'filed-workspace-write';
  const followup = 'Follow-up for the original task.';
  let receiptText = '';
  app.setModelRequestScript((request, tools) => {
    const messages = request.messages as Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    const content = messages.slice().reverse().find(message => message.role === 'user')?.content;
    const input = typeof content === 'string' ? content : JSON.stringify(content ?? '');
    if (input.includes(writeMarker)) {
      if (messages.some(message => message.role === 'tool' && message.tool_call_id === writeId)) {
        return { text: 'Finished writing the follow-up.' };
      }
      if (!tools.has('write_file')) {
        return { calls: [{ callId: 'load-file-writer', name: 'tool_load', args: { groups: ['workspace.write.output'] } }] };
      }
      return { calls: [{ callId: writeId, name: 'write_file', args: { path: 'follow-up.txt', content: followup } }] };
    }
    if (!input.includes(marker)) return undefined;
    const receipt = messages.find(message => message.role === 'tool' && message.tool_call_id === callId);
    if (!receipt) return { calls: [{ callId, name: 'read_files', args: { paths: [{ path: 'report.txt' }] } }] };
    receiptText = JSON.stringify(receipt.content);
    return { text: 'Finished reading the report.' };
  });
  await page.locator('#chat-input').fill(marker);
  await page.locator('#chat-send-btn').click();
  await expect.poll(() => receiptText, { timeout: 20_000 }).toContain(personalReport);
  expect(receiptText).not.toContain(projectReport);
  await expect(page.locator('#chat-history .chat-message.assistant').last()).toContainText('Finished reading the report.');
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);

  // Use the production native-picker result path with a deterministic folder.
  expect(await app.invoke('workspace.set', { cid, path: selectedRoot })).toMatchObject({ ok: true });
  const switched = await list(cid);
  expect(path.dirname(switched.root)).toBe(selectedRoot);
  expect(switched.root).not.toBe(path.join(selectedRoot, 'weekly-report'));
  expect(switched.items).toEqual([]);
  expect(await list(residentCid)).toMatchObject({ root: resident });
  expect(await app.invoke('workspace.getInfo')).toMatchObject({ currentPath: personalRoot });
  expect(await app.invoke('workspace.getInfo', { projectId })).toMatchObject({ currentPath: projectRoot });
  await page.evaluate(() => (window as any).refreshWorkspaceChip());
  await expect(chip().locator('.workspace-chip-label')).toHaveText('Selected-workspace');

  await page.locator('#chat-input').fill(writeMarker);
  await page.locator('#chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant').last()).toContainText('Finished writing the follow-up.');
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  expect(readFileSync(path.join(switched.root, 'follow-up.txt'), 'utf8')).toBe(followup);
  expect(names((await list(residentCid)).items)).toEqual(['project-notes.txt', 'report.txt']);
  expect(names((await list(cid)).items)).toContain('follow-up.txt');

  expect(await app.invoke('conversations.moveOut', { cid })).toMatchObject({ ok: true, conversation: { project_id: '' } });
  expect(await list(cid)).toMatchObject({ root: switched.root });
  expect(await app.invoke('workspace.getInfo', { cid })).toMatchObject({ currentPath: selectedRoot });
  await openTask();
  await chip().click();
  await page.locator('#workspace-menu .workspace-menu-item[title]').filter({ hasText: 'Personal-workspace' }).click();
  await expect(chip().locator('.workspace-chip-label')).toHaveText('Personal-workspace');
  expect(await list(cid)).toMatchObject({ root: original });
  expect(readFileSync(path.join(original, 'report.txt'), 'utf8')).toBe(personalReport);
  expect(readFileSync(path.join(resident, 'report.txt'), 'utf8')).toBe(projectReport);
});
