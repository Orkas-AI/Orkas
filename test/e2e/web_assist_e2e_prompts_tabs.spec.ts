import { createServer } from 'node:http';
import path from 'node:path';
import { expect, test } from './fixtures/orkas';
import { elementsOf } from './fixtures/observed-elements';

test('prompts keep the page in sight, the strip follows the current tab, and a wait names the person using the page', async ({ orkas }, testInfo) => {
  test.setTimeout(150_000);
  orkas.electronApp!.context().on('page', page => page.on('dialog', () => {}));
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Page ${request.url}</title><body style="margin:0"><h1>Delete the spring campaign</h1>
      <button id="ask" onclick="window.answer = String(confirm('Delete it for good?'))">Delete</button>
      <button id="press" onmousedown="window.pressed = String(confirm('Held press'))">Hold</button>
      <button id="long" onclick="window.long = String(confirm('Read every word of this before answering. '.repeat(120)))">Terms</button>
      <button id="allow" onclick="void Notification.requestPermission().then(value => { window.permission = value; })">Notify me</button>
      <button onclick="window.counted = (window.counted || 0) + 1">Count</button>
      <script>addEventListener('mousedown', () => { window.presses = (window.presses || 0) + 1; }, true);</script></body>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const page = orkas.page!;
  try {
    const cid = (await orkas.invoke<any>('conversations.create', { title: 'Prompts and tabs' })).conversation.conversation_id;
    await page.evaluate(async id => {
      await (window as any).loadConversations(); (window as any).setView('conversation', id);
      (window as any).ConversationInfo.openAndSetTab('browser');
    }, cid);
    await orkas.electronApp!.evaluate(async ({ BrowserWindow }, args) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      const req = (process as any).mainModule.require;
      req(args.root + '/src/main/features/web_assist.ts').bindWebAssistConversation('account-e2e', args.cid, BrowserWindow.getAllWindows()[0].webContents);
      req(args.root + '/src/main/features/web_assist_lifecycle.ts').beginBrowserTaskRun('account-e2e', args.cid, 'prompts-run');
      (globalThis as any).__promptsTool = req(args.root + '/src/main/features/group_chat/browser_tool.ts').buildConversationBrowserTool('account-e2e', args.cid);
    }, { cid, root: path.resolve(__dirname, '../..') });
    const call = async (input: Record<string, unknown>): Promise<any> => JSON.parse((await orkas.electronApp!.evaluate(async (_e, input) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return (globalThis as any).__promptsTool.execute(input, {
        state: { toolResultInlineLedger: { initialTokens: 10_000, remainingTokens: 10_000, perResultTokens: 10_000 } },
      });
    }, input)).content);
    const inPage = (url: string, expression: string) => orkas.electronApp!.evaluate(({ webContents }, args) => webContents.getAllWebContents()
      .find(contents => contents.getURL() === args.url)!.executeJavaScript(args.expression), { url, expression });
    const view = (url: string) => orkas.electronApp!.evaluate(({ BrowserWindow, WebContentsView }, target) => {
      const found = BrowserWindow.getAllWindows()[0].contentView.children.find(item => item instanceof WebContentsView
        && (item as InstanceType<typeof WebContentsView>).webContents.getURL() === target) as InstanceType<typeof WebContentsView>;
      return { visible: found.getVisible(), bounds: found.getBounds() };
    }, url);
    /** The native page is visible and never over the prompt. */
    const inSight = async (url: string, prompt: ReturnType<typeof page.locator>) => {
      await expect(prompt).toBeVisible();
      await expect.poll(async () => {
        const box = (await prompt.boundingBox())!;
        const native = await view(url);
        return native.visible && native.bounds.height >= 80 && native.bounds.y >= box.y + box.height - 1;
      }, { message: 'page view below the prompt' }).toBe(true);
      await expect(page.locator('.web-assist-status')).toHaveText('Waiting for you');
    };
    const dialog = page.locator('.web-assist-page-dialog');
    const permission = page.locator('.web-assist-permission-prompt:not(.web-assist-page-dialog)');

    const url = `${origin}/first`;
    const tabId = (await call({ operation: 'open', url })).active_tab_id;
    expect(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    const read = await call({ operation: 'observe', tab_id: tabId });
    const ref = (label: string) => elementsOf(read).find(item => item.label === label)!.ref;
    await expect.poll(async () => (await view(url)).visible).toBe(true);
    const before = (await view(url)).bounds;

    // A confirm the AI opened: the page it asks about stays in sight, and
    // clicks meant for it while it is held never reach it afterwards.
    const asked = await call({ operation: 'act', tab_id: tabId, element_ref: ref('Delete'), page_action: 'click' });
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: true, dialog_type: 'confirm' });
    await inSight(url, dialog);
    await page.screenshot({ path: testInfo.outputPath('confirm-row.png') });
    await orkas.electronApp!.evaluate(({ webContents }, target) => {
      const contents = webContents.getAllWebContents().find(item => item.getURL() === target)!;
      for (const type of ['mouseDown', 'mouseUp'] as const) contents.sendInputEvent({ type, button: 'left', clickCount: 1, x: 200, y: 60 });
    }, url);
    await dialog.locator('[data-act="cancel-dialog"]').click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => inPage(url, 'window.answer')).toBe('false');
    expect(await inPage(url, 'window.presses || 0')).toBe(1);
    // The person's cancel reaches the AI with its refused answer and its next
    // read, and reading needs neither control nor a size change.
    const cancelled = { user_answers: [{ dialog_type: 'confirm', answer: 'cancel', message: 'Delete it for good?' }], user_answers_note: expect.any(String) };
    expect(await call({ operation: 'act', tab_id: tabId, page_id: asked.page_id, element_ref: 'e1', page_action: 'click' }))
      .toMatchObject({ ok: false, code: 'user_controlled', ...cancelled });
    expect(await call({ operation: 'wait', tab_id: tabId, timeout_ms: 500 }))
      .toMatchObject({ ok: false, code: 'user_controlled', error: expect.stringContaining('You can observe it now'), ...cancelled });
    expect(await call({ operation: 'observe', tab_id: tabId, viewport: '390x844' })).toMatchObject({ ok: false, code: 'user_controlled' });
    expect(await call({ operation: 'observe', tab_id: tabId, viewport: 'fit' })).toMatchObject({ ok: true, ...cancelled });
    expect(await call({ operation: 'observe', tab_id: tabId })).not.toHaveProperty('user_answers');
    await expect.poll(async () => (await view(url)).bounds).toEqual(before);

    // A confirm the person's own press opened cannot wait for their release.
    await orkas.electronApp!.evaluate(async ({ webContents }, target) => {
      const contents = webContents.getAllWebContents().find(item => item.getURL() === target)!;
      const box = await contents.executeJavaScript('(() => { const r = document.getElementById("press").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
      const zoom = contents.getZoomFactor();
      contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: Math.round(box.x * zoom), y: Math.round(box.y * zoom) });
    }, url);
    await inSight(url, dialog);
    await dialog.locator('[data-act="accept-dialog"]').click();
    await expect.poll(() => inPage(url, 'window.pressed')).toBe('true');
    await orkas.electronApp!.evaluate(({ webContents }, target) => webContents.getAllWebContents().find(item => item.getURL() === target)!
      .sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: 5, y: 5 }), url);
    await expect.poll(async () => (await view(url)).bounds).toEqual(before);
    await page.locator('.web-assist-shell [data-act="handback"]').click();

    // A message too long for the row scrolls alone: the site and the answers stay.
    await inPage(url, 'setTimeout(() => document.getElementById("long").click()); true');
    await inSight(url, dialog);
    expect(await dialog.evaluate(form => {
      const box = form.getBoundingClientRect();
      const message = form.querySelector('.web-assist-permission-message')!;
      const inside = (selector: string) => {
        const item = form.querySelector(selector)!.getBoundingClientRect();
        return item.height > 0 && item.top >= box.top && item.bottom <= box.bottom;
      };
      return { site: inside('.web-assist-prompt-title'), cancel: inside('[data-act="cancel-dialog"]'),
        accept: inside('[data-act="accept-dialog"]'), scrolls: message.scrollHeight > message.clientHeight && message.clientHeight > 20, top: message.scrollTop };
    })).toEqual({ site: true, cancel: true, accept: true, scrolls: true, top: 0 });
    await dialog.locator('[data-act="cancel-dialog"]').click();
    await expect.poll(() => inPage(url, 'window.long')).toBe('false');
    await page.locator('.web-assist-shell [data-act="handback"]').click();

    // A site permission.
    await inPage(url, 'document.getElementById("allow").click(); true');
    await inSight(url, permission);
    await expect(permission.locator('[data-act="deny-permission"]')).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('permission-row.png') });
    await permission.locator('[data-act="deny-permission"]').click();
    await expect.poll(() => inPage(url, 'window.permission')).toBe('denied');
    expect(await call({ operation: 'observe', tab_id: tabId })).toMatchObject({ ok: true,
      user_answers: expect.arrayContaining([expect.objectContaining({ dialog_type: 'permission', answer: 'deny', permission: 'notifications' })]) });
    await expect.poll(async () => (await view(url)).bounds).toEqual(before);

    // The strip shows the current tab however many there are.
    const current = () => page.evaluate(() => {
      const strip = document.querySelector('.web-assist-tabs')!.getBoundingClientRect();
      const active = document.querySelector('.web-assist-tab.is-active')! as HTMLElement;
      const box = active.getBoundingClientRect();
      return { title: active.querySelector('.web-assist-tab-title')!.textContent, inView: box.left >= strip.left - 1 && box.right <= strip.right + 1 };
    });
    // Not a click: a window that is not presented withholds renderer activation.
    const activate = async (id: string) => expect(await orkas.invoke<any>('webAssist.activateTab', { tabId: id })).toMatchObject({ ok: true });
    const ids: string[] = [];
    for (const name of ['b', 'c', 'd', 'e', 'f', 'g']) {
      ids.push((await call({ operation: 'open', url: `${origin}/${name}` })).active_tab_id);
      expect(await call({ operation: 'wait', tab_id: ids.at(-1) })).toMatchObject({ ok: true });
      await expect.poll(current).toEqual({ title: `Page /${name}`, inView: true });
    }
    await activate(tabId);
    await expect.poll(current).toEqual({ title: 'Page /first', inView: true });
    await page.evaluate(() => { document.querySelector('.web-assist-tabs')!.scrollLeft = 60; });
    await call({ operation: 'observe', tab_id: tabId });
    expect(await page.evaluate(() => document.querySelector('.web-assist-tabs')!.scrollLeft)).toBe(60);

    // A tab closed before it cannot push a current tab out of view.
    await activate(ids[1]);
    await expect.poll(current).toEqual({ title: 'Page /c', inView: true });
    await page.evaluate(() => {
      const strip = document.querySelector('.web-assist-tabs')!;
      strip.scrollLeft += document.querySelector('.web-assist-tab.is-active')!.getBoundingClientRect().left - strip.getBoundingClientRect().left;
    });
    await expect.poll(current).toEqual({ title: 'Page /c', inView: true });
    expect(await orkas.invoke<any>('webAssist.closeTab', { tabId })).toMatchObject({ ok: true });
    await expect(page.locator(`.web-assist-tab[data-tab-id="${tabId}"]`)).toHaveCount(0);
    expect(await current()).toEqual({ title: 'Page /c', inView: true });
    await page.locator('.web-assist-tabs').screenshot({ path: testInfo.outputPath('active-tab-after-neighbor-closed.png') });

    // Closing the current tab moves to its neighbor, by either party.
    await activate(ids[2]);
    await expect.poll(current).toEqual({ title: 'Page /d', inView: true });
    await page.locator(`.web-assist-tab[data-tab-id="${ids[2]}"] .web-assist-tab-close`).click();
    await expect.poll(current).toEqual({ title: 'Page /e', inView: true });
    expect(await call({ operation: 'navigate', tab_id: ids[5], navigation: 'reload' })).toMatchObject({ ok: true });
    await activate(ids[5]);
    await expect.poll(current).toEqual({ title: 'Page /g', inView: true });
    expect(await call({ operation: 'close', tab_id: ids[5] })).toMatchObject({ ok: true });
    await expect.poll(current).toEqual({ title: 'Page /f', inView: true });

    // A person scrolling as a default wait starts: it outlasts their hold.
    const last = `${origin}/f`;
    const wheel = () => orkas.electronApp!.evaluate(({ webContents }, target) => webContents.getAllWebContents().find(item => item.getURL() === target)!
      .sendInputEvent({ type: 'mouseWheel', x: 60, y: 60, deltaX: 0, deltaY: -40 }), last);
    await wheel();
    await expect.poll(async () => (await call({ operation: 'tabs' })).tabs.find((item: any) => item.tab_id === ids[4]).user_controlled).toBe(true);
    expect(await call({ operation: 'wait', tab_id: ids[4], wait_condition: 'idle', timeout_ms: 1500 }))
      .toMatchObject({ ok: false, code: 'user_controlled', condition: 'idle', retry_after_ms: 10_000 });
    const outlasted = await call({ operation: 'wait', tab_id: ids[4] });
    expect(outlasted, JSON.stringify(outlasted)).toMatchObject({ ok: true, condition: 'loaded' });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
