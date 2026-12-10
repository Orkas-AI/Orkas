import { expect, test } from './fixtures/orkas';
import { expectSelectedText } from './fixtures/region-text';
import path from 'node:path';


test('preview boot refreshes stale main locales and every registered locale renders close actions', async ({ modelOrkas: app }, info) => {
  test.setTimeout(150_000);
  const main = app.page!;
  await main.evaluate(() => (window as any).setLang('zh'));
  const cid = (await app.invoke<any>('conversations.create', { title: 'Locale lifecycle' })).conversation.conversation_id;
  const name = 'locale-preview.txt', text = 'Alpha chosen words Omega.\nSecond selected line.';
  const upload = await app.invoke<any>('conversations.attachments.upload', { cid, name, data: Buffer.from(text).toString('base64') });
  const abs = await app.invoke<any>('attachments.absPath', { cid, name: upload.info.name });
  // Recreate a real main cache populated before the four controls existed.
  // Only this isolated process's fs reads are intercepted; shared files stay intact.
  await app.electronApp!.evaluate((_electron, modulePath) => {
    const req = (process as any).mainModule.require.bind((process as any).mainModule);
    const fs = req('node:fs'), i18n = req(modulePath);
    const read = fs.readFileSync, stat = fs.statSync;
    const locale = (file: unknown) => /[/\\]renderer[/\\]locales[/\\](zh|en)\.json$/.test(String(file));
    try {
      fs.statSync = (file: unknown, ...args: any[]) => locale(file)
        ? { mtimeMs: 0, ctimeMs: 0, size: 0 } : stat(file, ...args);
      fs.readFileSync = (file: unknown, ...args: any[]) => {
        const raw = read(file, ...args);
        if (!locale(file)) return raw;
        const table = JSON.parse(raw);
        for (const key of ['reselect', 'discard_edit_hint', 'continue_edit', 'discard_exit']) delete table['region_questions.' + key];
        return JSON.stringify(table);
      };
      i18n._resetCacheForTests();
      if (i18n.getRendererBootTables('zh').zh['region_questions.discard_exit']) throw new Error('Stale fixture not installed');
    } finally { fs.readFileSync = read; fs.statSync = stat; }
  }, path.resolve('src/main/i18n.ts'));
  const page = await app.openPreview(() => main.evaluate(async a =>
    (window as any).openChatFileViewer(a.path, a.name, { cid: a.cid }), { path: abs.path, name, cid }));
  // No setLang/getLocales repair in the preview: test its actual preload bundle.
  expect(await page.evaluate(() => (window as any).getLang())).toBe('zh');
  await page.locator('.region-question-open').click();
  const form = page.locator('.region-inline-form');
  const points = await page.locator('.chat-file-viewer-text').evaluate(el => {
    const n = el.firstChild!, r = document.createRange();
    r.setStart(n, 8); r.setEnd(n, 9); const a = r.getBoundingClientRect();
    r.setStart(n, 10); r.setEnd(n, 11); const b = r.getBoundingClientRect();
    return { a: { x: a.left + .1, y: a.top + a.height / 2 }, b: { x: b.right - .1, y: b.top + b.height / 2 } };
  });
  await page.mouse.move(points.a.x, points.a.y); await page.mouse.down({ clickCount: 3 });
  await page.mouse.move(points.b.x, points.b.y, { steps: 8 }); await page.mouse.up({ clickCount: 3 });
  await expect(form).toBeVisible();
  await expectSelectedText(page, 'ose');
  await form.locator('textarea').fill('保留精确选文与草稿');
  const win = await app.electronApp!.browserWindow(page);
  const locales = await page.evaluate(() => (window as any).getSupportedLanguages().map((l: any) => l.code)) as string[];
  for (const lang of ['zh', ...locales.filter(l => l !== 'zh')]) {
    if (lang !== 'zh') await page.evaluate(lang => (window as any).setLang(lang), lang);
    const copy = await app.electronApp!.evaluate((_electron, { modulePath, lang }) => {
      const i18n = (process as any).mainModule.require(modulePath);
      return i18n.getRendererTable(lang);
    }, { modulePath: path.resolve('src/main/i18n.ts'), lang });
    // Include tooltips/accessible labels, which innerText-only checks miss.
    const assertChrome = async () => {
      const values = await page.locator('.region-inline-root,.ui-dialog-overlay.open').evaluateAll(nodes => nodes.flatMap(n =>
        [n.textContent || '', ...Array.from(n.querySelectorAll('[title],[aria-label],[placeholder]')).flatMap(el =>
          ['title', 'aria-label', 'placeholder'].map(a => el.getAttribute(a) || ''))]));
      expect(values.join('\n')).not.toMatch(/region_questions\.[a-z_]+/);
    };
    await assertChrome();
    await expect(form.getByRole('button', { name: copy['region_questions.reselect'], exact: true })).toHaveCount(0);
    await expectSelectedText(page, 'ose');
    await win.evaluate(w => w.close());
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(copy['region_questions.discard_edit_hint']);
    await expect(dialog.getByRole('button', { name: copy['region_questions.continue_edit'], exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: copy['region_questions.discard_exit'], exact: true })).toBeVisible();
    await assertChrome();
    if (['zh', 'en', 'ar'].includes(lang)) {
      await win.evaluate(w => w.setContentSize(700, 600));
      await page.screenshot({ path: info.outputPath('close-' + lang + '-700x600.png') });
      expect(await dialog.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth; })).toBe(true);
    }
    await dialog.getByRole('button', { name: copy['region_questions.continue_edit'], exact: true }).click();
    await expect(form.locator('textarea')).toHaveValue('保留精确选文与草稿');
  }
  await page.evaluate(() => (window as any).setLang('zh'));
  await page.getByRole('button', { name: '丢弃全部', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toContainText('丢弃当前批次所有未提交的问题');
  await page.getByRole('alertdialog').getByRole('button', { name: '取消', exact: true }).click();
  await expectSelectedText(page, 'ose');
  await win.evaluate(w => w.close());
  await page.getByRole('button', { name: '放弃并退出', exact: true }).click();
  await expect.poll(() => page.isClosed()).toBe(true);
  expect(app.modelRequests).toHaveLength(0);
});
