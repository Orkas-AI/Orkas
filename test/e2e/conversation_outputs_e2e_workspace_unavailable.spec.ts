import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures/orkas';


test('an unavailable project workspace keeps same-title tasks separate and returns a tool error', async ({ modelOrkas: orkas }, info) => {
  const page = orkas.page!;
  const globalRoot = path.join(orkas.root, 'General-workspace');
  const projectRoot = path.join(orkas.root, 'Project-workspace');
  const offline = path.join(orkas.root, 'Detached-project-workspace');
  mkdirSync(globalRoot); mkdirSync(projectRoot);
  const { project } = await orkas.invoke<{ project: { project_id: string } }>('projects.create', { name: 'Quarterly planning' });
  const projectId = project.project_id;
  expect(await orkas.invoke('workspace.set', { path: globalRoot })).toMatchObject({ ok: true });
  expect(await orkas.invoke('workspace.set', { path: projectRoot, projectId })).toMatchObject({ ok: true });
  const create = async (pid?: string) => (await orkas.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { ...(pid ? { projectId: pid } : {}), title: 'Weekly report' },
  )).conversation.conversation_id;
  const globalCid = await create();
  const projectCid = await create(projectId);
  expect(projectCid).not.toBe(globalCid);
  const list = (cid: string) => orkas.invoke<{ root: string; rootExists: boolean | null; readIncomplete?: boolean; items: Array<{ path: string; name: string }> }>('conversations.files.list', { cid });
  const globalBefore = (await list(globalCid)).root;
  const projectBefore = (await list(projectCid)).root;
  expect(path.dirname(globalBefore)).toBe(globalRoot);
  expect(path.dirname(projectBefore)).toBe(projectRoot);
  mkdirSync(globalBefore); mkdirSync(projectBefore);
  const generalReport = path.join(globalBefore, 'general-source.txt');
  const projectReport = path.join(projectBefore, 'project-source.txt');
  writeFileSync(generalReport, 'General task report, bytes confirmed.');
  writeFileSync(projectReport, 'Project task report, bytes confirmed.');

  await page.evaluate(async id => {
    const win = window as any;
    await win.setLang('en');
    await win.loadProjects(true);
    await win.loadConversations();
    await win.setView('conversation', id);
  }, projectCid);
  await page.locator('#conversation-info-toggle').click();
  const panel = page.locator('#conversation-info-panel');
  const row = (name: string) => panel.locator('.conversation-info-file', { hasText: name });
  await expect(row('project-source.txt')).toBeVisible();
  await expect(row('general-source.txt')).toHaveCount(0);
  const chip = page.locator('#panel-conversation .workspace-chip');
  await expect(chip.locator('.workspace-chip-label')).toHaveText('Project-workspace');
  await page.screenshot({ path: info.outputPath('before-project-directory-detaches.png') });

  const marker = 'Workspace continuity fixture';
  const writeName = 'project-followup.txt';
  const followup = 'Follow-up bytes from the project task.';
  const send = async (message: string) => {
    const button = page.locator('#chat-send-btn');
    await expect(button).not.toHaveClass(/\bstreaming\b/);
    await page.locator('#chat-input').fill(message);
    await button.click();
    await expect(page.locator('#chat-history .chat-message.user').last()).toContainText(message);
  };
  const replies = page.locator('#chat-history .chat-message.assistant [data-role="final"]');
  let readResult: string | undefined;
  let writeResult: string | undefined;
  orkas.setModelRequestScript((request, tools) => {
    const messages = request.messages as Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    const userMessage = messages.slice().reverse().find(m => m.role === 'user');
    const input = userMessage?.content;
    const content = Array.isArray(input)
      ? input.map((part: { text?: unknown }) => String(part?.text ?? '')).join('')
      : String(input ?? '');
    if (!content.includes(marker)) return undefined;
    if (content.includes('text only')) return { text: 'I can continue the conversation.' };
    const callId = content.includes('after reconnect') ? 'workspace-restored' : 'workspace-followup';
    const readId = `${callId}-read`;
    const readReceipt = messages.find(m => m.role === 'tool' && m.tool_call_id === readId);
    if (!readReceipt) {
      return { calls: [{ callId: readId, name: 'read_files', args: { paths: [{ path: 'project-source.txt' }] } }] };
    }
    readResult = JSON.stringify(readReceipt.content);
    const receipt = messages.find(m => m.role === 'tool' && m.tool_call_id === callId);
    if (receipt) {
      writeResult = JSON.stringify(receipt.content);
      return { text: writeResult.includes('E_WORKSPACE_UNAVAILABLE')
        ? 'Reconnect the project workspace so I can save the report.'
        : 'I saved the follow-up report.' };
    }
    if (!tools.has('write_file')) {
      return { calls: [{ callId: `load-${callId}`, name: 'tool_load', args: { groups: ['workspace.write.output'] } }] };
    }
    return { calls: [{ callId, name: 'write_file', args: { path: writeName, content: followup } }] };
  });

  renameSync(projectRoot, offline);
  try {
    expect(await orkas.invoke('workspace.getInfo', { cid: projectCid }))
      .toMatchObject({ ok: true, currentPath: projectRoot, projectId });
    expect(await list(projectCid)).toMatchObject({
      root: projectBefore, rootExists: null, readIncomplete: true, items: [],
    });
    await page.evaluate(id => (window as any).ConversationInfo.refreshFiles(id, { silent: true }), projectCid);
    await expect(panel.getByRole('status')).toHaveText('Could not load the full file list.');
    await expect(row('general-source.txt')).toHaveCount(0);
    await expect(row('project-source.txt')).toBeVisible();
    await expect(chip.locator('.workspace-chip-label')).toHaveText('Project-workspace');

    await send(marker + ' text only');
    await expect(replies.last()).toHaveText('I can continue the conversation.');
    await send(marker);
    await expect.poll(() => writeResult, { timeout: 15000 }).toContain('E_WORKSPACE_UNAVAILABLE');
    expect(readResult).toContain('E_WORKSPACE_UNAVAILABLE');
    await expect(replies.last()).toHaveText('Reconnect the project workspace so I can save the report.');
    await page.screenshot({ path: info.outputPath('unavailable-workspace-tool-reply.png') });
    expect(existsSync(path.join(globalBefore, writeName))).toBe(false);
    expect(existsSync(projectRoot)).toBe(false);
  } finally {
    renameSync(offline, projectRoot);
  }

  expect(await list(projectCid)).toMatchObject({
    root: projectBefore, items: [expect.objectContaining({ path: projectReport })],
  });
  expect(readFileSync(projectReport, 'utf8')).toBe('Project task report, bytes confirmed.');
  expect(readFileSync(generalReport, 'utf8')).toBe('General task report, bytes confirmed.');
  expect((await list(globalCid)).items.map(item => item.name)).toEqual(['general-source.txt']);
  await send(marker + ' after reconnect');
  await expect.poll(() => existsSync(path.join(projectBefore, writeName)), { timeout: 15000 }).toBe(true);
  await expect(replies.last()).toHaveText('I saved the follow-up report.');
  expect(readResult).toContain('Project task report, bytes confirmed.');
  expect(readFileSync(path.join(projectBefore, writeName), 'utf8')).toBe(followup);
});
