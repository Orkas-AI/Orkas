import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { expect, OrkasTestApp, test as base } from './fixtures/orkas';

// 2026-11-30 (requester-confirmed boundary): an HTML file previewed from a task
// opens in that task's browser. The page keeps the preview's sandbox, reaches
// its own folder and nothing else local, reads as its file, and an annotation
// on it names the element's CSS selector for the Agent.
const test = base.extend<{ browserOrkas: OrkasTestApp }>({
  browserOrkas: async ({}, use, testInfo) => {
    const app = new OrkasTestApp(testInfo, { softwareRendering: true });
    try { await app.launch(); await use(app); } finally { await app.dispose(); }
  },
});

async function annotateButton(orkas: OrkasTestApp, selector: string) {
  const page = orkas.page!;
  await page.locator('.web-assist-shell [data-act="annotate"]').click();
  await expect.poll(() => orkas.electronApp!.evaluate(({ webContents }) =>
    webContents.getAllWebContents().find(wc => wc.getURL().startsWith('orkas-page://'))!
      .executeJavaScript(`document.documentElement.lastElementChild?.style.zIndex === '2147483647'`))).toBe(true);
  await orkas.electronApp!.evaluate(async ({ BrowserWindow, webContents }, target) => {
    const contents = webContents.getAllWebContents().find(wc => wc.getURL().startsWith('orkas-page://'))!;
    contents.focus();
    const point = await contents.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(target)}).getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: innerWidth }; })()`);
    // The preview window is still open: find the window that holds the page.
    const view = BrowserWindow.getAllWindows().flatMap(win => win.contentView.children).find(v => (v as any).webContents === contents)!;
    const scale = view.getBounds().width / point.width;
    const position = { x: Math.round(point.x * scale), y: Math.round(point.y * scale) };
    contents.sendInputEvent({ type: 'mouseMove', ...position });
    contents.sendInputEvent({ type: 'mouseDown', ...position, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', ...position, button: 'left', clickCount: 1 });
  }, selector);
}

test('a previewed HTML page opens in its task browser with its folder, and nothing else local', async ({ browserOrkas: orkas }, testInfo) => {
  const page = orkas.page!;
  const site = path.join(orkas.userWorkspaceRoot, 'landing draft');
  mkdirSync(path.join(site, 'css'), { recursive: true });
  const outside = path.join(orkas.userWorkspaceRoot, 'secret.json');
  writeFileSync(outside, '{"secret":"outside the folder"}');
  writeFileSync(path.join(site, '.env.json'), '{"secret":"hidden file"}');
  writeFileSync(path.join(site, 'css', 'site.css'), 'body{margin:0;font:16px sans-serif} h1{color:rgb(91, 87, 214)} .plans button{width:120px;height:40px;margin:8px}');
  writeFileSync(path.join(site, 'app.mjs'), "export const label = 'module ok';");
  writeFileSync(path.join(site, 'data.json'), '{"plans":3}');
  writeFileSync(path.join(site, 'pricing.html'), '<!doctype html><meta charset="utf-8"><title>Pricing</title><h1>Pricing</h1>');
  // A design shown inside a frame of the page, as layout comparisons are built.
  writeFileSync(path.join(site, 'option-a.html'), '<!doctype html><meta charset="utf-8"><title>Option A</title>'
    + '<style>body{margin:0;padding:24px;background:#fff}button{width:140px;height:44px}</style><button class="pick-me">Pick me</button>');
  const index = path.join(site, 'index.html');
  writeFileSync(index, `<!doctype html><meta charset="utf-8"><title>Landing draft</title>
    <link rel="stylesheet" href="css/site.css">
    <h1 id="hero">Ship faster</h1>
    <section class="plans"><button class="cta">Start</button><button class="cta">Compare</button></section>
    <iframe id="design" src="option-a.html" title="Option A" style="display:block;width:360px;height:120px;margin:8px 0 0 48px;border:6px solid #ddd"></iframe>
    <a id="next" href="pricing.html">Pricing</a>
    <pre id="result">pending</pre>
    <script type="module">
      import { label } from './app.mjs';
      const out = { module: label, origin: self.origin };
      out.data = (await (await fetch('data.json')).json()).plans;
      try { localStorage.setItem('k', 'v'); out.storage = 'allowed'; } catch { out.storage = 'blocked'; }
      document.getElementById('result').textContent = JSON.stringify(out);
    </script>`);

  // The browser shows a page as its real file (macOS temp folders sit behind /var -> /private/var).
  const shownIndex = realpathSync(index);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(async () => { await (window as any).setLang('zh'); });
  const cid = (await orkas.invoke<any>('conversations.create', { title: 'Landing draft' })).conversation.conversation_id;
  const elsewhere = (await orkas.invoke<any>('conversations.create', { title: 'Another task' })).conversation.conversation_id;
  await page.evaluate(async id => { await (window as any).loadConversations(); await (window as any).setView('conversation', id); }, elsewhere);

  // The preview was opened from the landing task; the main window shows another.
  const preview = await orkas.openPreview(() => page.evaluate(([file, id]) => (window as any).openChatFileViewer(file, 'index.html', { cid: id }), [index, cid]));
  const button = preview.locator('.chat-file-viewer-open-browser');
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('aria-label', '在 Orkas 浏览器中打开');
  await expect(preview.frameLocator('iframe.chat-file-viewer-html').locator('#hero')).toHaveText('Ship faster');
  await button.hover();
  await preview.screenshot({ path: testInfo.outputPath('preview-open-in-browser.png') });
  await button.click();

  // The main window moves to the file's task and shows the page in its browser.
  await expect.poll(() => page.evaluate('currentCid')).toBe(cid);
  await expect(page.locator('.web-assist-tab')).toHaveCount(1);
  await expect.poll(async () => (await orkas.invoke<any>('webAssist.state')).state.tabs
    .map((tab: any) => ({ cid: tab.conversation_id, shown: tab.display_url, loading: tab.loading })))
    .toEqual([{ cid, shown: shownIndex, loading: false }]);
  await expect(page.locator('.web-assist-address-input')).toHaveValue(shownIndex);
  const inPage = <T>(code: string) => orkas.electronApp!.evaluate(({ webContents }, script) =>
    webContents.getAllWebContents().find(wc => wc.getURL().startsWith('orkas-page://'))!.executeJavaScript(script), code) as Promise<T>;
  await expect.poll(() => inPage<string>('document.getElementById("result").textContent')).not.toBe('pending');
  const result = JSON.parse(await inPage<string>('document.getElementById("result").textContent'));
  // Its folder loads: stylesheet, module script and fetched data.
  expect(result).toMatchObject({ module: 'module ok', data: 3, origin: 'null', storage: 'blocked' });
  expect(await inPage<string>('getComputedStyle(document.getElementById("hero")).color')).toBe('rgb(91, 87, 214)');
  // Through the browser's own session, nothing outside the folder and no
  // hidden file is served; the app's other sessions cannot load the page.
  const served = await orkas.electronApp!.evaluate(async ({ session, webContents }) => {
    const contents = webContents.getAllWebContents().find(wc => wc.getURL().startsWith('orkas-page://'))!;
    const pageUrl = contents.getURL();
    const read = async (ses: Electron.Session, target: string) => {
      try { const response = await ses.fetch(new URL(target, pageUrl).href); return `${response.status} ${await response.text()}`; }
      catch { return 'failed'; }
    };
    return {
      data: await read(contents.session, 'data.json'),
      encoded: await read(contents.session, '..%2Fsecret.json'),
      hidden: await read(contents.session, '.env.json'),
      otherGrant: await read(contents.session, `orkas-page://${'0'.repeat(32)}/index.html`),
      appSession: await read(session.defaultSession, 'data.json'),
    };
  });
  expect(served.data).toBe('200 {"plans":3}');
  for (const [key, value] of Object.entries(served).filter(([key]) => key !== 'data')) {
    expect(value, key).not.toContain('secret');
    expect(value, key).not.toMatch(/^200 /);
  }
  await page.screenshot({ path: testInfo.outputPath('local-page-in-browser.png') });
  // The page itself is a native view outside the renderer screenshot.
  const pagePng = await orkas.electronApp!.evaluate(async ({ webContents }) => {
    const contents = webContents.getAllWebContents().find(wc => wc.getURL().startsWith('orkas-page://'))!;
    return (await contents.capturePage()).toPNG().toString('base64');
  });
  writeFileSync(testInfo.outputPath('local-page-view.png'), Buffer.from(pagePng, 'base64'));
  // The preview stays open beside it.
  expect(preview.isClosed()).toBe(false);

  // An annotation names the element's selector, and the page by its file.
  const composer = () => page.evaluate(() => (window as any).composerText('chat-input'));
  await annotateButton(orkas, '.plans button:nth-of-type(2)');
  await expect.poll(composer).toBe(`【网页标注 1】Landing draft（${shownIndex}）中的按钮“Compare” \`button.cta:nth-of-type(2)\`：`);
  await expect(page.locator('#chat-attachments .chat-attach-label')).toHaveText(['page-annotation-1.png']);

  // Inside a frame the pick is made by the frame's own picker: the line names
  // the frame's file, where the selector applies, and the outline is drawn on
  // the page where the element shows (frame offset and border included).
  await page.locator('.web-assist-shell [data-act="annotate"]').click();
  const framePoint = await orkas.electronApp!.evaluate(async ({ BrowserWindow, webContents }) => {
    const contents = webContents.getAllWebContents().find(wc => wc.getURL().startsWith('orkas-page://'))!;
    const frame = contents.mainFrame.frames.find(child => child.url.endsWith('/option-a.html'))!;
    // The frame's picker is in place before the press.
    for (let i = 0; i < 50 && !(await frame.executeJavaScript(`document.documentElement.lastElementChild?.style.zIndex === '2147483647'`)); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const owner = await contents.executeJavaScript(`(() => { const f = document.getElementById('design'); const r = f.getBoundingClientRect();
      return { x: r.x + f.clientLeft, y: r.y + f.clientTop, width: innerWidth, height: innerHeight }; })()`);
    const inner = await frame.executeJavaScript(`(() => { const r = document.querySelector('.pick-me').getBoundingClientRect();
      return [r.x, r.y, r.width, r.height]; })()`);
    if (!Array.isArray(inner) || inner.length !== 4 || !inner.every(Number.isFinite)) {
      throw new Error('The frame picker returned invalid element bounds');
    }
    const [x, y, width, height] = inner;
    const rect = { x: owner.x + x, y: owner.y + y, width, height };
    contents.focus();
    const view = BrowserWindow.getAllWindows().flatMap(win => win.contentView.children).find(v => (v as any).webContents === contents)!;
    const scale = view.getBounds().width / owner.width;
    const position = { x: Math.round((rect.x + rect.width / 2) * scale), y: Math.round((rect.y + rect.height / 2) * scale) };
    contents.sendInputEvent({ type: 'mouseMove', ...position });
    contents.sendInputEvent({ type: 'mouseDown', ...position, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', ...position, button: 'left', clickCount: 1 });
    return { rect, pageWidth: owner.width, pageHeight: owner.height };
  });
  const shownOption = realpathSync(path.join(site, 'option-a.html'));
  await expect.poll(composer).toContain(`【网页标注 2】Landing draft（${shownOption}）中的按钮“Pick me” \`button.pick-me\`：`);
  await expect(page.locator('#chat-attachments .chat-attach-label')).toHaveText(['page-annotation-1.png', 'page-annotation-2.png']);
  const findFile = (dir: string, name: string): string | undefined => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === name) return full;
      if (entry.isDirectory()) { const found = findFile(full, name); if (found) return found; }
    }
    return undefined;
  };
  const savedPick = findFile(orkas.workspaceRoot, 'page-annotation-2.png');
  expect(savedPick).toBeTruthy();
  const { data, info } = await sharp(readFileSync(savedPick!)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const scaleX = info.width / framePoint.pageWidth;
  const scaleY = info.height / framePoint.pageHeight;
  const primaryNear = (cssX: number, cssY: number) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const x = Math.round((cssX + dx) * scaleX), y = Math.round((cssY + dy) * scaleY);
        const i = (y * info.width + x) * info.channels;
        if (Math.abs(data[i] - 0x5b) + Math.abs(data[i + 1] - 0x57) + Math.abs(data[i + 2] - 0xd6) < 60) return true;
      }
    }
    return false;
  };
  const { rect: shown } = framePoint;
  // The number badge can cover the left edge on a narrow capture.
  expect(primaryNear(shown.x + shown.width, shown.y + shown.height / 2)).toBe(true);
  expect(primaryNear(shown.x + shown.width / 2, shown.y + shown.height)).toBe(true);
  expect(primaryNear(shown.x - 40, shown.y + shown.height / 2)).toBe(false);

  // A link to another page of the folder works; the address follows the file.
  await inPage('document.getElementById("next").click()');
  const pricing = realpathSync(path.join(site, 'pricing.html'));
  await expect.poll(async () => (await orkas.invoke<any>('webAssist.state')).state.tabs[0]?.display_url).toBe(pricing);
  await expect(page.locator('.web-assist-address-input')).toHaveValue(pricing);
  // A path outside the folder typed in the address bar opens nothing and is not searched.
  const address = page.locator('.web-assist-address-input');
  await address.fill(outside);
  await address.press('Enter');
  await expect(page.locator('.ui-toast').last()).toContainText('请输入网页地址或搜索内容');
  expect(await inPage<string>('location.pathname')).toBe('/pricing.html');
  await page.screenshot({ path: testInfo.outputPath('local-page-pricing.png') });
});

