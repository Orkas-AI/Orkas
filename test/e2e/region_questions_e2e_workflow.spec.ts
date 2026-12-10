import { expect, test } from './fixtures/orkas';
import { drawRegion } from './fixtures/region-pointer';
import { installNonModelLibraryEmbedding } from './fixtures/project-library-embedding';
import { readFileSync, existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { killProcessTree } from '../../src/core-agent/src/sandbox/executor';
import { makeMinimalDocx } from '../fixtures/make-minimal-docx';


test('task menus offer saved questions only for the task that has them', async ({ orkas: app }, info) => {
  const main = app.page!;
  const task = (await app.invoke<any>('conversations.create', { title: 'Task with a question' })).conversation;
  const other = (await app.invoke<any>('conversations.create', { title: 'Task without questions' })).conversation;
  const cid = task.conversation_id;
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 500]);
  const upload = await app.invoke<any>('conversations.attachments.upload', {
    cid, name: 'menu-question.pdf', data: Buffer.from(await pdf.save()).toString('base64'),
  });
  const { path: sourcePath } = await app.invoke<any>('attachments.absPath', { cid, name: upload.info.name });
  const { source } = await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: sourcePath });
  const { page } = await app.invoke<any>('regionQuestions.call', { action: 'page', source, page: 1 });
  await main.evaluate(async id => {
    const app = window as any;
    app.setLang('en');
    await app.loadConversations();
    await app.setView('conversation', id);
  }, cid);
  await expect(main.locator('#chat-header-title')).toHaveText(task.title);

  const menu = main.locator('#conversation-action-menu');
  const savedQuestions = menu.getByRole('menuitem', { name: 'Saved questions', exact: true });
  const headerTrigger = main.locator('#chat-header-menu-btn');
  await headerTrigger.click();
  await expect(menu).toBeVisible();
  await expect(savedQuestions).toHaveCount(0);
  await main.keyboard.press('Escape');

  const question = 'What is in the highlighted area?';
  const saved = await app.invoke<any>('regionQuestions.call', { action: 'save', source, revision: 0,
    page: 1, pageHash: page.pageHash, rect: { x: .1, y: .1, width: .3, height: .3 }, question });
  expect(saved.draft.items.map((item: any) => item.question)).toEqual([question]);

  const otherRow = main.locator(`#today-list .conv-item[data-cid="${other.conversation_id}"]`);
  await otherRow.hover();
  await otherRow.locator('.conv-item-menu').click();
  await expect(menu).toBeVisible();
  await expect(savedQuestions).toHaveCount(0);
  await main.keyboard.press('Escape');

  const taskRow = main.locator(`#today-list .conv-item[data-cid="${cid}"]`);
  await taskRow.hover();
  await taskRow.locator('.conv-item-menu').click();
  await expect(savedQuestions).toBeVisible();
  await menu.screenshot({ path: info.outputPath('saved-questions-sidebar-en.png') });
  await main.keyboard.press('Escape');

  await headerTrigger.click();
  await expect(savedQuestions).toBeVisible();
  await savedQuestions.focus();
  await main.keyboard.press('Enter');
  const dialog = main.getByRole('dialog');
  await dialog.getByRole('button', { name: /menu-question\.pdf/ }).click();
  await expect(dialog.getByText(question, { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect.poll(async () => (await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft.items).toHaveLength(0);

  await headerTrigger.click();
  await expect(menu).toBeVisible();
  await expect(savedQuestions).toHaveCount(0);
  await main.keyboard.press('Escape');
  await expect(headerTrigger).toBeFocused();
});

// Real UI, native preview, IPC, document parsing, storage, queue, SDK and
// canonical replies. The existing local HTTP model fixture controls answers;
// this is not a live-provider/semantic-quality or macOS acceptance claim.
// Original raster/sidebar UI cases are replaced by region_questions_inline_e2e_workflow.spec.ts.
test('failed region alone can be retried after native restart without another user message', async ({ modelOrkas: app }, info) => {
  test.setTimeout(240_000);
  let main = app.page!;
  await main.evaluate(() => (window as any).setLang('en'));
  const cid = (await app.invoke<any>('conversations.create', { title: 'Region retry recovery' })).conversation.conversation_id;
  const pdf = await PDFDocument.create(); pdf.addPage([400, 500]);
  const upload = await app.invoke<any>('conversations.attachments.upload', { cid, name: 'retry.pdf', data: Buffer.from(await pdf.save()).toString('base64') });
  const resolved = await app.invoke<any>('attachments.absPath', { cid, name: upload.info.name });
  const { source } = await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: resolved.path });
  const { page } = await app.invoke<any>('regionQuestions.call', { action: 'page', source, page: 1 });
  for (let i = 0; i < 3; i++) {
    const saved = await app.invoke<any>('regionQuestions.call', { action: 'save', source, revision: i,
      page: 1, pageHash: page.pageHash, rect: { x: .1, y: .1, width: .3, height: .3 }, question: `Retry region ${i + 1}` });
    expect(saved.ok).toBe(true);
  }
  // The selected item's HTTP stream loses its terminal event. Other items have
  // normal terminal replies. Match only the last user input, not old context.
  app.setModelRequestScript(request => {
    const rows = Array.isArray(request.input) ? request.input : request.messages;
    const input = Array.isArray(rows) ? rows.filter(row => row?.role === 'user').at(-1) : undefined;
    const text = JSON.stringify(input ?? '');
    const isSecond = text.lastIndexOf('Retry region 2') > Math.max(text.lastIndexOf('Retry region 1'), text.lastIndexOf('Retry region 3'));
    // Remove the original while the first request is running. Later queued
    // items, restart, manual retry and historical selection must use the pin.
    if (existsSync(resolved.path)) unlinkSync(resolved.path);
    return { text: isSecond ? 'Interrupted region answer.' : 'Completed region answer.', truncated: isSecond };
  });
  const { batch: submitted } = await app.invoke<any>('regionQuestions.call', { action: 'submit', source, revision: 3 });
  expect(submitted.id).toBeTruthy();
  const inspect = async () => (await app.invoke<any>('regionQuestions.call', { action: 'batch', cid, batchId: submitted.id })).batch;
  await expect.poll(async () => (await inspect()).items.map((i: any) => i.status), { timeout: 90_000 }).toEqual(['completed', 'failed', 'completed']);
  const before = await inspect();
  const requestsBeforeRestart = app.modelRequests.length;
  main = await app.relaunch();
  await main.evaluate(async cid => {
    const w = window as any; w.setLang('en'); await w.loadConversations(); await w.setView('conversation', cid); await w.loadConversationHistory(cid);
  }, cid);
  expect(app.modelRequests).toHaveLength(requestsBeforeRestart);
  expect((await inspect()).items).toEqual(before.items);
  const bubble = main.locator(`.chat-message[data-msg-id="${submitted.id}"]`);
  const retry = bubble.locator('.region-question-links').getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toHaveCount(1);
  await main.screenshot({ path: info.outputPath('failed-region-before-manual-retry-en.png') });
  await bubble.locator('.region-question-links').getByRole('button', { name: 'Ask about selection 2 · 1', exact: true }).focus();
  await main.keyboard.press('Enter');
  await expect(main.locator('.region-question-highlight.is-target')).toHaveCount(1, { timeout: 30_000 });
  await main.locator('.chat-file-viewer-close').focus();
  await main.keyboard.press('Enter');
  await expect(main.locator('.chat-file-viewer')).not.toHaveClass(/open/);
  expect(await main.evaluate<string>('currentCid')).toBe(cid);
  expect(app.modelRequests).toHaveLength(requestsBeforeRestart);
  app.setModelRequestScript(() => ({ text: 'Recovered failed region only.' }));
  await retry.focus(); await main.keyboard.press('Enter');
  await expect.poll(async () => (await inspect()).items.map((i: any) => i.status), { timeout: 60_000 }).toEqual(['completed', 'completed', 'completed']);
  const after = await inspect();
  expect(after.items[0]).toEqual(before.items[0]); expect(after.items[2]).toEqual(before.items[2]);
  expect(after.items[1].attempts).toBe(before.items[1].attempts + 1);
  expect(after.items[1].region).toEqual(before.items[1].region);
  const history = path.join(app.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
  const rows = readFileSync(history, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  expect(rows.filter(row => row.from === 'user')).toHaveLength(1);
  expect(rows.filter(row => row.region_batch_id)).toHaveLength(1);
});



test('an open editor observes another sender accepting its draft without resurrecting sent items', async ({ modelOrkas: app }) => {
  test.setTimeout(90_000);
  const main = app.page!;
  await main.evaluate(() => (window as any).setLang('en'));
  const cid = (await app.invoke<any>('conversations.create', { title: 'Concurrent draft observation' })).conversation.conversation_id;
  const pdf = await PDFDocument.create(); pdf.addPage([400, 500]);
  const upload = await app.invoke<any>('conversations.attachments.upload', { cid, name: 'observation.pdf', data: Buffer.from(await pdf.save()).toString('base64') });
  const resolved = await app.invoke<any>('attachments.absPath', { cid, name: upload.info.name });
  const { source } = await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: resolved.path });
  const { page } = await app.invoke<any>('regionQuestions.call', { action: 'page', source, page: 1 });
  expect((await app.invoke<any>('regionQuestions.call', { action: 'save', source, revision: 0, page: 1,
    pageHash: page.pageHash, rect: { x: .1, y: .1, width: .3, height: .3 }, question: 'Observe accepted generation' })).ok).toBe(true);
  await main.evaluate(async source => {
    const w = window as any; await w.loadConversations(); await w.setView('conversation', source.conversationId); await w.RegionQuestions.openSource(source);
  }, source);
  await expect(main.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(1);
  // This external IPC submit represents a second authorized sender; the viewer
  // stays mounted and must consume the authoritative next draft generation.
  const result = await app.invoke<any>('regionQuestions.call', { action: 'submit', source, revision: 1 });
  expect(result.batch.acceptance.status).toBe('accepted');
  await expect(main.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(0, { timeout: 12_000 });
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft.items).toHaveLength(0);
  const submit = main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true });
  await expect(submit).toBeVisible();
  await expect(submit).toBeDisabled();
});


