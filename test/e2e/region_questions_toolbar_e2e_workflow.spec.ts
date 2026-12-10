import { expect, test } from './fixtures/orkas';
import { expectSelectedText } from './fixtures/region-text';
import { drawRegion } from './fixtures/region-pointer';
import { PDFDocument } from 'pdf-lib';
import { writeFileSync } from 'node:fs';

for (const kind of ['image', 'text'] as const) {
  test(`selection entry matches adjacent icons while editor labels remain readable (${kind})`, async ({ modelOrkas: app }, info) => {
    test.setTimeout(120_000);
    const main = app.page!;
    const cid = (await app.invoke<any>('conversations.create', { title: 'Selection label fit' })).conversation.conversation_id;
    const name = `selection-${'long-filename-'.repeat(8)}.${kind === 'image' ? 'png' : 'txt'}`;
    const data = kind === 'image' ? await main.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#eef1f8'; ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = '#161a26'; ctx.font = '24px sans-serif'; ctx.fillText('Selection layout fixture', 80, 120);
      return canvas.toDataURL('image/png').split(',')[1];
    }) : Buffer.from('Selection layout fixture\n'.repeat(5) + 'Visible toolbar sample\n' + 'Selection layout fixture\n'.repeat(34)).toString('base64');
    const uploaded = await app.invoke<any>('conversations.attachments.upload', { cid, name, data });
    const resolved = await app.invoke<any>('attachments.absPath', { cid, name: uploaded.info.name });
    await main.evaluate(() => (window as any).setLang('en'));
    const preview = await app.openPreview(() => main.evaluate(async args => {
      await (window as any).openChatFileViewer(args.path, args.name, { cid: args.cid });
    }, { path: resolved.path, name, cid }));
    const native = await app.electronApp!.browserWindow(preview);
    // Capture the native surface: Playwright's CSS-sized screenshot crops
    // Electron's physical surface when webContents zoom is not 100%.
    const capture = async (name: string) => {
      const png = await native.evaluate(async win => (await win.webContents.capturePage()).toPNG().toString('base64'));
      writeFileSync(info.outputPath(name), Buffer.from(png, 'base64'));
    };
    const opener = preview.locator('.region-question-open');
    await expect(opener).toBeVisible();
    const actions = kind === 'image' ? '.chat-lightbox-actions' : '.chat-file-viewer-actions';
    const reveal = preview.locator(kind === 'image' ? '.chat-lightbox-reveal' : '.chat-file-viewer-reveal');
    const tooltip = preview.locator('.action-tooltip:popover-open');
    await expect(opener).toHaveText('');
    await expect(opener.locator('svg[aria-hidden="true"]')).toBeVisible();
    const assertIconMatchesNeighbor = async () => {
      const [button, neighbor, icon, neighborIcon] = await Promise.all([
        opener.boundingBox(), reveal.boundingBox(),
        opener.locator('svg').boundingBox(), reveal.locator('svg').boundingBox(),
      ]);
      expect(button).not.toBeNull();
      expect(neighbor).not.toBeNull();
      expect(icon).not.toBeNull();
      expect(neighborIcon).not.toBeNull();
      expect([button!.width, button!.height, button!.y]).toEqual([neighbor!.width, neighbor!.height, neighbor!.y]);
      // Electron can report different floating-point representations of the
      // same CSS size at fractional Windows DPI.
      expect(button!.width).toBeCloseTo(button!.height, 2);
      expect([icon!.width, icon!.height]).toEqual([neighborIcon!.width, neighborIcon!.height]);
    };
    await native.evaluate(win => win.setContentSize(960, 720));
    await assertIconMatchesNeighbor();
    await capture(`icon-${kind}-en-normal.png`);
    await native.evaluate(win => win.setContentSize(480, 640));
    const assertFits = async (selector: string) => {
      const faults = await preview.locator(selector).evaluate(container => {
        const faults: string[] = [];
        const controls = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(e => e.getClientRects().length);
        const boxes = controls.map(e => e.getBoundingClientRect());
        for (const [i, button] of controls.entries()) {
          const b = boxes[i], s = getComputedStyle(button);
          if (b.left < -1 || b.right > innerWidth + 1 || b.top < 0 || b.bottom > innerHeight + 1) faults.push(`offscreen:${i}`);
          const range = document.createRange(); range.selectNodeContents(button);
          if (button.textContent?.trim()) for (const t of range.getClientRects()) {
            if (t.left < b.left - 1 || t.right > b.right + 1 || t.top < b.top - 1 || t.bottom > b.bottom + 1) faults.push(`clipped:${i}`);
          }
          // Icon tooltips are positioned outside the button and contribute to
          // scrollHeight; only text actions use that additional fit signal.
          if (button.textContent?.trim() && (button.scrollWidth > button.clientWidth + 1 || button.scrollHeight > button.clientHeight + 1)) faults.push(`overflow:${i}`);
          if (s.visibility === 'hidden') faults.push(`hidden:${i}`);
          for (let j = 0; j < i; j++) {
            const other = boxes[j];
            if (Math.min(b.right, other.right) - Math.max(b.left, other.left) > 1
              && Math.min(b.bottom, other.bottom) - Math.max(b.top, other.top) > 1) faults.push(`overlap:${j}:${i}`);
          }
        }
        return faults;
      });
      expect(faults).toEqual([]);
    };
    for (const lang of ['en', 'zh', 'de', 'ar']) {
      await preview.evaluate(lang => (window as any).setLang(lang), lang);
      const label = await preview.evaluate(() => (window as any).t('region_questions.title'));
      await expect(opener).toHaveAccessibleName(label);
      for (const zoom of [1, 1.5]) {
        await native.evaluate((win, zoom) => win.webContents.setZoomFactor(zoom), zoom);
        await assertIconMatchesNeighbor();
        await opener.hover();
        await expect(tooltip).toHaveText(label);
        await capture(`icon-${kind}-${lang}-${zoom}.png`);
        await assertFits(actions);
        // Exercise a blank-area rectangle immediately after zooming back out,
        // as well as exact glyph selection in the other text preview cases.
        if (kind === 'image' || (lang === 'zh' && zoom === 1)) {
          await drawRegion(preview);
        } else {
          await opener.click();
          await expect(preview.locator('.region-inline-overlay')).toBeVisible();
          const points = await preview.locator('.chat-file-viewer-text').evaluate(el => {
            const node = el.firstChild!;
            const phrase = 'Visible toolbar sample';
            const start = node.textContent!.indexOf(phrase);
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + phrase.length);
            const glyphs = range.getBoundingClientRect();
            return { left: glyphs.left + 0.25, right: glyphs.right - 0.25, y: glyphs.top + glyphs.height / 2 };
          });
          await preview.mouse.move(points.left, points.y);
          await preview.mouse.down();
          await preview.mouse.move(points.right, points.y, { steps: 8 });
          await preview.mouse.up();
          await expectSelectedText(preview, 'Visible toolbar sample');
        }
        const form = preview.locator('.region-inline-form');
        await form.locator('textarea').fill('Keep the full question and accessible actions');
        await assertFits('.region-inline-bar');
        await assertFits('.region-inline-form .modal-actions');
        await capture(`editor-${kind}-${lang}-${zoom}.png`);
        await form.locator('.modal-actions button').filter({ hasText: await preview.evaluate(() => (window as any).t('common.cancel')) }).click();
        await preview.locator('.region-inline-bar').getByRole('button', {
          name: await preview.evaluate(() => (window as any).t('region_questions.exit_select')), exact: true,
        }).click();
        await expect(preview.locator('.region-inline-root')).toBeHidden();
      }
    }
    expect(app.modelRequests).toHaveLength(0);
  });
}

