import { createServer } from 'node:http';
import path from 'node:path';
import { expect, OrkasTestApp, test as base } from './fixtures/orkas';
import { elementsOf } from './fixtures/observed-elements';

// Native pointer input into a cross-process frame needs a painted owner window.
const test = base.extend<{ visibleOrkas: OrkasTestApp }>({
  visibleOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { nativeWindowVisible: true });
    try { await app.launch(); await use(app); } finally { await app.dispose(); }
  },
});

// One observation reads child frames where they sit on the page, and their
// refs act in their own frame, same-origin or cross-site.
test('an observation reads child frames in place and their refs act in that frame', async ({ visibleOrkas: orkas }) => {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    const port = (server.address() as { port: number }).port;
    if (request.url === '/same') {
      response.end(`<!doctype html><h2>Same-origin form</h2><label>Same name<input></label>
        <button onclick="window.sameClicks=(window.sameClicks||0)+1">Same button</button>`);
      return;
    }
    if (request.url === '/cross') {
      response.end(`<!doctype html><p>Cross frame text</p><input aria-label="Cross field">
        <button onclick="window.crossClicks=(window.crossClicks||0)+1">Cross button</button>`);
      return;
    }
    if (request.url === '/long') {
      response.end(`<!doctype html><p>${'Long frame line. '.repeat(400)}</p><button>Long frame end</button>`);
      return;
    }
    if (request.url === '/pixel') {
      response.end('<!doctype html><p>Tracking pixel text</p>');
      return;
    }
    response.end(`<!doctype html><style>iframe{width:480px;height:220px;display:block}iframe.pixel{width:1px;height:1px}</style>
      <h1>Frames fixture</h1><p>Before frames</p>
      <iframe src="/same"></iframe>
      <iframe src="http://localhost:${port}/cross"></iframe>
      <iframe class="pixel" src="/pixel"></iframe>
      <iframe src="/long"></iframe>
      <p>After frames</p><button>Main button</button>`);
  });
  await new Promise<void>(resolve => server.listen(0, '::', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let cid = '';
  try {
    cid = (await orkas.invoke<any>('conversations.create', { title: 'Browser frames' })).conversation.conversation_id;
    await orkas.page!.evaluate(async id => {
      await (window as any).loadConversations(); (window as any).setView('conversation', id);
      (window as any).ConversationInfo.openAndSetTab('browser');
    }, cid);
    await orkas.electronApp!.evaluate(async ({ BrowserWindow }, args) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      const req = (process as any).mainModule.require;
      req(args.root + '/src/main/features/web_assist.ts').bindWebAssistConversation('account-e2e', args.cid, BrowserWindow.getAllWindows()[0].webContents);
      req(args.root + '/src/main/features/web_assist_lifecycle.ts').beginBrowserTaskRun('account-e2e', args.cid, 'frames-run');
      (globalThis as any).__framesTool = req(args.root + '/src/main/features/group_chat/browser_tool.ts').buildConversationBrowserTool('account-e2e', args.cid);
    }, { cid, root: path.resolve(__dirname, '../..') });
    const call = async (input: Record<string, unknown>): Promise<any> => {
      const result = await orkas.electronApp!.evaluate(async (_e, input) => {
        await new Promise<void>(resolve => setImmediate(resolve));
        return (globalThis as any).__framesTool.execute(input, {});
      }, input);
      return JSON.parse(result.content);
    };
    const frameState = (suffix: string, expression: string) => orkas.electronApp!.evaluate(async ({ webContents }, args) => {
      const page = webContents.getAllWebContents().find(contents => contents.getURL() === args.origin + '/')!;
      const frame = page.mainFrame.framesInSubtree.find(item => item.url.endsWith(args.suffix))!;
      return frame.executeJavaScript(args.expression);
    }, { origin, suffix, expression });

    const tabId = (await call({ operation: 'open', url: origin })).active_tab_id;
    expect(await call({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    // Child frames load after the parent's load event; read once all are present.
    let main: any;
    await expect.poll(async () => {
      main = await call({ operation: 'observe', tab_id: tabId });
      return String(main.text).includes('Cross button') && String(main.text).includes('Same button');
    }, { timeout: 15_000 }).toBe(true);
    const text = String(main.text);

    // Frame content sits between the parent's own text, in page order.
    const order = ['Before frames', '/same frame_id=', 'Same-origin form', 'Same name', '[/frame]',
      '/cross frame_id=', 'Cross frame text', 'Cross button', '[/frame]', 'After frames', 'Main button'];
    let at = -1;
    for (const part of order) {
      const next = text.indexOf(part, at + 1);
      expect(next, `${part} after offset ${at}\n${text}`).toBeGreaterThan(at);
      at = next;
    }
    // A 1x1 frame is not read in.
    expect(text).not.toContain('Tracking pixel text');
    // A long frame is cut at its own window and says how to read the rest.
    expect(text).toMatch(/\(more in this frame: observe frame_id=\S+ text_offset=\d+\)/);

    // Refs are unique across the page and its frames, frame refs after the parent's.
    const elements = elementsOf(main);
    const refs = elements.map(element => Number(element.ref.slice(1)));
    expect(new Set(refs).size).toBe(refs.length);
    const mainButton = elements.find(element => element.label === 'Main button')!;
    const crossButton = elements.find(element => element.label === 'Cross button')!;
    expect(Number(crossButton.ref.slice(1))).toBeGreaterThan(Number(mainButton.ref.slice(1)));

    // A frame ref acts in its own frame, without observing that frame first.
    const crossField = elements.find(element => element.label === 'Cross field')!;
    expect(await call({ operation: 'act', tab_id: tabId, page_id: main.page_id, element_ref: crossField.ref,
      page_action: 'fill', text: 'typed across sites' })).toMatchObject({ ok: true });
    expect(await frameState('/cross', 'document.querySelector("input").value')).toBe('typed across sites');
    expect(await call({ operation: 'read_value', tab_id: tabId, page_id: main.page_id, element_ref: crossField.ref }))
      .toMatchObject({ ok: true, value: 'typed across sites' });
    const sameField = elements.find(element => element.label === 'Same name')!;
    expect(await call({ operation: 'act', tab_id: tabId, page_id: main.page_id, element_ref: sameField.ref,
      page_action: 'fill', text: 'same origin draft' })).toMatchObject({ ok: true });
    expect(await frameState('/same', 'document.querySelector("input").value')).toBe('same origin draft');

    // Native pointer input lands inside the cross-process frame.
    const clicked = await call({ operation: 'act', tab_id: tabId, page_id: main.page_id, element_ref: crossButton.ref, page_action: 'click' });
    expect(clicked, JSON.stringify(clicked)).toMatchObject({ ok: true, outcome: 'acted' });
    await expect.poll(() => frameState('/cross', 'window.crossClicks || 0')).toBe(1);
    const after = clicked.observed ?? await call({ operation: 'observe', tab_id: tabId });
    const sameButton = elementsOf(after).find(element => element.label === 'Same button')!;
    expect(await call({ operation: 'act', tab_id: tabId, page_id: after.page_id, element_ref: sameButton.ref, page_action: 'click' }))
      .toMatchObject({ ok: true, outcome: 'acted' });
    await expect.poll(() => frameState('/same', 'window.sameClicks || 0')).toBe(1);
    expect(await frameState('/cross', 'window.crossClicks || 0')).toBe(1);
  } finally {
    await orkas.electronApp?.evaluate(async (_e, args) => {
      (process as any).mainModule.require(args.root + '/src/main/features/web_assist_lifecycle.ts').finishBrowserTaskRun('account-e2e', args.cid, 'frames-run');
    }, { cid, root: path.resolve(__dirname, '../..') }).catch(() => {});
    server.close();
  }
});
