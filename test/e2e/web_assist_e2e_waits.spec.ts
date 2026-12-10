import { createServer } from 'node:http';
import path from 'node:path';
import { expect, OrkasTestApp, test as base } from './fixtures/orkas';
import { elementsOf } from './fixtures/observed-elements';

// The visible owner keeps the task page a visible document, as when a user
// watches the task; a hidden page never counts as still.
const test = base.extend<{ visibleOrkas: OrkasTestApp }>({
  visibleOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { nativeWindowVisible: true });
    try { await app.launch(); await use(app); } finally { await app.dispose(); }
  },
});

async function browserTool(orkas: OrkasTestApp, title: string) {
  const cid = (await orkas.invoke<any>('conversations.create', { title })).conversation.conversation_id;
  await orkas.page!.evaluate(async id => {
    await (window as any).loadConversations(); (window as any).setView('conversation', id);
    (window as any).ConversationInfo.openAndSetTab('browser');
  }, cid);
  await orkas.electronApp!.evaluate(async ({ BrowserWindow }, args) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    const req = (process as any).mainModule.require;
    req(args.root + '/src/main/features/web_assist.ts').bindWebAssistConversation('account-e2e', args.cid, BrowserWindow.getAllWindows()[0].webContents);
    req(args.root + '/src/main/features/web_assist_lifecycle.ts').beginBrowserTaskRun('account-e2e', args.cid, 'waits-run');
    (globalThis as any).__waitsTool = req(args.root + '/src/main/features/group_chat/browser_tool.ts').buildConversationBrowserTool('account-e2e', args.cid);
  }, { cid, root: path.resolve(__dirname, '../..') });
  return async (input: Record<string, unknown>): Promise<any> => {
    const result = await orkas.electronApp!.evaluate(async (_e, input) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return (globalThis as any).__waitsTool.execute(input, {
        state: { toolResultInlineLedger: { initialTokens: 10_000, remainingTokens: 10_000, perResultTokens: 10_000 } },
      });
    }, input);
    return JSON.parse(result.content);
  };
}

/** The result in the failure message, so a refusal names its code. */
const expectResult = (result: any) => expect(result, JSON.stringify(result));

const page = (body: string) => `<!doctype html><meta charset="utf-8"><style>body{font:16px sans-serif;margin:20px}
  .gap{height:1400px} #toast{min-height:20px}</style><body>${body}</body>`;