for (const surface of ['inline', 'preview'] as const) {
  test(`selection exit restores keyboard focus without a pointer focus ring (${surface})`, async ({ modelOrkas: app }, info) => {
    const main = app.page!;
    const lang = surface === 'inline' ? 'en' : 'zh';
    await main.evaluate(lang => (window as any).setLang(lang), lang);
    const cid = (await app.invoke<any>('conversations.create', { title: 'Selection focus' })).conversation.conversation_id;
    const pdf = await PDFDocument.create(); pdf.addPage([400, 500]);
    const uploaded = await app.invoke<any>('conversations.attachments.upload', { cid, name: 'focus.pdf', data: Buffer.from(await pdf.save()).toString('base64') });
    const resolved = await app.invoke<any>('attachments.absPath', { cid, name: uploaded.info.name });
    let page = main;
    if (surface === 'preview') {
      page = await app.openPreview(() => main.evaluate(async args => {
        await (window as any).openChatFileViewer(args.path, 'focus.pdf', { cid: args.cid });
      }, { path: resolved.path, cid }));
    } else {
      const source = (await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: resolved.path })).source;
      await main.evaluate(async source => {
        const w = window as any; await w.loadConversations(); await w.setView('conversation', source.conversationId); await w.RegionQuestions.openSource(source);
      }, source);
    }
    await page.evaluate(lang => (window as any).setLang(lang), lang);
    await drawRegion(page);
    const field = page.locator('.region-inline-form textarea');
    const entry = page.locator('.region-question-open');
    const exit = page.locator('.region-inline-bar').getByRole('button', { name: lang === 'en' ? 'Exit selection' : '退出框选', exact: true });
    await field.fill('Keep this edit when leaving by pointer');
    await exit.click();
    await expect(page.locator('.region-inline-root')).toBeHidden();
    expect(await entry.evaluate(e => e.matches(':focus-visible'))).toBe(false);
    await page.screenshot({ path: info.outputPath(`pointer-exit-${surface}.png`) });
    await entry.click();
    await expect(field).toHaveValue('Keep this edit when leaving by pointer');
    await field.press('Escape');
    await expect(page.locator('.region-inline-root')).toBeHidden();
    await expect(entry).toBeFocused();
    const expectKeyboardRing = async () => {
      // Shared buttons transition their colors; inspect the settled result,
      // not an intermediate frame immediately after focus restoration.
      await expect.poll(() => entry.evaluate(e => {
        const style = getComputedStyle(e);
        const swatch = document.createElement('span');
        swatch.style.color = 'var(--primary)';
        swatch.style.outline = '2px solid currentColor';
        e.append(swatch);
        // Measure the same two-CSS-pixel reference on this display. At
        // fractional Windows DPI Chromium quantizes the computed width.
        const reference = getComputedStyle(swatch);
        const primary = reference.color;
        const minimumWidth = parseFloat(reference.outlineWidth);
        swatch.remove();
        return { visible: e.matches(':focus-visible'), style: style.outlineStyle,
          wideEnough: minimumWidth > 0 && parseFloat(style.outlineWidth) >= minimumWidth,
          brandColor: style.outlineColor === primary };
      })).toEqual({ visible: true, style: 'solid', wideEnough: true, brandColor: true });
    };
    await expectKeyboardRing();
    await page.screenshot({ path: info.outputPath(`keyboard-exit-${surface}.png`) });
    await entry.press('Enter');
    await expect(page.locator('.region-inline-root')).toBeVisible();
    // Keyboard re-entry, like pointer re-entry above, resumes the retained edit.
    await expect(page.locator('.region-inline-form')).toBeVisible();
    await expect(field).toHaveValue('Keep this edit when leaving by pointer');
    await exit.focus(); await exit.press('Enter');
    await expect(entry).toBeFocused();
    await expectKeyboardRing();
    // A real Tab traversal must keep the opener discoverable, not just a
    // programmatic return from Escape.
    await page.locator('.chat-file-viewer-add-library').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('.action-tooltip:popover-open')).toHaveText(
      await page.evaluate(() => (window as any).t('region_questions.title')),
    );
    await expect(entry).toBeFocused(); await expectKeyboardRing();
    expect(app.modelRequests).toHaveLength(0);
    if (surface === 'preview') {
      // The preview still owns the unsaved edit that the focus checks resumed.
      await entry.press('Enter');
      await page.locator('.region-inline-form').getByRole('button', { name: '取消', exact: true }).click();
      await app.closePreview(page);
    }
  });
}