test('native concurrent editors preserve pinned history after replacement and reject revoked drafts and deleted conversations', async ({ modelOrkas: app }, info) => {
  test.setTimeout(240_000);
  await installNonModelLibraryEmbedding(app);
  const main = app.page!;
  const en = JSON.parse(readFileSync(path.resolve('src/renderer/locales/en.json'), 'utf8'));
  const unavailable = en['region_questions.unavailable'];
  await main.evaluate(() => (window as any).setLang('en'));
  const { project } = await app.invoke<any>('projects.create', { name: 'Region isolation project' });
  const projectId = project.project_id;
  const a = (await app.invoke<any>('conversations.create', { title: 'Source A', projectId })).conversation.conversation_id;
  const b = (await app.invoke<any>('conversations.create', { title: 'Source B', projectId })).conversation.conversation_id;
  const historyPaths = await app.electronApp!.evaluate((_electron, args) => {
    const layout = (process as any).mainModule.require(args.module);
    return { projectA: layout.conversationMessageFile('account-e2e', args.a, args.projectId),
      globalA: layout.conversationMessageFile('account-e2e', args.a, null),
      projectB: layout.conversationMessageFile('account-e2e', args.b, args.projectId) };
  }, { module: path.resolve('src/main/util/project-layout.ts'), a, b, projectId });
  let historyA = historyPaths.projectA;
  const projectDir = await app.electronApp!.evaluate((_electron, args) =>
    (process as any).mainModule.require(args.module).projectFilesDir('account-e2e', args.projectId),
  { module: path.resolve('src/main/paths.ts'), projectId });
  mkdirSync(projectDir, { recursive: true });
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([400, 500]).drawText('Shared selected content', { x: 50, y: 380, size: 14, font });
  const bytes = Buffer.from(await pdf.save());
  const shared = path.join(projectDir, 'same-name.pdf'), other = path.join(projectDir, 'other.pdf');
  writeFileSync(shared, bytes); writeFileSync(other, bytes);
  const open = async (cid: string, file: string) => {
    const result = await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: file });
    expect(result.ok).toBe(true); return result.source;
  };
  const sourceA = await open(a, shared), sourceB = await open(b, shared), sourceOther = await open(a, other);
  const page = (await app.invoke<any>('regionQuestions.call', { action: 'page', source: sourceA, page: 1 })).page;
  const save = async (source: any, question: string) => {
    const { draft } = await app.invoke<any>('regionQuestions.call', { action: 'draft', source });
    const result = await app.invoke<any>('regionQuestions.call', { action: 'save', source, revision: draft.revision,
      page: 1, pageHash: page.pageHash, rect: { x: .05, y: .05, width: .7, height: .35 }, question });
    expect(result.ok).toBe(true); return result.draft;
  };
  await save(sourceA, 'Question belonging to A only');
  const draftB = await save(sourceB, 'Question belonging to B only');
  const draftOther = await save(sourceOther, 'Question belonging to the other file only');
  const rows = async (cid: string) => {
    // Resolve canonical paths before concurrent windows close. The tested
    // Electron inspector lost evaluation promises after that transition even
    // for synchronous expressions; persisted bytes are an independent oracle.
    const file = cid === a ? historyA : historyPaths.projectB;
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
  };
  const show = async (cid: string) => main.evaluate(async cid => {
    const w = window as any; await w.loadConversations(); await w.setView('conversation', cid);
  }, cid);
  await show(a);
  const openNative = async (file = shared) => {
    const page = await app.openPreview(() => main.evaluate(async args =>
      (window as any).openChatFileViewer(args.file, args.name, { cid: args.cid }), { file, name: path.basename(file), cid: a }));
    await page.locator('.region-question-open').click();
    return page;
  };
  let preview = await openNative();
  await expect(preview.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(1, { timeout: 30_000 });
  await main.evaluate(source => (window as any).RegionQuestions.openSource(source), sourceA);
  await expect(main.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(1);
  const mainSend = await main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true }).elementHandle();
  const previewSend = await preview.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true }).elementHandle();
  app.setModelTextReplies(['Only A was submitted.']);
  // Concurrent production DOM actions in two real renderers; no submission
  // reply or state is mocked. Each renderer also gets an immediate double tap.
  await Promise.all([mainSend!.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); }),
    previewSend!.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); })]);
  await expect.poll(async () => (await rows(a)).filter(row => row.region_batch_id).length, { timeout: 60_000 }).toBe(1);
  const first = (await rows(a)).find(row => row.region_batch_id);
  const batch = async () => (await app.invoke<any>('regionQuestions.call', { action: 'batch', cid: a, batchId: first.id })).batch;
  await expect.poll(async () => (await batch()).items.map((item: any) => item.status), { timeout: 60_000 }).toEqual(['completed']);
  const firstRegionId = (await batch()).items[0].region.id;
  expect((await batch()).items.map((item: any) => item.attempts)).toEqual([1]);
  expect(app.modelRequests).toHaveLength(1);
  await expect.poll(() => preview.isClosed()).toBe(true);
  expect((await rows(b)).filter(row => row.from === 'user')).toHaveLength(0);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: sourceB })).draft).toEqual(draftB);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: sourceOther })).draft).toEqual(draftOther);
  expect(JSON.stringify(first)).not.toContain('Question belonging to B only');
  expect(JSON.stringify(first)).not.toContain('Question belonging to the other file only');
  await show(a);
  await main.evaluate(async cid => (window as any).loadConversationHistory(cid), a);
  const reference = main.locator(`.chat-message[data-msg-id="${first.id}"] .region-question-links button`).first();
  await expect(reference).toBeVisible();
  const replacement = await PDFDocument.create(); replacement.addPage([300, 300]);
  writeFileSync(shared, Buffer.from(await replacement.save()));
  await reference.focus(); await main.keyboard.press('Enter');
  const pinned = await app.invoke<any>('regionQuestions.call', { action: 'locate', cid: a, batchId: first.id, regionId: firstRegionId });
  expect(pinned.ok).toBe(true);
  expect(pinned.location).toMatchObject({ source: sourceA, regionId: firstRegionId, pageHash: page.pageHash });
  await expect(main.locator('.region-question-highlight.is-target')).toHaveCount(1, { timeout: 30_000 });
  await main.locator('.chat-file-viewer-close').click();
  const changed = await app.invoke<any>('regionQuestions.call', { action: 'draft', source: sourceB });
  expect({ ok: changed.ok, code: changed.code }).toEqual({ ok: false, code: 'source_changed' });
  writeFileSync(shared, bytes);
  // A newly opened file still depends on project access until its first accepted submission.
  const scopedFile = path.join(projectDir, 'project-only.pdf');
  writeFileSync(scopedFile, bytes);
  const scoped = await open(a, scopedFile);
  const revokedDraft = await save(scoped, 'Preserved while its file scope is revoked');
  await show(b);
  preview = await openNative(scopedFile);
  await expect(preview.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(1, { timeout: 30_000 });
  await drawRegion(preview);
  await preview.locator('.region-question-form').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(preview.locator('.region-inline-bar').getByRole('status')).toHaveText('Pending 1');
  await show(b);
  await expect.poll(() => main.evaluate(cid => (window as any).isConvPending(cid), a)).toBe(false);
  const movedOut = await app.invoke<any>('conversations.moveOut', { cid: a });
  expect(movedOut.conversation.project_id || '').toBe('');
  historyA = historyPaths.globalA;
  expect(existsSync(historyA)).toBe(true);
  await preview.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true })
    .evaluate(el => (el as HTMLButtonElement).click());
  await expect(preview.locator('.ui-toast').last()).toContainText(unavailable);
  const revoked = await app.invoke<any>('regionQuestions.call', { action: 'submit', source: scoped, revision: revokedDraft.revision });
  expect({ ok: revoked.ok, code: revoked.code }).toEqual({ ok: false, code: 'permission_denied' });
  expect(await main.evaluate<string>('currentCid')).toBe(b);
  expect((await rows(a)).filter(row => row.from === 'user')).toHaveLength(1);
  expect(app.modelRequests).toHaveLength(1);
  expect((await app.invoke<any>('conversations.move', { cid: a, projectId })).conversation.project_id).toBe(projectId);
  historyA = historyPaths.projectA;
  expect(existsSync(historyA)).toBe(true);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: scoped })).draft.items.map((item: any) => item.question))
    .toEqual(['Preserved while its file scope is revoked']);
  // Revocation clears region overlays and disables execution. Reopen the unpinned project source after restoring scope, rather than bypassing disabled
  // controls or expecting a revoked window to retain file pixels.
  await app.closePreview(preview);
  await expect.poll(() => preview.isClosed()).toBe(true);
  await show(a);
  await main.evaluate(async cid => (window as any).loadConversationHistory(cid), a);
  await main.evaluate(source => (window as any).RegionQuestions.openSource(source), scoped);
  await expect(main.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(1, { timeout: 30_000 });
  await expect.poll(() => main.evaluate(async () => !!(await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry), {timeout:30_000}).toBe(true);
  await expect(main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true })).toBeEnabled();
  app.setModelTextReplies(['Recovered after scope restoration.']);
  await main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true }).focus();
  await main.keyboard.press('Enter');
  await expect.poll(async () => (await rows(a)).filter(row => row.region_batch_id).length, { timeout: 60_000 }).toBe(2);
  const second = (await rows(a)).filter(row => row.region_batch_id).at(-1);
  await expect.poll(async () => (await app.invoke<any>('regionQuestions.call', { action: 'batch', cid: a, batchId: second.id })).batch.items
    .map((item: any) => item.status), { timeout: 60_000 }).toEqual(['completed']);
  await expect.poll(() => main.evaluate(cid => (window as any).isConvPending(cid), a), { timeout: 60_000 }).toBe(false);
  expect(app.modelRequests).toHaveLength(2);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: sourceB })).draft).toEqual(draftB);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: sourceOther })).draft).toEqual(draftOther);
  const deletedDraft = await save(scoped, 'Deleted source must never create another task');
  await show(b);
  preview = await openNative(scopedFile);
  await expect(preview.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(1, { timeout: 30_000 });
  await drawRegion(preview);
  await preview.locator('.region-question-form').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(preview.locator('.region-inline-bar').getByRole('status')).toHaveText('Pending 1');
  await show(b);
  expect((await app.invoke<any>('conversations.delete', { cid: a })).deleted).toBe(true);
  await preview.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true })
    .evaluate(el => (el as HTMLButtonElement).click());
  await expect(preview.locator('.ui-toast').last()).toContainText(unavailable);
  const deleted = await app.invoke<any>('regionQuestions.call', { action: 'submit', source: scoped, revision: deletedDraft.revision });
  expect({ ok: deleted.ok, code: deleted.code }).toEqual({ ok: false, code: 'source_unavailable' });
  expect(await main.evaluate<string>('currentCid')).toBe(b);
  expect((await rows(b)).filter(row => row.from === 'user')).toHaveLength(0);
  expect(app.modelRequests).toHaveLength(2);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: sourceB })).draft).toEqual(draftB);
  await preview.screenshot({ path: info.outputPath('deleted-source-no-reroute-en.png') });
  await app.closePreview(preview);
});


