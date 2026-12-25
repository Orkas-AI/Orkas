import { createServer, type Server } from 'node:http';
import * as path from 'node:path';
import { expect, OrkasTestApp, test as base } from './fixtures/orkas';
import { settleTaskBrowserPages } from './fixtures/web-assist-settle';

// 2026-12-15, measured in a user's window: every page an Agent opened or
// navigated in a task browser tab took keyboard focus as it committed, even
// while hidden, so typing in the composer kept stopping mid-word. These cases
// drive the real app, native task views and the Agent browser tool, and read
// focus events from Electron itself rather than from the renderer's DOM.
//
// By default they run in the suite's hidden window and never bring the app to
// the front, so a run does not take the developer's keyboard away. There they
// prove Orkas hands focus to the page only for the user's own navigation.
// Also observe the app's explicit requests. Only hidden Windows skips
// the positive native event check because it emits no such event.
// Chromium's own commit-time focus (`focusOnNavigation`, whose value the unit
// cases pin) shows only in a window in front: set ORKAS_E2E_NATIVE_FOCUS=1 to
// show and activate the window when the machine is not in use. On 2026-12-15
// that mode failed 4/4 without the fix and passed 6/6 with it.
const NATIVE_FOCUS = process.env.ORKAS_E2E_NATIVE_FOCUS === '1';
const OBSERVE_FOCUS_REQUESTS = process.platform === 'win32' && !NATIVE_FOCUS;
const test = base.extend<{ browserOrkas: OrkasTestApp }>({
  browserOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { softwareRendering: true, nativeWindowVisible: NATIVE_FOCUS });
    try { await app.launch(); await use(app); } finally { await app.dispose(); }
  },
});

const root = path.resolve(__dirname, '../..');

