import { createServer } from 'node:http';
import path from 'node:path';
import { expect, OrkasTestApp, test as base } from './fixtures/orkas';
import { elementsOf } from './fixtures/observed-elements';

// Native pointer input needs a painted page; keep the owner window visible.
const test = base.extend<{ visibleOrkas: OrkasTestApp }>({
  visibleOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { nativeWindowVisible: true });
    try { await app.launch(); await use(app); } finally { await app.dispose(); }
  },
});

const page = (body: string) => `<!doctype html><meta charset="utf-8"><style>body{font:16px sans-serif;margin:20px}
  label{display:block;margin:6px 0}</style><body>${body}</body>`;

/** The result in the failure message, so a refusal names its code. */
const expectResult = (result: any) => expect(result, JSON.stringify(result));

test('an act batch runs a form on one read and stops at a refusal, a cover, a dialog or a navigation', async ({ visibleOrkas: orkas }) => {
  // Playwright dismisses an unattended page dialog itself; observe only, so
  // the host answers it (as in the dialogs E2E).
  orkas.electronApp!.context().on('page', page => page.on('dialog', () => {}));
  const orders: any[] = [];
  const server = createServer((request, response) => {
    const url = String(request.url || '/');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url === '/order' && request.method === 'POST') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => { orders.push(JSON.parse(body)); response.end('Order received for ' + JSON.parse(body).fullname); });
      return;
    }
    if (url === '/next') { response.end(page('<h1>Second page</h1><label>Note <input name="note"></label>')); return; }
    if (url.startsWith('/search')) {
      response.end(page(`<h1>Results for ${new URL(url, 'http://x').searchParams.get('q')}</h1>`));
      return;
    }
    response.end(page(`<h1>Checkout</h1>
      <form id="f">
        <label>Full name <input name="fullname"></label>
        <label>Address <input name="address"></label>
        <label>Country <select name="country"><option value="">Choose</option><option value="cn">China</option><option value="jp">Japan</option></select></label>
        <label><input type="checkbox" name="agree"> I agree to the terms</label>
        <button>Place order</button>
      </form>
      <p id="r" role="status"></p>
      <button disabled>Disabled action</button>
      <a href="/next">Next page</a>
      <button onclick="if (confirm('Delete the draft?')) r.textContent = 'Draft deleted'">Delete draft</button>
      <button onclick="menu.hidden = false">Open menu</button>
      <button onclick="window.saved = (window.saved || 0) + 1">Save</button>
      <div id="menu" hidden style="position:fixed;inset:0;background:#fff"><button onclick="menu.hidden = true">Close menu</button></div>
      <form action="/search"><input name="q" aria-label="Search"></form>
      <script>f.addEventListener('submit', e => { e.preventDefault(); const v = f.elements;
        fetch('/order', { method: 'POST', body: JSON.stringify({ fullname: v.fullname.value, address: v.address.value,
          country: v.country.value, agree: v.agree.checked, trusted: e.isTrusted }) }).then(x => x.text()).then(t => { r.textContent = t; }); });</script>`));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const cid = (await orkas.invoke<any>('conversations.create', { title: 'Act batch' })).conversation.conversation_id;
    await orkas.page!.evaluate(async id => {
      await (window as any).loadConversations(); (window as any).setView('conversation', id);
      (window as any).ConversationInfo.openAndSetTab('browser');
    }, cid);
    await orkas.electronApp!.evaluate(async ({ BrowserWindow }, args) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      const req = (process as any).mainModule.require;
      req(args.root + '/src/main/features/web_assist.ts').bindWebAssistConversation('account-e2e', args.cid, BrowserWindow.getAllWindows()[0].webContents);
      req(args.root + '/src/main/features/web_assist_lifecycle.ts').beginBrowserTaskRun('account-e2e', args.cid, 'batch-run');
      (globalThis as any).__batchTool = req(args.root + '/src/main/features/group_chat/browser_tool.ts').buildConversationBrowserTool('account-e2e', args.cid);
    }, { cid, root: path.resolve(__dirname, '../..') });
    const call = async (input: Record<string, unknown>): Promise<any> => {
      const result = await orkas.electronApp!.evaluate(async (_e, input) => {
        await new Promise<void>(resolve => setImmediate(resolve));
        return (globalThis as any).__batchTool.execute(input, {
          state: { toolResultInlineLedger: { initialTokens: 10_000, remainingTokens: 10_000, perResultTokens: 10_000 } },
        });
      }, input);
      return JSON.parse(result.content);
    };
    const inPage = (expression: string) => orkas.electronApp!.evaluate(({ webContents }, args) => {
      const target = webContents.getAllWebContents().find(contents => contents.getURL().startsWith(args.origin))!;
      return target.executeJavaScript(args.expression);
    }, { origin, expression });
    const ref = (read: any, label: string) => {
      // A label wrapping a select also reads its options ("Country Choose China Japan").
      const element = elementsOf(read).find(item => item.label === label || item.label.startsWith(label + ' '));
      expect(element, `${label} in ${read.text}`).toBeTruthy();
      return element!.ref;
    };

    const tabId = (await call({ operation: 'open', url: origin })).active_tab_id;
    expectResult(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });

    // A whole form, its choices and the submit in one call; one read follows.
    let read = await call({ operation: 'observe', tab_id: tabId });
    const form = await call({ operation: 'act', tab_id: tabId, steps: [
      { element_ref: ref(read, 'Full name'), page_action: 'fill', text: '李雷' },
      { element_ref: ref(read, 'Address'), page_action: 'fill', text: '上海市浦东新区世纪大道100号' },
      { element_ref: ref(read, 'Country'), page_action: 'select', text: 'Japan' },
      { element_ref: ref(read, 'I agree to the terms'), page_action: 'check' },
      { element_ref: ref(read, 'Place order'), page_action: 'click' },
    ] });
    expectResult(form).toMatchObject({ ok: true, outcome: 'acted', steps_done: 5, steps_total: 5, observed: { scope: 'viewport' } });
    await expect.poll(() => orders.length).toBe(1);
    expect(orders[0]).toEqual({ fullname: '李雷', address: '上海市浦东新区世纪大道100号', country: 'jp', agree: true, trusted: true });
    await expect.poll(() => inPage('r.textContent')).toBe('Order received for 李雷');

    // A refused step stops the batch: the steps after it do not run. Fills
    // alone leave the read current, so no read follows.
    read = await call({ operation: 'observe', tab_id: tabId });
    const refused = await call({ operation: 'act', tab_id: tabId, page_id: read.page_id, steps: [
      { element_ref: ref(read, 'Full name'), page_action: 'fill', text: 'Han Meimei' },
      { element_ref: ref(read, 'Disabled action'), page_action: 'click' },
      { element_ref: ref(read, 'Address'), page_action: 'fill', text: 'never written' },
    ] });
    expectResult(refused).toMatchObject({ ok: false, code: 'element_disabled', failed_step: 2, steps_done: 1, steps_total: 3 });
    expect(refused).not.toHaveProperty('observed');
    expect(await inPage('f.elements.fullname.value')).toBe('Han Meimei');
    expect(await inPage('f.elements.address.value')).toBe('上海市浦东新区世纪大道100号');

    // A layer the first step opened covers the next target: the batch stops,
    // names the cover without refs from the retired read, and reads the page.
    const covered = await call({ operation: 'act', tab_id: tabId, steps: [
      { element_ref: ref(read, 'Open menu'), page_action: 'click' },
      { element_ref: ref(read, 'Save'), page_action: 'click' },
    ] });
    expectResult(covered).toMatchObject({ ok: false, code: 'element_obscured', failed_step: 2, steps_done: 1,
      covered_by: 'overlay "Close menu"; controls: button "Close menu"', observed: { page_id: expect.any(String) } });
    expect(await inPage('window.saved || 0')).toBe(0);
    expectResult(await call({ operation: 'act', tab_id: tabId, page_id: covered.observed.page_id,
      element_ref: ref(covered.observed, 'Close menu'), page_action: 'click' })).toMatchObject({ ok: true });

    // A browser dialog a step opens ends the batch; the dialog is answered alone.
    read = await call({ operation: 'observe', tab_id: tabId });
    const dialog = await call({ operation: 'act', tab_id: tabId, steps: [
      { element_ref: ref(read, 'Delete draft'), page_action: 'click' },
      { element_ref: ref(read, 'Save'), page_action: 'click' },
    ] });
    expectResult(dialog).toMatchObject({ ok: false, code: 'batch_stopped', dialog_type: 'confirm', steps_done: 1, steps_total: 2 });
    // The open dialog holds the page; answer it before reading page state.
    expectResult(await call({ operation: 'act', tab_id: tabId, page_id: dialog.page_id, element_ref: ref(dialog, 'OK'), page_action: 'click' }))
      .toMatchObject({ ok: true });
    await expect.poll(() => inPage('r.textContent')).toBe('Draft deleted');
    expect(await inPage('window.saved || 0')).toBe(0);

    // A step that leaves the page ends the batch; the read shows where it went.
    read = await call({ operation: 'observe', tab_id: tabId });
    const moved = await call({ operation: 'act', tab_id: tabId, steps: [
      { element_ref: ref(read, 'Next page'), page_action: 'click' },
      { element_ref: ref(read, 'Full name'), page_action: 'fill', text: 'never written' },
    ] });
    expectResult(moved).toMatchObject({ ok: false, code: 'page_changed', failed_step: 2, steps_done: 1, steps_total: 2 });
    expect(moved.observed.text).toContain('Second page');

    // A search box: type, then Enter, as one call ending on the results.
    expectResult(await call({ operation: 'navigate', tab_id: tabId, navigation: 'goto', url: origin })).toMatchObject({ ok: true });
    expectResult(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    read = await call({ operation: 'observe', tab_id: tabId });
    const search = await call({ operation: 'act', tab_id: tabId, steps: [
      { element_ref: ref(read, 'Search'), page_action: 'fill', text: 'orkas' },
      { element_ref: ref(read, 'Search'), page_action: 'press', keys: 'Enter' },
    ] });
    expectResult(search).toMatchObject({ ok: true, steps_done: 2, steps_total: 2 });
    expect(search.observed.text).toContain('Results for orkas');
    expect(orders).toHaveLength(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// What a page opens a moment after a step returned is as much a reason to stop
// as what it opens at once, and a step only counts when its input went out.
test('an act batch stops at decisions and alerts that open late, counts only sent steps, and never answers one by default', async ({ visibleOrkas: orkas }) => {
  test.setTimeout(120_000);
  orkas.electronApp!.context().on('page', page => page.on('dialog', () => {}));
  const opens: Record<string, string> = {
    permission: 'Notification.requestPermission()',
    file: 'file.click()',
    confirm: "window.answer = String(confirm('Pay now?'))",
    alert: "alert('Name is required')",
  };
  const server = createServer((request, response) => {
    const url = new URL(String(request.url || '/'), 'http://x');
    const script = opens[url.searchParams.get('open') || ''] || '';
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url.searchParams.get('open') === 'press') {
      response.end(page(`<button onmousedown="confirm('Held')" onclick="window.first = 1">First</button>
        <button onclick="window.second = 1">Second</button><button>Third</button>`));
      return;
    }
    response.end(page(`<button onclick="setTimeout(() => { ${script.replace(/"/g, '&quot;')} }, ${Number(url.searchParams.get('after')) || 0})">First</button>
      <button onclick="window.second = (window.second || 0) + 1">Second</button>
      <button onclick="window.third = (window.third || 0) + 1">Third</button>
      <input type="file" id="file" style="display:none">`));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const cid = (await orkas.invoke<any>('conversations.create', { title: 'Late decisions' })).conversation.conversation_id;
    await orkas.page!.evaluate(async id => {
      await (window as any).loadConversations(); (window as any).setView('conversation', id);
      (window as any).ConversationInfo.openAndSetTab('browser');
    }, cid);
    await orkas.electronApp!.evaluate(async ({ BrowserWindow }, args) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      const req = (process as any).mainModule.require;
      req(args.root + '/src/main/features/web_assist.ts').bindWebAssistConversation('account-e2e', args.cid, BrowserWindow.getAllWindows()[0].webContents);
      req(args.root + '/src/main/features/web_assist_lifecycle.ts').beginBrowserTaskRun('account-e2e', args.cid, 'late-run');
      (globalThis as any).__lateTool = req(args.root + '/src/main/features/group_chat/browser_tool.ts').buildConversationBrowserTool('account-e2e', args.cid);
    }, { cid, root: path.resolve(__dirname, '../..') });
    const call = async (input: Record<string, unknown>): Promise<any> => JSON.parse((await orkas.electronApp!.evaluate(async (_e, input) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return (globalThis as any).__lateTool.execute(input, {
        state: { toolResultInlineLedger: { initialTokens: 10_000, remainingTokens: 10_000, perResultTokens: 10_000 } },
      });
    }, input)).content);
    const start = async (open: string, after: number) => {
      const url = `${origin}/?open=${open}&after=${after}`;
      const tabId = (await call({ operation: 'open', url })).active_tab_id;
      expectResult(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
      const read = await call({ operation: 'observe', tab_id: tabId });
      const ref = (label: string) => elementsOf(read).find(item => item.label === label)!.ref;
      const clicks = () => orkas.electronApp!.evaluate(({ webContents }, target) => webContents.getAllWebContents()
        .find(contents => contents.getURL() === target)!.executeJavaScript('({ second: window.second || 0, third: window.third || 0, answer: window.answer })'), url);
      return { tabId, ref, clicks, run: () => call({ operation: 'act', tab_id: tabId,
        steps: ['First', 'Second', 'Third'].map(label => ({ element_ref: ref(label), page_action: 'click' })) }) };
    };
    /** Answer whatever is open with its own Cancel or Deny. */
    const dismiss = async (tabId: string) => {
      const open = await call({ operation: 'observe', tab_id: tabId });
      if (open.dialog_type) expectResult(await call({ operation: 'act', tab_id: tabId, page_id: open.page_id, page_action: 'press', keys: 'Escape' })).toMatchObject({ ok: true });
      return open.dialog_type;
    };

    // [what opens, when, steps that went out]
    for (const [open, after, sent] of [['permission', 150, 1], ['file', 0, 1], ['confirm', 150, 1], ['confirm', 600, 2]] as const) {
      const { tabId, clicks, run } = await start(open, after);
      const result = await run();
      expectResult(result).toMatchObject({ ok: false, code: 'batch_stopped', steps_done: sent, steps_total: 3,
        dialog_type: open === 'file' ? 'file_chooser' : open });
      expect(result.error).toContain(`opened after step ${sent}; ${sent === 2 ? 'step 3' : 'steps 2-3'} did not run`);
      await dismiss(tabId);
      expect(await clicks()).toMatchObject({ second: sent - 1, third: 0 });
      await call({ operation: 'close', tab_id: tabId });
    }

    // A dialog the press itself opened kept the click from completing: the
    // step does not count.
    const held = await start('press', 0);
    const halfway = await held.run();
    expectResult(halfway).toMatchObject({ ok: false, code: 'batch_stopped', dialog_type: 'confirm', steps_done: 0, steps_total: 3 });
    expect(halfway.error).toContain('opened before step 1 was sent; steps 1-3 did not run');
    await dismiss(held.tabId);
    expect(await held.clicks()).toMatchObject({ second: 0 });
    await call({ operation: 'close', tab_id: held.tabId });

    // An alert the host dismisses may say why the rest should not run.
    const alerted = await start('alert', 150);
    const stopped = await alerted.run();
    expectResult(stopped).toMatchObject({ ok: false, code: 'page_changed', failed_step: 2, steps_done: 1,
      observed: { dismissed_dialogs: [{ type: 'alert', message: 'Name is required' }] } });
    expect(stopped.error).toContain('raised an alert after step 1; steps 2-3 did not run');
    expect(await alerted.clicks()).toMatchObject({ second: 0, third: 0 });
    await call({ operation: 'close', tab_id: alerted.tabId });

    // A confirm that opens after an act returns is reported with it. The next
    // act, planned for the page and naming no page_id, must not answer it.
    for (const steps of [false, true]) {
      const { tabId, ref, clicks } = await start('confirm', 200);
      const acted = await call({ operation: 'act', tab_id: tabId, ...(steps
        ? { steps: [{ element_ref: ref('First'), page_action: 'click' }] } : { element_ref: ref('First'), page_action: 'click' }) });
      expectResult(acted).toMatchObject({ ok: true, outcome: 'acted', observed: { dialog_type: 'confirm' } });
      expect(ref('First')).toBe('e1');
      expectResult(await call({ operation: 'act', tab_id: tabId, element_ref: 'e1', page_action: 'click' })).toMatchObject({ ok: false, code: 'decision_open' });
      expectResult(await call({ operation: 'act', tab_id: tabId, steps: [{ element_ref: 'e1', page_action: 'click' }] })).toMatchObject({ ok: false, code: 'decision_open' });
      expectResult(await call({ operation: 'act', tab_id: tabId, page_id: acted.observed.page_id, element_ref: 'e2', page_action: 'click' })).toMatchObject({ ok: true });
      await expect.poll(async () => (await clicks()).answer).toBe('false');
      await call({ operation: 'close', tab_id: tabId });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