test('a genuinely lost acceptance reply and hard restart reconcile the original batch without blind replay', async ({ modelOrkas: app }, info) => {
  test.setTimeout(240_000);
  const en = JSON.parse(readFileSync(path.resolve('src/renderer/locales/en.json'), 'utf8'));
  let main = app.page!;
  await main.evaluate(() => (window as any).setLang('en'));
  const cid = (await app.invoke<any>('conversations.create', { title: 'Unknown acceptance recovery' })).conversation.conversation_id;
  const pdf = await PDFDocument.create(); pdf.addPage([400, 500]);
  const bytes = Buffer.from(await pdf.save());
  const upload = async (name: string, content = bytes) => {
    const added = await app.invoke<any>('conversations.attachments.upload', { cid, name, data: content.toString('base64') });
    expect(added.ok).toBe(true);
    const resolved = await app.invoke<any>('attachments.absPath', { cid, name: added.info.name });
    expect(resolved.ok).toBe(true);
    const opened = await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: resolved.path });
    expect(opened.ok).toBe(true); return opened.source;
  };
  const otherPdf = await PDFDocument.create(); otherPdf.addPage([420, 500]);
  const source = await upload('crash.pdf'), other = await upload('retained-draft.pdf', Buffer.from(await otherPdf.save()));
  expect(other.fileId).not.toBe(source.fileId);
  const page = (await app.invoke<any>('regionQuestions.call', { action: 'page', source, page: 1 })).page;
  const otherPage = (await app.invoke<any>('regionQuestions.call', { action: 'page', source: other, page: 1 })).page;
  for (let i = 0; i < 3; i++) {
    expect((await app.invoke<any>('regionQuestions.call', { action: 'save', source, revision: i,
      page: 1, pageHash: page.pageHash, rect: { x: .1, y: .1, width: .3, height: .3 }, question: `Crash region ${i + 1}` })).ok).toBe(true);
  }
  const otherSave = await app.invoke<any>('regionQuestions.call', { action: 'save', source: other, revision: 0,
    page: 1, pageHash: otherPage.pageHash, rect: { x: .1, y: .1, width: .3, height: .3 }, question: 'Retain this independent draft' });
  expect(otherSave.ok).toBe(true);
  const savedOther = otherSave.draft;
  let rejectHeld!: (error: Error) => void;
  const held = new Promise<void>((_resolve, reject) => { rejectHeld = reject; });
  let requests = 0;
  app.setModelRequestScript(() => ++requests === 1 ? { text: 'Durably completed first region.' }
    : { text: 'Must never be treated as a completed second region.', waitFor: held });
  // Transport fault only: the real handler commits, persists and dispatches;
  // hold its successful reply rather than fabricating any application receipt.
  await app.electronApp!.evaluate(({ ipcMain }, cid) => {
    const original = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
    if (typeof original !== 'function') throw new Error('Native invoke transport is unavailable');
    ipcMain.removeHandler('orkas.invoke');
    ipcMain.handle('orkas.invoke', async (event, request) => {
      const response = await original(event, request);
      if (request?.channel === 'regionQuestions.call' && request.payload?.action === 'submit'
        && request.payload.source?.conversationId === cid && response?.ok) {
        (globalThis as any).__regionAcceptedReplyHeld = true;
        await new Promise<void>(() => {});
      }
      return response;
    });
  }, cid);
  await main.evaluate(async source => {
    const w = window as any; await w.loadConversations(); await w.setView('conversation', source.conversationId);
    await w.RegionQuestions.openSource(source);
  }, source);
  await expect(main.locator('.region-inline-count-value')).toHaveText('3');
  await expect(main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true })).toBeEnabled();
  await main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true }).focus();
  await main.keyboard.press('Enter');
  const historyFile = path.join(app.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
  const rows = () => existsSync(historyFile) ? readFileSync(historyFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
  await expect.poll(() => app.electronApp!.evaluate(() => (globalThis as any).__regionAcceptedReplyHeld === true)).toBe(true);
  await expect.poll(() => rows().filter(row => row.region_batch_id).length).toBe(1);
  const message = rows().find(row => row.region_batch_id);
  const inspect = async () => (await app.invoke<any>('regionQuestions.call', { action: 'batch', cid, batchId: message.id })).batch;
  await expect.poll(async () => (await inspect()).items.map((item: any) => item.status), { timeout: 90_000 })
    .toEqual(['completed', 'running', 'queued']);
  // The running state is persisted before the second request reaches the loopback fixture.
  await expect.poll(() => app.modelRequests.length, { timeout: 30_000 }).toBe(2);
  const before = await inspect(), requestCount = app.modelRequests.length;
  await app.prepareForNativeShutdown();
  const child = app.electronApp!.process();
  expect(child.exitCode).toBeNull(); expect(child.signalCode).toBeNull();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Owned interrupted process-tree cleanup deadline')), 6000);
    killProcessTree(child, 'SIGKILL', { onComplete: () => { clearTimeout(timer); resolve(); } });
  });
  await expect.poll(() => child.exitCode !== null || child.signalCode !== null).toBe(true);
  expect(child.exitCode === 0 && child.signalCode === null).toBe(false);
  rejectHeld(new Error('Owned process interrupted after durable admission'));
  app.setModelRequestScript(() => ({ text: 'No call is authorized without an explicit manual action.' }));
  main = await app.relaunch();
  await main.evaluate(async cid => {
    const w = window as any; await w.loadConversations(); await w.setView('conversation', cid);
  }, cid);
  await expect.poll(async () => (await inspect()).items.map((item: any) => item.status), { timeout: 30_000 })
    .toEqual(['completed', 'uncertain', 'queued']);
  const recovered = await inspect();
  expect(recovered.items[0]).toEqual(before.items[0]);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft.items).toHaveLength(0);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: other })).draft).toEqual(savedOther);
  expect(rows().filter(row => row.from === 'user')).toHaveLength(1);
  expect(app.modelRequests).toHaveLength(requestCount);
  const bubble = main.locator(`.chat-message[data-msg-id="${message.id}"]`);
  await expect(bubble.locator('.region-question-links')).toContainText(en['region_questions.unknown']);
  await expect(bubble.getByRole('button', { name: en['chat.retry_btn'], exact: true })).toHaveCount(0);
  await expect(bubble.locator('.bubble-retry-btn')).toHaveCount(0);
  await main.screenshot({ path: info.outputPath('unknown-acceptance-after-hard-restart-en.png') });
  await bubble.locator('.region-question-links').getByRole('button', { name: 'Ask about selection 2 · 1', exact: true }).focus();
  await main.keyboard.press('Enter');
  await expect(main.locator('.region-question-highlight.is-target')).toHaveCount(1, { timeout: 30_000 });
  await main.locator('.chat-file-viewer-close').click();
  expect(await main.evaluate<string>('currentCid')).toBe(cid);
  // The same task also has a hidden Recent Tasks row. Use its visible current
  // task header action, not the first matching hidden duplicate sidebar button.
  await expect(main.locator('.chat-header-menu-btn')).toBeVisible();
  await main.locator('.chat-header-menu-btn').focus();
  await main.keyboard.press('Enter');
  await main.getByRole('menuitem', { name: en['region_questions.manage'], exact: true }).focus();
  await main.keyboard.press('Enter');
  await main.getByRole('dialog').getByRole('button', { name: /crash\.pdf/ }).click();
  await main.getByRole('dialog').getByRole('button', { name: en['chat.stop_reply'], exact: true }).click();
  await main.getByRole('dialog').getByRole('button', { name: en['common.confirm'], exact: true }).focus();
  await main.keyboard.press('Enter');
  await expect(main.getByRole('dialog')).toHaveCount(0);
  await expect.poll(async () => (await inspect()).cancelled).toBe(true);
  const stopped = await inspect();
  expect(stopped.items[0]).toEqual(before.items[0]);
  // Abandoning continuation cannot claim an already-started unknown attempt
  // was cancelled remotely. Only the never-started item becomes cancelled.
  expect(stopped.items.map((item: any) => item.status)).toEqual(['completed', 'uncertain', 'cancelled']);
  expect(stopped.items[1].attemptId).toBe(before.items[1].attemptId);
  expect(stopped.items[1].attempts).toBe(before.items[1].attempts);
  expect(rows().filter(row => row.from === 'user')).toHaveLength(1);
  expect(app.modelRequests).toHaveLength(requestCount);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source: other })).draft).toEqual(savedOther);
});

