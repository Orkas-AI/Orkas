import { expect, test } from './fixtures/orkas';
import { expectSelectedText } from './fixtures/region-text';

for (const ext of ['md', 'txt']) test(`file editing and selection questions are exclusive with discard protection (${ext})`, async ({ modelOrkas: app }, info) => {
  test.setTimeout(150_000);
  const main = app.page!;
  const cid = (await app.invoke<any>('conversations.create', { title: 'Exclusive preview modes' })).conversation.conversation_id;
  const name = 'modes.' + ext, text = 'Alpha chosen words Omega.\nSecond selected line.';
  const up = await app.invoke<any>('conversations.attachments.upload', { cid, name, data: Buffer.from(text).toString('base64') });
  const abs = await app.invoke<any>('attachments.absPath', { cid, name: up.info.name });
  const page = await app.openPreview(() => main.evaluate(async a => (window as any).openChatFileViewer(a.path, a.name, { cid: a.cid }), { path: abs.path, name, cid }));
  await page.evaluate(() => (window as any).setLang('zh'));
  // Observe the actual toast owner, not a fixture-generated success result.
  await page.evaluate(() => {
    const w = window as any, toast = w.uiToast;
    w.__modeToasts = [];
    w.uiToast = (...args: any[]) => { w.__modeToasts.push(args[0]); return toast(...args); };
  });
  const edit = () => page.locator('[data-mve-action="edit"],[data-tve-action="edit"]');
  const fileInput = page.locator('textarea.ctx-viewer-editor');
  const cancelFile = () => page.locator('[data-mve-action="cancel"],[data-tve-action="cancel"]');
  const entry = page.locator('.region-question-open'), form = page.locator('.region-inline-form');
  await edit().click(); await expect(fileInput).toBeVisible();
  await expect(page.locator('.region-inline-root')).toHaveCount(0);
  await entry.click();
  await expect(fileInput).toHaveCount(0);
  await expect(page.locator('.region-inline-root')).toBeVisible();
  await page.keyboard.press('Escape');
  await edit().click(); await expect(fileInput).toBeVisible();
  await expect(page.locator('.region-inline-root')).toHaveCount(0);
  // A hidden selector must not keep polling a reading surface replaced by an editor.
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as any).__modeToasts)).toEqual([]);
  await fileInput.fill('Unsaved file content');
  await entry.click();
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  await expect(fileInput).toHaveValue('Unsaved file content');
  await expect(page.locator('.region-inline-root')).toHaveCount(0);
  await entry.click();
  await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click();
  await expect(fileInput).toHaveCount(0);
  const disk = await app.invoke<any>('produced.readText', { cid, path: abs.path });
  expect(disk.text).toBe(text);
  await expect(entry).toHaveAccessibleName('划词提问');
  const selectPartial = async (word = 'chosen') => {
    const points = await page.locator('.ctx-viewer-md,.chat-file-viewer-text').first().evaluate((el, word) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n: Node | null;
      while (n = walker.nextNode()) if (n.textContent?.includes(word)) {
        const start = n.textContent.indexOf(word) + 2, r = document.createRange();
        r.setStart(n, start); r.setEnd(n, start + 1); const a = r.getBoundingClientRect();
        r.setStart(n, start + 2); r.setEnd(n, start + 3); const b = r.getBoundingClientRect();
        return { a: { x: a.left + .1, y: a.top + a.height / 2 }, b: { x: b.right - .1, y: b.top + b.height / 2 } };
      }
      throw new Error('Fixture selection missing');
    }, word);
    expect(await page.evaluate(p => !!document.elementFromPoint(p.x, p.y)?.closest('.region-inline-root'), points.a)).toBe(false);
    await page.mouse.move(points.a.x, points.a.y); await page.mouse.down({ clickCount: 3 });
    await page.mouse.move(points.b.x, points.b.y, { steps: 8 }); await page.mouse.up({ clickCount: 3 });
    await expect(form).toBeVisible(); await expectSelectedText(page, word.slice(2, 5));
    await expect(form.locator('[title="重新选择"],[aria-label="重新选择"]')).toHaveCount(0);
    await expect(form.locator('.region-inline-heading')).toBeHidden();
  };
  await selectPartial(); await form.locator('textarea').fill('Keep exact selection');
  await expectSelectedText(page, 'ose');
  await form.getByRole('button', { name: '加入批次', exact: true }).click();
  await expect(page.locator('.region-inline-count-value')).toHaveText('1');
  const source = (await app.invoke<any>('regionQuestions.call', { action: 'manage', cid })).drafts[0].source;
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft.items[0].evidence.text).toBe('ose');
  // The saved numbered marker is interactive: choose different words for a new question.
  await selectPartial('Omega'); await form.locator('textarea').fill('Unsaved question');
  await page.keyboard.press('Escape'); // Hidden drafts need the same protection.
  await edit().click();
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(fileInput).toHaveCount(0);
  await entry.click(); await expect(form.locator('textarea')).toHaveValue('Unsaved question');
  await edit().click();
  await page.getByRole('button', { name: '放弃并退出', exact: true }).click();
  await expect(fileInput).toBeVisible(); await expect(page.locator('.region-inline-root')).toHaveCount(0);
  await cancelFile().click(); await entry.click();
  await expect(page.locator('.region-inline-count-value')).toHaveText('1');
  await selectPartial('Omega'); await form.locator('textarea').fill('Close protection');
  const win = await app.electronApp!.browserWindow(page);
  await win.evaluate(w => w.setContentSize(1280, 800));
  await page.evaluate(() => (window as any).setLang('en'));
  await expect(entry).toHaveAccessibleName('Ask about selection');
  await expect(entry).toHaveText('');
  await expectSelectedText(page, 'ega');
  await page.screenshot({ path: info.outputPath('editor-' + ext + '-en-1280x800.png') });
  await page.evaluate(() => (window as any).setLang('zh'));
  await win.evaluate(w => w.setContentSize(700, 600));
  await expectSelectedText(page, 'ega');
  await expect(form.getByRole('button', { name: '加入批次', exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('editor-' + ext + '-zh-700x600.png') });
  await win.evaluate(w => w.close());
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(form.locator('textarea')).toHaveValue('Close protection');
  await win.evaluate(w => w.close());
  await page.getByRole('button', { name: '放弃并退出', exact: true }).click();
  await expect.poll(() => page.isClosed()).toBe(true);
  expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft.items).toHaveLength(1);
  expect(app.modelRequests).toHaveLength(0);
});