test('an artifact preview opens its interactive bundle for annotation in the original task', async ({ browserOrkas: orkas }, info) => {
  const page = orkas.page!;
  await page.evaluate(() => (window as any).setLang('zh'));
  const cid = (await orkas.invoke<any>('conversations.create', { title: 'Prototype review' })).conversation.conversation_id;
  const other = (await orkas.invoke<any>('conversations.create', { title: 'Unrelated task' })).conversation.conversation_id;
  const title = 'Review the shared task entry '.repeat(6);
  const artifact: any = await orkas.electronApp!.evaluate(async (_electron, args) =>
    (process as any).mainModule.require(args.module).createArtifact('account-e2e', args.cid, 'commander', {
      title: args.title, files: [
        { path: 'index.html', content: '<!doctype html><title>Team review</title><button id="invite">Loading</button><script src="assets/app.js"></script>' },
        { path: 'assets/app.js', content: 'document.querySelector("button").textContent="Invite";' },
      ],
    }), { module: path.resolve(__dirname, '../../src/main/features/chat_artifacts.ts'), cid, title });
  expect(artifact.ok).toBe(true);
  const preview = await orkas.openPreview(() => page.evaluate(async source => {
    await (window as any).loadConversations();
    await (window as any).setView('conversation', source.cid);
    (window as any).openChatArtifactViewer(source);
  }, { cid, artifactId: artifact.artifactId, title }));
  await expect(preview.frameLocator('.chat-artifact-viewer-frame').locator('#invite')).toHaveText('Invite');
  await page.evaluate(id => (window as any).setView('conversation', id), other);
  const globe = preview.getByRole('button', { name: '在 Orkas 浏览器中打开' });
  await expect(globe).toBeVisible();
  await globe.focus();
  await expect(preview.locator('.action-tooltip')).toHaveText('在 Orkas 浏览器中打开');
  await preview.screenshot({ path: info.outputPath('artifact-browser.png') });
  await globe.press('Enter');
  await expect.poll(() => page.evaluate('currentCid')).toBe(cid);
  const tabs = async () => (await orkas.invoke<any>('webAssist.state')).state.tabs;
  await expect.poll(tabs).toMatchObject([{ conversation_id: cid, loading: false, page_title: 'Team review' }]);
  expect((await tabs())[0].display_url).toBe(`chat-app://cid/${cid}/${artifact.artifactId}/index.html`);
  await expect(page.locator('.web-assist-tab')).toHaveCount(1);
  expect(preview.isClosed()).toBe(false);
  await annotateButton(orkas, '#invite');
  await expect.poll(() => page.evaluate(() => (window as any).composerText('chat-input'))).toMatch(/Invite.*#invite/);
  await expect(page.locator('#chat-attachments .chat-attach-label')).toHaveText(['page-annotation-1.png']);

  const win = await orkas.electronApp!.browserWindow(preview);
  await win.evaluate(w => w.setContentSize(480, 320));
  await page.evaluate(() => (window as any).setLang('en'));
  await preview.evaluate(() => (window as any).refreshLangFromMain());
  const english = preview.getByRole('button', { name: 'Open in Orkas browser' });
  await english.hover();
  await expect(preview.locator('.action-tooltip')).toHaveText('Open in Orkas browser');
  await preview.screenshot({ path: info.outputPath('artifact-browser-narrow.png') });
  const [first] = await tabs();
  const source = { module: path.resolve(__dirname, '../../src/main/features/chat_artifacts.ts'), cid, artifactId: artifact.artifactId };
  const revised = await orkas.electronApp!.evaluate(async (_electron, args) =>
    (process as any).mainModule.require(args.module).createArtifact('account-e2e', args.cid, 'commander', {
      artifactId: args.artifactId, files: [{ path: 'index.html', content: '<!doctype html><title>Revised design</title>' }],
    }), source);
  expect(revised.ok).toBe(true);
  await english.click();
  await expect(english).toBeEnabled();
  await expect.poll(tabs).toMatchObject([{ tab_id: first.tab_id, conversation_id: cid, loading: false, page_title: 'Revised design' }]);
  const removed = await orkas.electronApp!.evaluate((_electron, args) =>
    (process as any).mainModule.require(args.module).discardArtifact('account-e2e', args.cid, args.artifactId), source);
  expect(removed).toEqual({ ok: true, deleted: true });
  await english.click();
  const error = preview.locator('.ui-dialog-overlay:visible');
  await expect(error).toContainText('Could not open this page in the Orkas browser.');
  await error.getByRole('button').last().click();
  await expect(english).toBeEnabled();
  expect(await tabs()).toMatchObject([{ tab_id: first.tab_id, page_title: 'Revised design' }]);
});

test('a preview of an HTML file without a task, or of another file type, has no browser button', async ({ browserOrkas: orkas }) => {
  const page = orkas.page!;
  const file = path.join(orkas.userWorkspaceRoot, 'standalone.html');
  writeFileSync(file, '<!doctype html><title>Standalone</title><h1>Standalone</h1>');
  const notes = path.join(orkas.userWorkspaceRoot, 'notes.md');
  writeFileSync(notes, '# Notes');
  const preview = await orkas.openPreview(() => page.evaluate(path => (window as any).openChatFileViewer(path, 'standalone.html', {}), file));
  await expect(preview.locator('.chat-file-viewer-reveal')).toBeVisible();
  await expect(preview.locator('.chat-file-viewer-open-browser')).toBeHidden();
  const cid = (await orkas.invoke<any>('conversations.create', { title: 'Notes' })).conversation.conversation_id;
  await page.evaluate(([path, id]) => (window as any).openChatFileViewer(path, 'notes.md', { cid: id }), [notes, cid]);
  await expect(preview).toHaveTitle('notes.md');
  await expect(preview.locator('.chat-file-viewer-open-browser')).toBeHidden();
});