for (const lang of ['en', 'zh'] as const) {
  test(`batch toolbar counts unsent questions and discards only after confirmation (${lang})`, async ({ modelOrkas: app }, info) => {
    test.setTimeout(120_000);
    const page = app.page!;
    await page.evaluate(lang => (window as any).setLang(lang), lang);
    await page.setViewportSize(lang === 'en' ? { width: 900, height: 640 } : { width: 1280, height: 800 });
    const cid = (await app.invoke<any>('conversations.create', { title: 'Batch toolbar' })).conversation.conversation_id;
    const pdf = await PDFDocument.create(); pdf.addPage([400, 500]);
    const bytes = Buffer.from(await pdf.save());
    const uploaded = await app.invoke<any>('conversations.attachments.upload', { cid, name: 'toolbar.pdf', data: bytes.toString('base64') });
    const resolved = await app.invoke<any>('attachments.absPath', { cid, name: uploaded.info.name });
    const source = (await app.invoke<any>('regionQuestions.call', { action: 'open', cid, path: resolved.path })).source;
    await page.evaluate(async source => { const w = window as any; await w.loadConversations(); await w.setView('conversation', source.conversationId); await w.RegionQuestions.openSource(source); }, source);
    const copy = lang === 'en'
      ? { back: 'Back', discard: 'Discard all', send: 'Submit all', add: 'Add to batch', remove: 'Delete', exit: 'Exit selection', count: 'Pending', cancel: 'Cancel' }
      : { back: '返回', discard: '丢弃全部', send: '提交全部', add: '加入批次', remove: '删除', exit: '退出框选', count: '待提交', cancel: '取消' };
    const bar = page.locator('.region-inline-bar'), form = page.locator('.region-inline-form');
    const discard = bar.getByRole('button', { name: copy.discard, exact: true });
    const count = bar.getByRole('status');
    await expect(bar.getByRole('button', { name: copy.back, exact: true })).toHaveCount(0);
    await expect(count).toHaveText(`${copy.count} 0`);
    await expect(discard).toBeDisabled();
    await expect(bar.getByRole('button', { name: copy.send, exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`toolbar-empty-${lang}.png`) });
    const add = async (text: string) => {
      await drawRegion(page);
      await expect(form).toBeVisible(); await form.locator('textarea').fill(text);
      await form.getByRole('button', { name: copy.add, exact: true }).click(); await expect(form).toBeHidden();
    };
    await add('First pending question'); await expect(count).toHaveText(`${copy.count} 1`);
    await add('Second pending question'); await expect(count).toHaveText(`${copy.count} 2`);
    await page.screenshot({ path: info.outputPath(`toolbar-populated-${lang}.png`) });
    const geometry = await bar.evaluate(e => ({ width: e.scrollWidth, client: e.clientWidth, rect: e.getBoundingClientRect().toJSON() }));
    expect(geometry.width).toBeLessThanOrEqual(geometry.client + 1);
    expect(geometry.rect.x).toBeGreaterThanOrEqual(0);
    await discard.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('button', { name: copy.cancel, exact: true })).toBeFocused();
    await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
    await expect(count).toHaveText(`${copy.count} 2`);
    await page.locator('.region-inline-marks button').first().click();
    await form.getByRole('button', { name: copy.remove, exact: true }).click();
    await expect(count).toHaveText(`${copy.count} 1`);
    await discard.click(); await dialog.getByRole('button', { name: copy.discard, exact: true }).click();
    await expect(dialog).toHaveCount(0); await expect(count).toHaveText(`${copy.count} 0`);
    await expect(page.locator('.region-inline-marks button')).toHaveCount(0);
    expect((await app.invoke<any>('regionQuestions.call', { action: 'draft', source })).draft.items).toHaveLength(0);
    await drawRegion(page); await form.locator('textarea').fill('Unsaved edit to discard');
    await expect(count).toHaveText(`${copy.count} 0`);
    await expect(discard).toBeEnabled();
    await discard.click(); await dialog.getByRole('button', { name: copy.discard, exact: true }).click();
    await expect(dialog).toHaveCount(0); await expect(form).toBeHidden();
    await expect(page.locator('.region-question-highlight.is-active')).toHaveCount(0);
    await expect(discard).toBeDisabled();
    await add('Submitted question must survive discard');
    app.setModelTextReplies(['Toolbar answer.']);
    await bar.getByRole('button', { name: copy.send, exact: true }).click();
    await expect(page.locator('.chat-file-viewer')).not.toHaveClass(/open/);
    await expect.poll(async () => (await app.invoke<any>('regionQuestions.call', { action: 'manage', cid })).drafts.some((d: any) => d.kind === 'batch')).toBe(true);
    const submitted = (await app.invoke<any>('regionQuestions.call', { action: 'manage', cid })).drafts.find((d: any) => d.kind === 'batch');
    await page.evaluate(source => (window as any).RegionQuestions.openSource(source), source);
    await expect(count).toHaveText(`${copy.count} 0`);
    await expect(discard).toBeDisabled();
    const protectedBatch = await app.invoke<any>('regionQuestions.call', { action: 'batch', cid, batchId: submitted.batchId });
    expect(protectedBatch.batch.items).toHaveLength(1);
    await bar.getByRole('button', { name: copy.exit, exact: true }).click();
    await expect(page.locator('.region-inline-root')).toBeHidden();
    await page.locator('.region-question-open').click();
    await drawRegion(page);
    await expect(form).toBeVisible(); await page.keyboard.press('Escape');
    await expect(page.locator('.region-inline-root')).toBeHidden();
    expect(app.modelRequests.length).toBeLessThanOrEqual(1);
  });
}