test('the read after an action shows the screen it acted on, alerts included', async ({ visibleOrkas: orkas }) => {
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(page(`<h1>Draft editor</h1><p>Intro paragraph at the very top.</p>
      <div role="alert" id="alert"></div>
      <div class="gap">${'Long body line. '.repeat(200)}</div>
      <h2>Finish</h2><p>Bottom section text.</p>
      <button onclick="document.getElementById('toast').textContent='Draft saved near the button';
        document.getElementById('alert').textContent='Saved: 2 fields need review'">Save draft</button>
      <p id="toast"></p><div class="gap"></div><p>Footer far below.</p>`));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const call = await browserTool(orkas, 'On-screen read');
    const tabId = (await call({ operation: 'open', url: origin })).active_tab_id;
    expect(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    const whole = await call({ operation: 'observe', tab_id: tabId });
    // A whole-page observe is unchanged: it reads from the top.
    expect(whole.text).toContain('Intro paragraph at the very top.');
    expect(whole).not.toHaveProperty('scope');
    const save = elementsOf(whole).find(element => element.label === 'Save draft')!;
    const clicked = await call({ operation: 'act', tab_id: tabId, page_id: whole.page_id, element_ref: save.ref, page_action: 'click' });
    expect(clicked, JSON.stringify(clicked)).toMatchObject({ ok: true, outcome: 'acted', observed: { scope: 'viewport' } });
    const seen = String(clicked.observed.text);
    expect(seen).toContain('Draft saved near the button');
    // The alert sits at the top of the page, off screen, and is read anyway.
    expect(seen).toContain('Saved: 2 fields need review');
    expect(seen).not.toContain('Intro paragraph at the very top.');
    expect(seen).not.toContain('Footer far below.');
    expect(seen).toMatch(/\[on screen only; off screen: about \d+ characters.* above.*observe reads the whole page\]$/);
    // The control keeps its whole-page ref, and the read's page_id drives the next act.
    expect(seen).toContain(`[${save.ref} button "Save draft"]`);
    expect(clicked.observed).not.toHaveProperty('frames');
    expect(await call({ operation: 'act', tab_id: tabId, page_id: clicked.observed.page_id, element_ref: save.ref, page_action: 'click' }))
      .toMatchObject({ ok: true });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('waits for text or an element to go, an address, and quiet; a still page ends a wait early', async ({ visibleOrkas: orkas }) => {
  let slowHits = 0;
  const server = createServer((request, response) => {
    const url = String(request.url || '/');
    if (url === '/slow') {
      slowHits += 1;
      setTimeout(() => { response.setHeader('Content-Type', 'text/plain'); response.end('Report ready'); }, 1500);
      return;
    }
    if (url === '/tick') { response.end('ok'); return; }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url.startsWith('/done')) { response.end(page('<h1>Step two</h1>')); return; }
    if (url === '/polling') {
      response.end(page(`<p>Live feed</p><script>setInterval(() => fetch('/tick').catch(() => {}), 300)</script>`));
      return;
    }
    response.end(page(`<h1>Uploads</h1><p id="loading">Loading files…</p><button id="cancel">Cancel upload</button>
      <button onclick="setTimeout(() => { location.href = '/done?step=2'; }, 800)">Continue</button>
      <button onclick="fetch('/slow').then(r => r.text()).then(t => { document.getElementById('report').textContent = t; })">Build report</button>
      <p id="report"></p>
      <script>setTimeout(() => { document.getElementById('loading').remove(); document.getElementById('cancel').remove(); }, 1200);</script>`));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const call = await browserTool(orkas, 'Waits');
    const tabId = (await call({ operation: 'open', url: origin })).active_tab_id;
    expect(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    const first = await call({ operation: 'observe', tab_id: tabId });
    const cancel = elementsOf(first).find(element => element.label === 'Cancel upload')!;
    expect(cancel).toBeTruthy();

    // An element from the current read goes away (page_id defaults to that read).
    const elementGone = await call({ operation: 'wait', tab_id: tabId, wait_condition: 'element_gone', element_ref: cancel.ref, timeout_ms: 8000 });
    expect(elementGone, JSON.stringify(elementGone)).toMatchObject({ ok: true, condition: 'element_gone' });
    expect(await call({ operation: 'wait', tab_id: tabId, wait_condition: 'text_gone', text: 'Loading files', timeout_ms: 8000 }))
      .toMatchObject({ ok: true, condition: 'text_gone' });

    // Quiet: the report request takes 1.5 s; idle waits for it and its render.
    const afterGone = await call({ operation: 'observe', tab_id: tabId });
    const build = elementsOf(afterGone).find(element => element.label === 'Build report')!;
    expect(await call({ operation: 'act', tab_id: tabId, page_id: afterGone.page_id, element_ref: build.ref, page_action: 'click' }))
      .toMatchObject({ ok: true });
    const idle = await call({ operation: 'wait', tab_id: tabId, wait_condition: 'idle', timeout_ms: 8000 });
    expect(idle, JSON.stringify(idle)).toMatchObject({ ok: true, condition: 'idle' });
    expect(slowHits).toBe(1);
    expect((await call({ operation: 'observe', tab_id: tabId })).text).toContain('Report ready');

    // A still page: the text cannot appear, so the wait ends long before 15 s.
    const started = Date.now();
    const still = await call({ operation: 'wait', tab_id: tabId, wait_condition: 'text', text: 'Never shown on this page', timeout_ms: 15_000 });
    expect(still, JSON.stringify(still)).toMatchObject({ ok: false, code: 'wait_page_still', condition: 'text' });
    expect(Date.now() - started).toBeLessThan(8_000);

    // An address after a delayed navigation.
    const beforeNav = await call({ operation: 'observe', tab_id: tabId });
    const next = elementsOf(beforeNav).find(element => element.label === 'Continue')!;
    expect(await call({ operation: 'act', tab_id: tabId, page_id: beforeNav.page_id, element_ref: next.ref, page_action: 'click' }))
      .toMatchObject({ ok: true });
    expect(await call({ operation: 'wait', tab_id: tabId, wait_condition: 'url', text: '/done?step=2', timeout_ms: 8000 }))
      .toMatchObject({ ok: true, condition: 'url' });

    // A page that keeps fetching is never still; the wait runs to its timeout.
    expect(await call({ operation: 'navigate', tab_id: tabId, navigation: 'goto', url: `${origin}/polling` })).toMatchObject({ ok: true });
    expect(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    const busy = Date.now();
    expect(await call({ operation: 'wait', tab_id: tabId, wait_condition: 'text', text: 'Never shown on this page', timeout_ms: 4000 }))
      .toMatchObject({ ok: false, code: 'wait_timeout' });
    expect(Date.now() - busy).toBeGreaterThanOrEqual(3_900);
    // Stop the feed before its server goes away.
    expect(await call({ operation: 'close', tab_id: tabId })).toMatchObject({ ok: true });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a covered control names what covers it and the refs that close it', async ({ visibleOrkas: orkas }) => {
  const gap = '<div class="gap"></div>';
  const subscribe = `<button onclick="window.subscribed=(window.subscribed||0)+1">Subscribe</button>`;
  const server = createServer((request, response) => {
    const url = String(request.url || '/');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url === '/inner') { response.end(page('<button onclick="window.innerClicks=(window.innerClicks||0)+1">Inner button</button>')); return; }
    if (url === '/modal') {
      response.end(page(`<h1>Shop</h1>${gap}${subscribe}${gap}
        <div style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div>
        <div role="dialog" aria-labelledby="modal-title" style="position:fixed;top:10px;left:10px;width:320px;height:90px;background:#fff">
          <h2 id="modal-title">Join our newsletter</h2><button aria-label="Close" onclick="location.reload()">×</button></div>`));
      return;
    }
    if (url === '/framed') {
      response.end(page(`<h1>Embedded form</h1><iframe src="/inner" style="width:480px;height:220px;display:block"></iframe>
        <div role="dialog" aria-label="Cookie consent" style="position:fixed;inset:0;background:rgba(255,255,255,.95)">
          <p>We use cookies.</p><button onclick="this.parentElement.remove()">Accept all</button></div>`));
      return;
    }
    // A consent banner over the lower part of the screen, as most sites show it.
    response.end(page(`<h1>Blog</h1>${gap}${subscribe}${gap}
      <div role="dialog" aria-label="Cookie consent" style="position:fixed;left:0;right:0;top:30%;bottom:0;background:#fff">
        <p>We use cookies to improve this site.</p><a href="/privacy">Privacy policy</a>
        <button onclick="this.parentElement.remove()">Accept all</button>
        <button onclick="this.parentElement.remove()">Reject all</button></div>`));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const inPage = (url: string, expression: string) => orkas.electronApp!.evaluate(({ webContents }, args) => {
    const target = webContents.getAllWebContents().find(contents => contents.getURL() === args.url)!;
    return target.executeJavaScript(args.expression);
  }, { url, expression });
  try {
    const call = await browserTool(orkas, 'Covered controls');
    const tabId = (await call({ operation: 'open', url: `${origin}/` })).active_tab_id;
    expectResult(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });

    // A cookie dialog: its choices are named by the refs of the current read.
    const read = await call({ operation: 'observe', tab_id: tabId });
    const find = (observation: any, label: string) => elementsOf(observation).find(element => element.label === label)!;
    const [target, accept, reject, privacy] = ['Subscribe', 'Accept all', 'Reject all', 'Privacy policy'].map(label => find(read, label));
    const covered = await call({ operation: 'act', tab_id: tabId, element_ref: target.ref, page_action: 'click' });
    expect(covered, JSON.stringify(covered)).toEqual({
      ok: false, code: 'element_obscured', untrusted_content: true,
      covered_by: `dialog "Cookie consent"; controls: [${accept.ref} button "Accept all"], [${reject.ref} button "Reject all"], [${privacy.ref} link "Privacy policy"]`,
      error: 'Another element covers this control (covered_by). Use one of its controls to close or answer it, then retry.',
    });
    expect(await inPage(`${origin}/`, 'window.subscribed || 0')).toBe(0);
    // The refusal sent no input, so the same read closes the dialog and the target works.
    const closed = await call({ operation: 'act', tab_id: tabId, element_ref: accept.ref, page_action: 'click' });
    expect(closed, JSON.stringify(closed)).toMatchObject({ ok: true });
    const retried = await call({ operation: 'act', tab_id: tabId, page_id: closed.observed.page_id, element_ref: target.ref, page_action: 'click' });
    expect(retried, JSON.stringify({ retried, closed })).toMatchObject({ ok: true });
    expect(await inPage(`${origin}/`, 'window.subscribed')).toBe(1);

    // A banner that appeared after the read: its control has no ref yet.
    const fresh = await call({ operation: 'observe', tab_id: tabId });
    await inPage(`${origin}/`, `document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;left:0;right:0;top:20%;bottom:0;background:#fff"><h3>Cookies</h3><p>Fine print.</p><button onclick="this.parentElement.remove()">Got it</button></div>')`);
    const late = await call({ operation: 'act', tab_id: tabId, page_id: fresh.page_id, element_ref: find(fresh, 'Subscribe').ref, page_action: 'click' });
    expect(late, JSON.stringify(late)).toMatchObject({ ok: false, code: 'element_obscured', covered_by: 'overlay "Cookies"; controls: button "Got it"' });
    expect(late.error).toContain('Observe the page');
    const reread = await call({ operation: 'observe', tab_id: tabId });
    expectResult(await call({ operation: 'act', tab_id: tabId, page_id: reread.page_id, element_ref: find(reread, 'Got it').ref, page_action: 'click' }))
      .toMatchObject({ ok: true });
    expect(await inPage(`${origin}/`, 'window.subscribed')).toBe(1);

    // A bare backdrop over the page defers to the open dialog it belongs to.
    expectResult(await call({ operation: 'navigate', tab_id: tabId, navigation: 'goto', url: `${origin}/modal` })).toMatchObject({ ok: true });
    expectResult(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    const modal = await call({ operation: 'observe', tab_id: tabId });
    const backdrop = await call({ operation: 'act', tab_id: tabId, element_ref: find(modal, 'Subscribe').ref, page_action: 'click' });
    expect(backdrop, JSON.stringify(backdrop)).toMatchObject({ ok: false, code: 'element_obscured',
      covered_by: `dialog "Join our newsletter"; controls: [${find(modal, 'Close').ref} button "Close"]` });

    // A child frame covered by its parent's dialog names the parent's control.
    expectResult(await call({ operation: 'navigate', tab_id: tabId, navigation: 'goto', url: `${origin}/framed` })).toMatchObject({ ok: true });
    expectResult(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    let framed: any;
    await expect.poll(async () => {
      framed = await call({ operation: 'observe', tab_id: tabId });
      return elementsOf(framed).some(element => element.label === 'Inner button');
    }).toBe(true);
    const inner = await call({ operation: 'act', tab_id: tabId, element_ref: find(framed, 'Inner button').ref, page_action: 'click' });
    expect(inner, JSON.stringify(inner)).toMatchObject({ ok: false, code: 'element_obscured',
      covered_by: `dialog "Cookie consent"; controls: [${find(framed, 'Accept all').ref} button "Accept all"]` });
    expectResult(await call({ operation: 'act', tab_id: tabId, element_ref: find(framed, 'Accept all').ref, page_action: 'click' }))
      .toMatchObject({ ok: true });
    // The on-screen read after an act leaves frames out; a whole read has them.
    const uncovered = await call({ operation: 'observe', tab_id: tabId });
    expectResult(await call({ operation: 'act', tab_id: tabId, page_id: uncovered.page_id, element_ref: find(uncovered, 'Inner button').ref, page_action: 'click' }))
      .toMatchObject({ ok: true });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