async function startSite(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.setHeader('Cache-Control', 'no-store');
    const page = String(request.url).split('?')[0];
    if (page === '/search') response.end('<title>Search</title><input autofocus placeholder="Search">');
    // The page moves on by itself, as after a link the Agent clicked.
    else if (page === '/hop') response.end('<title>Hop</title><script>setTimeout(() => { location.href = "/landed"; }, 150)</script>');
    else response.end(`<title>${page.slice(1) || 'Home'}</title><h1>${page}</h1>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

async function stopSite(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

/** Record native focus events and optionally the app's explicit requests. */
async function watchPageFocus(orkas: OrkasTestApp, watchRequests = false): Promise<void> {
  await orkas.electronApp!.evaluate(({ app, webContents, BrowserWindow }, watchRequests) => {
    const g = globalThis as any;
    const main = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('file:'))!;
    g.__pageFocus = [];
    g.__pageFocusRequests = [];
    const watch = (contents: Electron.WebContents) => {
      if (contents === main.webContents) return;
      const pagePath = () => {
        try { return new URL(contents.getURL()).pathname; } catch { return ''; }
      };
      if (watchRequests) {
        const focus = contents.focus.bind(contents);
        contents.focus = () => {
          g.__pageFocusRequests.push(pagePath());
          focus();
        };
      }
      contents.on('focus', () => { g.__pageFocus.push(pagePath()); });
    };
    webContents.getAllWebContents().forEach(watch);
    g.__pageFocusWatch = (_event: unknown, contents: Electron.WebContents) => watch(contents);
    app.on('web-contents-created', g.__pageFocusWatch);
  }, watchRequests);
}

/** Task pages associated with the selected signal since `watchPageFocus`. */
async function pagesFocused(orkas: OrkasTestApp, requested = false): Promise<string[]> {
  return orkas.electronApp!.evaluate(requested => {
    const state = globalThis as any;
    return [...((requested ? state.__pageFocusRequests : state.__pageFocus) || [])];
  }, requested);
}

/** Put the caret in the task composer. A synthetic click does not move native
 * focus between views, so the app's own view takes focus first, as with a
 * real click; in the hidden window this never activates the app. */
async function typeInComposer(orkas: OrkasTestApp): Promise<void> {
  await orkas.electronApp!.evaluate(({ app, BrowserWindow }, native) => {
    const win = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('file:'))!;
    if (native) { win.show(); app.focus({ steal: true }); win.focus(); }
    win.webContents.focus();
  }, NATIVE_FOCUS);
  const composer = orkas.page!.locator('#chat-input');
  await composer.click();
  await expect(composer).toBeFocused();
}

/** Close the task pages without the teardown noise of closing one right after
 * a commit, then end the Agent's turn. */
async function finishBrowsing(orkas: OrkasTestApp, cid: string, run: string, server: Server): Promise<void> {
  await settleTaskBrowserPages(orkas).catch(() => {});
  await stopAgent(orkas, cid, run);
  await settleTaskBrowserPages(orkas).catch(() => {});
  await orkas.invoke('webAssist.close', {});
  await stopSite(server);
}

async function startAgent(orkas: OrkasTestApp, cid: string, run: string): Promise<(input: Record<string, unknown>) => Promise<any>> {
  await orkas.electronApp!.evaluate(({ BrowserWindow }, args) => {
    const req = (process as any).mainModule.require;
    const main = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('file:'))!;
    req(args.root + '/src/main/features/web_assist.ts').bindWebAssistConversation('account-e2e', args.cid, main.webContents);
    req(args.root + '/src/main/features/web_assist_lifecycle.ts').beginBrowserTaskRun('account-e2e', args.cid, args.run);
    ((globalThis as any).__focusTools ||= {})[args.cid] = req(args.root + '/src/main/features/group_chat/browser_tool.ts')
      .buildConversationBrowserTool('account-e2e', args.cid);
  }, { root, cid, run });
  return async input => JSON.parse((await orkas.electronApp!.evaluate(async (_e, args) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    return (globalThis as any).__focusTools[args.cid].execute(args.input, {});
  }, { cid, input })).content);
}

async function stopAgent(orkas: OrkasTestApp, cid: string, run: string): Promise<void> {
  await orkas.electronApp!.evaluate((_e, args) => {
    (process as any).mainModule.require(args.root + '/src/main/features/web_assist_lifecycle.ts')
      .finishBrowserTaskRun('account-e2e', args.cid, args.run);
  }, { root, cid, run }).catch(() => {});
}

test('an Agent browsing in another task never takes the user\'s typing out of the composer', async ({ browserOrkas: orkas }) => {
  const { server, origin } = await startSite();
  const front = (await orkas.invoke<any>('conversations.create', { title: 'Writing a reply' })).conversation.conversation_id;
  const back = (await orkas.invoke<any>('conversations.create', { title: 'Research in the background' })).conversation.conversation_id;
  try {
    await orkas.page!.evaluate(async id => {
      await (window as any).loadConversations();
      (window as any).setView('conversation', id);
    }, front);
    await typeInComposer(orkas);
    await watchPageFocus(orkas);
    const agent = await startAgent(orkas, back, 'background-research');

    const opened = await agent({ operation: 'open', url: origin + '/start' });
    expect(opened).toMatchObject({ ok: true });
    const tabId = opened.active_tab_id;
    expect(await agent({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    // No autofocus page here: a never-shown page that focuses an input makes
    // Chromium log a rejected WidgetHost message, with or without this fix
    // (5/10 runs before it, 2/10 after, 0/10 without the page; 2026-12-15).
    // A page that moves on by itself after it loads.
    expect(await agent({ operation: 'navigate', tab_id: tabId, navigation: 'goto', url: origin + '/hop' })).toMatchObject({ ok: true });
    await expect.poll(async () => (await agent({ operation: 'tabs' })).tabs?.find((tab: any) => tab.tab_id === tabId)?.display_url)
      .toBe(origin + '/landed');
    expect(await agent({ operation: 'navigate', tab_id: tabId, navigation: 'reload' })).toMatchObject({ ok: true });
    expect(await agent({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });

    expect(await pagesFocused(orkas)).toEqual([]);
    await expect(orkas.page!.locator('#chat-input')).toBeFocused();
  } finally {
    await finishBrowsing(orkas, back, 'background-research', server);
  }
});

test('the page the user navigates takes focus, while the Agent navigating that same page does not', async ({ browserOrkas: orkas }) => {
  const { server, origin } = await startSite();
  const cid = (await orkas.invoke<any>('conversations.create', { title: 'Browse together' })).conversation.conversation_id;
  try {
    await orkas.page!.evaluate(async id => {
      await (window as any).loadConversations();
      (window as any).setView('conversation', id);
      (window as any).ConversationInfo.openAndSetTab('browser');
    }, cid);
    await expect(orkas.page!.locator('.web-assist-tab')).toHaveCount(1);
    await typeInComposer(orkas);
    await watchPageFocus(orkas, true);

    // The app hands focus to the page after the user's own navigation.
    // The address a page reports at that instant depends on the commit stage,
    // and this task has only the one page, so the event itself is the fact.
    const address = orkas.page!.locator('.web-assist-address-input');
    await address.fill(origin + '/start');
    await address.press('Enter');
    // The address can update before the native page commits. Check both
    // navigation and the app's explicit focus request before asserting focus.
    await expect.poll(async () => (await orkas.invoke<any>('webAssist.state')).state.tabs[0]?.address_url)
      .toBe(origin + '/start');
    await expect.poll(async () => (await pagesFocused(orkas, true)).length).toBeGreaterThan(0);
    await expect.poll(async () => (await pagesFocused(orkas, OBSERVE_FOCUS_REQUESTS)).length).toBeGreaterThan(0);

    // Back to writing; then the Agent drives the page the user is looking at.
    await typeInComposer(orkas);
    await orkas.electronApp!.evaluate(() => {
      (globalThis as any).__pageFocus.length = 0;
      (globalThis as any).__pageFocusRequests.length = 0;
    });
    const agent = await startAgent(orkas, cid, 'shared-page');
    const tabId = (await orkas.invoke<any>('webAssist.state')).state.active_tab_id;
    expect(await agent({ operation: 'navigate', tab_id: tabId, navigation: 'goto', url: origin + '/search' })).toMatchObject({ ok: true });
    expect(await agent({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });
    expect(await agent({ operation: 'navigate', tab_id: tabId, navigation: 'goto', url: origin + '/hop' })).toMatchObject({ ok: true });
    await expect.poll(async () => (await orkas.invoke<any>('webAssist.state')).state.tabs
      .find((tab: any) => tab.tab_id === tabId)?.address_url).toBe(origin + '/landed');
    expect(await agent({ operation: 'wait', tab_id: tabId })).toMatchObject({ ok: true });

    expect(await pagesFocused(orkas)).toEqual([]);
    expect(await pagesFocused(orkas, true)).toEqual([]);
    await expect(orkas.page!.locator('#chat-input')).toBeFocused();
    await stopAgent(orkas, cid, 'shared-page');

    // The toolbar's Back is the user's navigation again.
    await orkas.page!.locator('.web-assist-icon-btn[data-act="back"]').click();
    await expect.poll(async () => (await pagesFocused(orkas, OBSERVE_FOCUS_REQUESTS)).length).toBeGreaterThan(0);
  } finally {
    await finishBrowsing(orkas, cid, 'shared-page', server);
  }
});