// AC-019/025: the journey uses Tab/Enter and typing, never pointer activation,
// locator.focus(), DOM click() or textarea.fill(). Geometry is compared with
// the independently persisted normalized selection on a real rotated CropBox.

test('invalid drags and failed whole-batch preparation retain all questions and a rejected admission retries the same intent', async ({ modelOrkas: app }, info) => {
  test.setTimeout(180_000);
  const main = app.page!;
  const en = JSON.parse(readFileSync(path.resolve('src/renderer/locales/en.json'), 'utf8'));
  await main.evaluate(() => (window as any).setLang('en'));
  const cid = (await app.invoke<any>('conversations.create', { title: 'Recoverable admission' })).conversation.conversation_id;
  const pdf = await PDFDocument.create(); pdf.addPage([800, 300]); pdf.addPage([800, 300]);
  const bytes = Buffer.from(await pdf.save());
  const uploaded = await app.invoke<any>('conversations.attachments.upload', { cid, name: 'atomic.pdf', data: bytes.toString('base64') });
  const resolved = await app.invoke<any>('attachments.absPath', { cid, name: uploaded.info.name });
  const source = (await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: resolved.path })).source;
  const page = (await app.invoke<any>('regionQuestions.call', { action: 'page', source, page: 1 })).page;
  for (let i = 0; i < 2; i++) expect((await app.invoke<any>('regionQuestions.call', { action: 'save', source, revision: i,
    page: 1, pageHash: page.pageHash, rect: { x: .1, y: .1, width: .4, height: .4 }, question: `Independent overlap ${i + 1}` })).ok).toBe(true);
  const saved = (await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft;
  expect(saved.items[0].id).not.toBe(saved.items[1].id);
  const show = async () => main.evaluate(async source => {
    const w = window as any; await w.loadConversations(); await w.setView('conversation', source.conversationId);
    await w.RegionQuestions.openSource(source);
  }, source);
  await show();
  await expect.poll(() => main.evaluate(async () => !!(await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry), {timeout:30_000}).toBe(true);
  const box = await main.evaluate(async () => {
    const response = await (window as any).orkas.invoke('regionQuestions.call', { action: 'view_geometry' });
    const frame = document.querySelector('iframe[name="orkas-region-document"]')!.getBoundingClientRect();
    const p = response.geometry.pages[0]; return { x: frame.x+p.x, y: frame.y+p.y, width: p.width, height: p.height };
  });
  for (const end of [{ x: box.x - 5, y: box.y + 90 }, { x: box.x + 180, y: box.y + box.height + 12 }]) {
    await main.mouse.move(box.x + 30, box.y + 30); await main.mouse.down();
    await main.mouse.move(end.x, end.y, { steps: 5 }); await main.mouse.up();
    await expect(main.locator('.region-question-form')).toBeHidden();
    await expect(main.locator('.ui-toast').last()).toContainText(en['region_questions.invalid']);
    await expect(main.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(2);
  }
  const historyFile = path.join(app.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
  const rows = () => existsSync(historyFile) ? readFileSync(historyFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
  const evidence = await app.electronApp!.evaluate((_electron, args) => {
    const owner = (process as any).mainModule;
    const root = owner.require(args.module).conversationLayout('account-e2e', args.cid).groupDir;
    return owner.require('node:path').join(root, 'region-questions', 'evidence', `${args.imageId}.png`);
  }, { module: path.resolve('src/main/util/project-layout.ts'), cid, imageId: saved.items[1].evidence.imageId });
  const image = readFileSync(evidence);
  // Corrupt just the isolated fixture's second stored crop. The first crop must
  // not be silently admitted as a smaller batch. Restore exact bytes in finally.
  writeFileSync(evidence, Buffer.from('invalid crop evidence'));
  try {
    await main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true }).click();
    await expect(main.locator('.region-question-progress')).toContainText(en['region_questions.unavailable']);
    expect(rows().filter(row => row.from === 'user')).toHaveLength(0);
    expect(app.modelRequests).toHaveLength(0);
    expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft).toEqual(saved);
  } finally { writeFileSync(evidence, image); }
  await main.locator('.region-question-progress').getByRole('button', { name: 'Back', exact: true }).click();
  await expect(main.locator('.region-inline-marks button[aria-label^="Edit "]')).toHaveCount(2);
  const setAdmissionFault = (enabled: boolean) => app.electronApp!.evaluate((_electron, args) => {
    (process as any).mainModule.require(args.module)._setEnqueueAdmissionGateForTest(args.enabled
      ? async () => { throw new Error('Controlled rejection before enqueue admission'); } : null);
  }, { module: path.resolve('src/main/features/group_chat/bus.ts'), enabled });
  // Use the existing bus admission fault seam. The real handler, preparation,
  // durable rejection and manual re-admission still execute; no receipt,
  // enqueue result, canonical row or model response is fabricated as acceptance.
  await setAdmissionFault(true);
  await main.locator('.region-inline-bar').getByRole('button', { name: 'Submit all', exact: true }).click();
  await expect(main.locator('.region-question-progress')).toContainText(en['region_questions.unavailable']);
  expect(rows().filter(row => row.from === 'user')).toHaveLength(0); expect(app.modelRequests).toHaveLength(0);
  const rejectedDraft = (await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft;
  expect(rejectedDraft.items).toEqual(saved.items);
  const intentId = rejectedDraft.sealed.id;
  const rejected = (await app.invoke<any>('regionQuestions.call', { action: 'batch', cid, batchId: intentId })).batch;
  expect(rejected.acceptance.status).toBe('rejected');
  await main.screenshot({ path: info.outputPath('definitely-rejected-whole-batch-en.png') });
  await setAdmissionFault(false); app.setModelTextReplies(['Recovered first.', 'Recovered second.']);
  await main.locator('.region-question-progress').getByRole('button', { name: en['chat.retry_btn'], exact: true }).click();
  const inspect = async () => (await app.invoke<any>('regionQuestions.call', { action: 'batch', cid, batchId: intentId })).batch;
  await expect.poll(async () => (await inspect()).items.map((item: any) => item.status), { timeout: 60_000 }).toEqual(['completed', 'completed']);
  expect(rows().filter(row => row.from === 'user')).toHaveLength(1);
  expect(rows().find(row => row.region_batch_id).id).toBe(intentId);
  expect((await inspect()).items.map((item: any) => item.attempts)).toEqual([1, 1]);
  expect(app.modelRequests).toHaveLength(2);
  expect(readFileSync(resolved.path)).toEqual(bytes);
});

test('two legacy image-only failures reopen as completed from their own finished tasks without replay', async ({ modelOrkas: app }) => {
  test.setTimeout(120_000);
  const cid = (await app.invoke<any>('conversations.create', { title: 'Historical question status' })).conversation.conversation_id;
  const pdf = await PDFDocument.create(); pdf.addPage([400, 500]);
  const upload = await app.invoke<any>('conversations.attachments.upload', { cid, name: 'image-only.pdf', data: Buffer.from(await pdf.save()).toString('base64') });
  const resolved = await app.invoke<any>('attachments.absPath', { cid, name: upload.info.name });
  const call = (action: string, params: object) => app.invoke<any>('regionQuestions.call', { action, ...params });
  const { source } = await call('open', { cid, path: resolved.path });
  const { page } = await call('page', { source, page: 1 });
  for (let i = 0; i < 2; i++) expect((await call('save', { source, revision: i, page: 1, pageHash: page.pageHash,
    rect: { x: .1, y: .1, width: .3, height: .3 }, question: `Selection ${i + 1}` })).ok).toBe(true);
  app.setModelRequestScript(() => ({ text: 'Selection processed.' }));
  const { batch } = await call('submit', { source, revision: 2 });
  await expect.poll(async () => (await call('batch', { cid, batchId: batch.id })).batch.items.map((i: any) => i.status),
    { timeout: 60_000 }).toEqual(['completed', 'completed']);
  const requestCount = app.modelRequests.length;
  // Recreate the old on-disk shape in the isolated account. Preserve the real task receipts.
  const file = await app.electronApp!.evaluate((_electron, args) => {
    const layout = (process as any).mainModule.require(args.module).conversationLayout('account-e2e', args.cid);
    return { batch: (process as any).mainModule.require('node:path').join(layout.groupDir, 'region-questions', `batch-${args.batch}.json`), history: layout.messageFile };
  }, { module: path.resolve('src/main/util/project-layout.ts'), cid, batch: batch.id });
  const legacy = JSON.parse(readFileSync(file.batch, 'utf8'));
  for (const item of legacy.items) { item.status = 'failed'; item.errorCode = 'execution_failed'; delete item.replyMessageId; }
  writeFileSync(file.batch, JSON.stringify(legacy));
  const records = readFileSync(file.history, 'utf8').trimEnd().split('\n').filter(row => JSON.parse(row).region_item?.batchId !== batch.id);
  writeFileSync(file.history, records.join('\n') + '\n');
  const main = await app.relaunch();
  await main.evaluate(async cid => {
    const w = window as any; w.setLang('zh'); await w.loadConversations(); await w.setView('conversation', cid); await w.loadConversationHistory(cid);
  }, cid);
  const zh = JSON.parse(readFileSync(path.resolve('src/renderer/locales/zh.json'), 'utf8'));
  const links = main.locator(`.chat-message[data-msg-id="${batch.id}"] .region-question-links`);
  await expect(links.getByText(zh['chat.task_status_done'], { exact: true })).toHaveCount(2);
  await expect(links.getByText(zh['region_questions.no_text'], { exact: true })).toHaveCount(2);
  await expect(links.getByRole('button', { name: zh['chat.retry_btn'], exact: true })).toHaveCount(0);
  expect(app.modelRequests).toHaveLength(requestCount);
});
